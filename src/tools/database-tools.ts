import { describeColumns, isGoogleSheetsAdapter, parseTableReference, safeSheetTabName } from './describe-table';
import { detectDialectFromConnectionString } from './query-tools';
import { assertSelectQuery } from './select-query';
import { z } from 'zod';
import type { Tool } from './tool-types';
import { loadMetadata } from './metadata';
import { parseModels, resolveSchemaDir } from './schema-tools';

export interface TableIndexInfo {
  name: string;
  columns: string[];
  isUnique: boolean;
  isPrimary: boolean;
}

export interface VectorSearchParams {
  tableName: string;
  vector?: number[] | undefined;
  text?: string | undefined;
  take?: number | undefined;
  collection?: string | undefined;
  namespace?: string | undefined;
  vectorField?: string | undefined;
  distanceMetric?: 'cosine' | 'euclidean' | 'dot' | undefined;
  alpha?: number | undefined;
  rrfK?: number | undefined;
  rerank?: boolean | undefined;
  includeText?: boolean | undefined;
}

export interface DatabaseAdapter {
  exec<T = any>(query: string, params?: Record<string, any>): Promise<T[]>;
  describe?(table: string, schema?: string): Promise<any[]>;
  describeIndexes?(table: string, schema?: string): Promise<TableIndexInfo[]>;
  describeTable?(table: string, schema?: string): Promise<{ columns: any[]; indexes: TableIndexInfo[]; resolvedSchema?: string }>;
  vectorSearch?(params: VectorSearchParams): Promise<{ rows: Record<string, unknown>[]; provider: string; vectorOnly: boolean }>;
  listCollections?(): Promise<{ collections: string[]; provider: string; vectorOnly: boolean }>;
  version(): Promise<{ version: string; dbName: string }>;
}

async function describeTableIndexes(adapter: any, rawTable: string, explicitSchema?: string): Promise<TableIndexInfo[]> {
  const { table, schema } = parseTableReference(rawTable, explicitSchema);
  try {
    if (adapter.dialect === 'sqlite') {
      const idxRows = await adapter.exec(
        'SELECT name, [unique] AS is_unique, origin FROM pragma_index_list(@p_0)',
        { p_0: table },
      );
      const indexes: TableIndexInfo[] = [];
      for (const idx of idxRows) {
        const colRows = await adapter.exec(
          'SELECT name FROM pragma_index_info(@p_0) ORDER BY seqno',
          { p_0: idx.name },
        );
        const columns = colRows.map((c: any) => String(c.name)).filter(Boolean);
        if (columns.length > 0) {
          indexes.push({
            name: String(idx.name),
            columns,
            isUnique: Number(idx.is_unique) === 1,
            isPrimary: String(idx.origin) === 'pk',
          });
        }
      }
      return indexes;
    }

    if (adapter.dialect === 'mssql') {
      const targetSchema = schema || 'dbo';
      const rows = await adapter.exec(
        `SELECT i.name AS index_name, i.is_unique, i.is_primary_key, c.name AS column_name
         FROM sys.indexes i
         JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
         JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
         JOIN sys.tables t ON t.object_id = i.object_id
         JOIN sys.schemas s ON s.schema_id = t.schema_id
         WHERE t.name = @p_0 AND s.name = @p_1 AND i.name IS NOT NULL AND ic.is_included_column = 0
         ORDER BY i.name, ic.key_ordinal`,
        { p_0: table, p_1: targetSchema },
      );
      return groupIndexRows(rows);
    }

    if (adapter.dialect === 'postgres') {
      const schemaFilter = schema ? '@p_1' : 'current_schema()';
      const rows = await adapter.exec(
        `SELECT i.relname AS index_name, ix.indisunique AS is_unique, ix.indisprimary AS is_primary_key, a.attname AS column_name
         FROM pg_class t
         JOIN pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_index ix ON ix.indrelid = t.oid
         JOIN pg_class i ON i.oid = ix.indexrelid
         JOIN LATERAL unnest(ix.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
           ON k.attnum > 0
           AND (ix.indnkeyatts <= 0 OR k.ord <= ix.indnkeyatts)
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
         WHERE t.relname = @p_0 AND n.nspname = ${schemaFilter} AND ix.indisvalid
         ORDER BY i.relname, k.ord`,
        { p_0: table, ...(schema ? { p_1: schema } : {}) },
      );
      return groupIndexRows(rows);
    }

    if (adapter.dialect === 'mysql') {
      const schemaFilter = schema ? '@p_1' : 'DATABASE()';
      const rows = await adapter.exec(
        `SELECT INDEX_NAME AS index_name, CASE WHEN NON_UNIQUE = 0 THEN 1 ELSE 0 END AS is_unique,
                CASE WHEN INDEX_NAME = 'PRIMARY' THEN 1 ELSE 0 END AS is_primary_key,
                COLUMN_NAME AS column_name
         FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_NAME = @p_0 AND TABLE_SCHEMA = ${schemaFilter}
         ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
        { p_0: table, ...(schema ? { p_1: schema } : {}) },
      );
      return groupIndexRows(rows);
    }
  } catch {
    return [];
  }
  return [];
}

function groupIndexRows(rows: any[]): TableIndexInfo[] {
  const grouped = new Map<string, TableIndexInfo>();
  for (const row of rows) {
    const name = String(row.index_name ?? '');
    if (!name) continue;
    let entry = grouped.get(name);
    if (!entry) {
      entry = {
        name,
        columns: [],
        isUnique: Boolean(row.is_unique === true || Number(row.is_unique) === 1),
        isPrimary: Boolean(row.is_primary_key === true || Number(row.is_primary_key) === 1),
      };
      grouped.set(name, entry);
    }
    if (row.column_name) entry.columns.push(String(row.column_name));
  }
  return Array.from(grouped.values());
}

function sanitizeConnectionError(err: unknown): string {
  if (!err) return 'Unknown error';
  const message = typeof err === 'object' && err !== null && 'message' in err && typeof (err as any).message === 'string'
    ? (err as any).message
    : String(err);
  return message
    .replace(/(:\/\/[^@/\s]*:)[^\s/]*@/g, '$1••••••••@')
    .replace(/((?:password|pwd|privateKey|apiKey|token|accessToken|refreshToken|clientSecret|authToken|secret)=)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^;&\s]*)/gi, '$1••••••••')
    .replace(/((?:^|[?;&\s])key=)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^;&\s]*)/gi, '$1••••••••')
    .replace(/(Bearer\s+)\S+/gi, '$1••••••••');
}

function safeVectorIdent(name: string, allowLeadingDigit = false): string {
  const parts = name.split('.').map((p) => p.trim()).filter(Boolean);
  const re = allowLeadingDigit ? /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/ : /^[a-zA-Z_][a-zA-Z0-9_-]*$/;
  if (!parts.length || parts.some((p) => !re.test(p))) {
    throw new Error(`Invalid table or collection name "${name}".`);
  }
  return parts.join('.');
}

function isVectorOnlyAdapter(adapter: any): boolean {
  // An5Adapter uses a Proxy that returns a TableClient for unknown property names,
  // so vector-only detection must require strict boolean equality.
  return adapter?.vectorStoreOnly === true || adapter?.nbaseOnly === true;
}

function buildAgentVectorSearchArgs(
  input: Omit<VectorSearchParams, 'tableName'>,
  vectorOnly: boolean,
  table: string,
): Record<string, unknown> {
  let vector: number[] | undefined;
  if (input.vector !== undefined) {
    if (!Array.isArray(input.vector)) {
      throw new Error('The vector option must be an array of finite numbers.');
    }
    if (input.vector.length > 0) {
      if (input.vector.length > 16384) {
        throw new Error('The vector option must not exceed 16384 dimensions.');
      }
      vector = input.vector.map((v) => {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new Error('Each vector element must be a finite number.');
        }
        return v;
      });
    }
  }

  let text: string | undefined;
  if (input.text !== undefined) {
    if (typeof input.text !== 'string') {
      throw new Error('The text option must be a string.');
    }
    const trimmed = input.text.trim();
    if (trimmed) text = trimmed;
  }

  if (!vector && !text) {
    throw new Error('Vector search requires a non-empty vector or text query.');
  }

  let take = 10;
  if (input.take !== undefined) {
    if (typeof input.take !== 'number' || !Number.isSafeInteger(input.take) || input.take < 1 || input.take > 50) {
      throw new Error('The take option must be an integer between 1 and 50.');
    }
    take = input.take;
  }

  const args: Record<string, unknown> = { take };
  if (vector) args.vector = vector;
  if (text !== undefined) args.text = text;

  if (input.collection !== undefined) {
    if (typeof input.collection !== 'string' || !input.collection.trim()) {
      throw new Error('The collection option must be a non-empty string.');
    }
    args.collection = safeVectorIdent(input.collection.trim(), true);
  } else if (vectorOnly) {
    args.collection = table;
  }

  if (input.namespace !== undefined) {
    if (typeof input.namespace !== 'string' || !input.namespace.trim()) {
      throw new Error('The namespace option must be a non-empty string.');
    }
    args.namespace = safeVectorIdent(input.namespace.trim(), true);
  }

  if (input.vectorField !== undefined) {
    if (typeof input.vectorField !== 'string' || !input.vectorField.trim()) {
      throw new Error('The vectorField option must be a non-empty string.');
    }
    args.vectorField = safeVectorIdent(input.vectorField.trim(), false);
  }

  if (input.distanceMetric !== undefined) {
    if (input.distanceMetric !== 'cosine' && input.distanceMetric !== 'euclidean' && input.distanceMetric !== 'dot') {
      throw new Error('The distanceMetric option must be one of: cosine, euclidean, dot.');
    }
    args.distanceMetric = input.distanceMetric;
  }

  if (input.alpha !== undefined) {
    if (typeof input.alpha !== 'number' || !Number.isFinite(input.alpha) || input.alpha < 0 || input.alpha > 1) {
      throw new Error('The alpha option must be a finite number between 0 and 1.');
    }
    args.alpha = input.alpha;
  }

  if (input.rrfK !== undefined) {
    if (typeof input.rrfK !== 'number' || !Number.isSafeInteger(input.rrfK) || input.rrfK < 1) {
      throw new Error('The rrfK option must be a positive integer.');
    }
    args.rrfK = input.rrfK;
  }

  if (input.rerank !== undefined) {
    if (typeof input.rerank !== 'boolean') {
      throw new Error('The rerank option must be a boolean.');
    }
    args.rerank = input.rerank;
  }

  if (input.includeText !== undefined) {
    if (typeof input.includeText !== 'boolean') {
      throw new Error('The includeText option must be a boolean.');
    }
    args.includeText = input.includeText;
  }

  return args;
}

async function listAdapterVectorCollections(adapter: any): Promise<{ collections: string[]; provider: string; vectorOnly: boolean }> {
  const vectorOnly = isVectorOnlyAdapter(adapter);
  const nbase = typeof adapter?.nbaseClient === 'function' ? adapter.nbaseClient() : null;
  const store = typeof adapter?.vectorStore === 'function' ? adapter.vectorStore() : null;
  const provider = String(nbase ? 'nbase' : store?.provider || adapter?.dialect || 'unknown');
  if (typeof adapter?.$listVectorCollections === 'function') {
    const collections = await adapter.$listVectorCollections();
    return {
      collections: Array.isArray(collections) ? collections : [],
      provider,
      vectorOnly,
    };
  }
  if (nbase?.client && typeof nbase.client.listCollections === 'function') {
    const res = await nbase.client.listCollections();
    const rawList = Array.isArray(res) ? res : Array.isArray(res?.collections) ? res.collections : [];
    const names = rawList.map((c: any) => (typeof c === 'string' ? c : c?.name || '')).filter(Boolean);
    if (names.length > 0) {
      return { collections: names, provider: 'nbase', vectorOnly };
    }
    const configured = typeof nbase.config?.collection === 'string' ? nbase.config.collection.trim() : '';
    return { collections: configured ? [configured] : [], provider: 'nbase', vectorOnly };
  }
  if (store) {
    if (typeof store.listCollections === 'function') {
      const names = await store.listCollections();
      if (Array.isArray(names) && names.length > 0) {
        return { collections: names, provider, vectorOnly };
      }
    }
    const candidate = store.collection || store.className || store.namespace || '';
    const collections = typeof candidate === 'string' && candidate.trim() ? [candidate.trim()] : [];
    return { collections, provider, vectorOnly };
  }
  return { collections: [], provider, vectorOnly };
}

function defaultSchemaForDialect(dialect?: string, connectionString?: string): string {
  if (connectionString && /^googlesheets:/i.test(connectionString.trim())) return 'googlesheets';
  switch (dialect) {
    case 'postgres': return 'public';
    case 'sqlite': return 'main';
    case 'mysql': return 'mysql';
    default: return 'dbo';
  }
}

function defaultSchemaForAdapter(adapter: any): string {
  if (isGoogleSheetsAdapter(adapter)) return 'googlesheets';
  return defaultSchemaForDialect(adapter?.dialect);
}

function createAdapter(connectionString: string): DatabaseAdapter {
  const { createAn5Adapter } = require('@an5/adapters');
  // Each operation owns its connection, including cleanup after failed queries.
  const run = async <T>(operation: (adapter: any) => Promise<T>): Promise<T> => {
    const adapter = createAn5Adapter({ connectionString });
    try {
      await adapter.$connect();
      return await operation(adapter);
    } finally {
      await adapter.$disconnect().catch(() => undefined);
    }
  };
  const inspectColumns = async (adapter: any, table: string, schema?: string) => {
    if (isVectorOnlyAdapter(adapter)) {
      throw new Error(`Table introspection is unsupported for vector-only provider "${adapter.dialect}".`);
    }
    return describeColumns(adapter, table, schema);
  };
  const inspectIndexes = async (adapter: any, table: string, schema?: string) => {
    if (isVectorOnlyAdapter(adapter) || isGoogleSheetsAdapter(adapter)) {
      return [];
    }
    return describeTableIndexes(adapter, table, schema);
  };
  return {
    exec: (q, p) => run(adapter => adapter.exec(q, p)),
    describe: (table, schema) => run(adapter => inspectColumns(adapter, table, schema)),
    describeIndexes: (table, schema) => run(adapter => inspectIndexes(adapter, table, schema)),
    describeTable: (table, schema) => run(async adapter => {
      const columns = await inspectColumns(adapter, table, schema);
      const indexes = await inspectIndexes(adapter, table, schema);
      return {
        columns,
        indexes,
        resolvedSchema: schema ?? defaultSchemaForAdapter(adapter),
      };
    }),
    version: () => run(async adapter => {
      const dialect = typeof adapter?.dialect === 'string' ? adapter.dialect : undefined;
      if (isVectorOnlyAdapter(adapter)) {
        if (typeof adapter.$vectorHealth === 'function') {
          const health = await adapter.$vectorHealth();
          if (!health?.ok) {
            throw new Error(health?.error || `Vector store (${health?.provider || dialect || 'vector'}) health check failed.`);
          }
          return {
            version: String(health.provider || dialect || 'vector'),
            dbName: String(health.endpoint || 'vector-store'),
          };
        }
        return { version: String(dialect || 'vector'), dbName: 'vector-store' };
      }
      if (isGoogleSheetsAdapter(adapter)) {
        if (typeof adapter?.listSheets === 'function') {
          await adapter.listSheets();
        }
        const sheetId = adapter?.config?.spreadsheetId || 'Google Sheets';
        return { version: 'googlesheets', dbName: String(sheetId) };
      }
      const queries: Record<string, string> = {
        mssql: 'SELECT @@VERSION AS version, DB_NAME() AS dbName',
        postgres: 'SELECT version() AS version, current_database() AS "dbName"',
        mysql: 'SELECT VERSION() AS version, DATABASE() AS dbName',
        sqlite: "SELECT sqlite_version() AS version, 'main' AS dbName",
      };
      const query = dialect ? queries[dialect] : undefined;
      if (!query) throw new Error(`Health query is unsupported for ${dialect || 'unknown'}`);
      const rows = await adapter.exec(query);
      return { version: String(rows[0]?.version || 'Unknown').split('\n')[0]!, dbName: rows[0]?.dbName || 'Unknown' };
    }),
    vectorSearch: (params) => run(async adapter => {
      const vectorOnly = isVectorOnlyAdapter(adapter);
      const sheets = isGoogleSheetsAdapter(adapter);
      const rawTable = String(params.tableName || '');
      const table = sheets ? safeSheetTabName(rawTable) : safeVectorIdent(rawTable.trim(), vectorOnly);
      const args = buildAgentVectorSearchArgs(params, vectorOnly, table);
      const rows = await adapter.table(table).vectorSearch(args);
      const nbase = typeof adapter?.nbaseClient === 'function' ? adapter.nbaseClient() : null;
      const store = typeof adapter?.vectorStore === 'function' ? adapter.vectorStore() : null;
      const provider = String(sheets ? 'googlesheets' : nbase ? 'nbase' : store?.provider || adapter?.dialect || 'unknown');
      return {
        rows: Array.isArray(rows) ? rows : [],
        provider,
        vectorOnly,
      };
    }),
    listCollections: () => run(async adapter => listAdapterVectorCollections(adapter)),
  };
}

const databaseInputSchema = z.object({
  action: z.enum(['execute', 'describe', 'health', 'vector_search', 'list_collections']).describe('Action to perform'),
  sql: z.string().optional().describe('SQL query (for execute)'),
  tableName: z.string().optional().describe('Table or collection name (for describe, vector_search)'),
  schema: z.string().optional().describe('Database schema (for describe)'),
  connectionString: z.string().optional().describe('Database connection string'),
  params: z.record(z.string(), z.unknown()).optional().describe('Query parameters (for execute)'),
  vector: z.array(z.number()).optional().describe('Dense query vector (for vector_search)'),
  text: z.string().optional().describe('Text query for NBase BM25 or hybrid search (for vector_search)'),
  take: z.number().optional().describe('Maximum vector search hits to return, 1-50 (for vector_search)'),
  collection: z.string().optional().describe('Target external vector collection override (for vector_search)'),
  namespace: z.string().optional().describe('Target vector namespace override (for vector_search)'),
  vectorField: z.string().optional().describe('Vector column/field name, default embedding (for vector_search)'),
  distanceMetric: z.enum(['cosine', 'euclidean', 'dot']).optional().describe('Vector distance metric (for vector_search)'),
  alpha: z.number().optional().describe('Hybrid dense-vs-BM25 fusion weight between 0 and 1 (for vector_search)'),
  rrfK: z.number().optional().describe('Reciprocal Rank Fusion k parameter (for vector_search)'),
  rerank: z.boolean().optional().describe('Enable provider reranking when supported (for vector_search)'),
  includeText: z.boolean().optional().describe('Include stored text payload in vector search hits (for vector_search)'),
});

const databaseOutputSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('execute'),
    success: z.boolean(),
    adapter: z.string().optional(),
    rows: z.array(z.record(z.string(), z.unknown())).optional(),
    rowCount: z.number().optional(),
    executionTimeMs: z.number().optional(),
    error: z.string().optional(),
  }),
  z.object({
    action: z.literal('describe'),
    tableName: z.string(),
    schema: z.string(),
    source: z.enum(['schema', 'database']),
    adapter: z.string().optional(),
    columns: z.array(z.object({
      name: z.string(), type: z.string(), isNullable: z.boolean(), isPrimaryKey: z.boolean(),
      maxLength: z.number().optional(), defaultValue: z.string().optional(),
    })),
    indexes: z.array(z.object({
      name: z.string(), columns: z.array(z.string()), isUnique: z.boolean(), isPrimary: z.boolean(),
    })).optional(),
    error: z.string().optional(),
  }),
  z.object({
    action: z.literal('health'),
    connected: z.boolean(),
    serverVersion: z.string().optional(),
    databaseName: z.string().optional(),
    adapter: z.string().optional(),
    latencyMs: z.number().optional(),
    error: z.string().optional(),
  }),
  z.object({
    action: z.literal('vector_search'),
    success: z.boolean(),
    adapter: z.string().optional(),
    provider: z.string().optional(),
    vectorOnly: z.boolean().optional(),
    rows: z.array(z.record(z.string(), z.unknown())).optional(),
    rowCount: z.number().optional(),
    executionTimeMs: z.number().optional(),
    error: z.string().optional(),
  }),
  z.object({
    action: z.literal('list_collections'),
    success: z.boolean(),
    adapter: z.string().optional(),
    provider: z.string().optional(),
    vectorOnly: z.boolean().optional(),
    collections: z.array(z.string()).optional(),
    collectionCount: z.number().optional(),
    executionTimeMs: z.number().optional(),
    error: z.string().optional(),
  }),
]);

export const databaseTool: Tool = {
  name: 'database',
  description:
    'Database operations. Actions: execute (run read-only SELECT or WITH ... SELECT query), describe (table structure), health (connection check), vector_search (dense similarity, NBase BM25 text, and hybrid search), list_collections (discover configured vector store collections).',
  inputSchema: databaseInputSchema,
  outputSchema: databaseOutputSchema,
  async execute(input: z.infer<typeof databaseInputSchema>, context) {
    const connectionString = input.connectionString ?? context?.connectionString;

    switch (input.action) {
      case 'execute': {
        try { assertSelectQuery(input.sql || ''); }
        catch (error) {
          return { action: 'execute' as const, success: false, error: (error as Error).message };
        }
        if (!connectionString) {
          const rows = mockQueryResult(input.sql || '');
          return { action: 'execute' as const, success: true, adapter: 'mock', rows, rowCount: rows.length, executionTimeMs: 0 };
        }
        try {
          const adapter = createAdapter(connectionString);
          const start = Date.now();
          const rows = await adapter.exec(input.sql || '', (input.params ?? {}) as Record<string, any>);
          const elapsed = Date.now() - start;
          return {
            action: 'execute' as const,
            success: true,
            adapter: 'an5Adapters',
            rows,
            rowCount: rows.length,
            executionTimeMs: elapsed,
          };
        } catch (err: any) {
          return { action: 'execute' as const, success: false, error: sanitizeConnectionError(err) || 'Unknown database error' };
        }
      }
      case 'describe': {
        const rawTableName = input.tableName || '';
        const parsed = parseTableReference(rawTableName, input.schema);
        const inferredDialect = detectDialectFromConnectionString(connectionString)
          ?? (connectionString && /^googlesheets:/i.test(connectionString.trim()) ? 'googlesheets' : undefined);
        const inferredDefaultSchema = defaultSchemaForDialect(inferredDialect, connectionString);
        const safeSchema = parsed.schema ?? inferredDefaultSchema;
        const implicitSchemas = new Set(['dbo', 'public', inferredDefaultSchema]);
        const qualifiedInput = parsed.schema ? `${parsed.schema}.${parsed.table}`.toLowerCase() : undefined;

        // Try reading from generated client metadata when no custom schemaPath overrides it.
        if (!context?.schemaPath) {
          const metadata = loadMetadata();
          if (metadata && metadata.modelToTable) {
            const modelEntry = Object.entries(metadata.modelToTable).find(([modelName, tbl]) => {
              if (modelName.toLowerCase() === rawTableName.trim().toLowerCase()) return true;
              const tblParsed = parseTableReference(tbl);
              if (qualifiedInput) {
                if (tblParsed.schema) {
                  return `${tblParsed.schema}.${tblParsed.table}`.toLowerCase() === qualifiedInput;
                }
                return implicitSchemas.has(parsed.schema!.toLowerCase())
                  && tblParsed.table.toLowerCase() === parsed.table.toLowerCase();
              }
              return tblParsed.table.toLowerCase() === parsed.table.toLowerCase();
            });
            if (modelEntry) {
              const [modelName, tbl] = modelEntry;
              const tblParsed = parseTableReference(tbl);
              const fields = metadata.modelFields[modelName] || {};
              const columns = Object.entries(fields).map(([fieldName, fieldDef]: [string, any]) => {
                const ts = typeof fieldDef === 'string' ? fieldDef : (fieldDef?.ts || '');
                const sql = typeof fieldDef === 'string' ? '' : (fieldDef?.sql || '');
                const hasExplicitId = Boolean(fieldDef && typeof fieldDef === 'object' && 'isId' in fieldDef);
                return {
                  name: fieldName,
                  type: sql || ts,
                  isNullable: ts.endsWith('?'),
                  isPrimaryKey: hasExplicitId ? Boolean(fieldDef.isId) : fieldName === 'id',
                  maxLength: undefined as number | undefined,
                  defaultValue: undefined as string | undefined,
                };
              });
              const pkColumns = columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
              const tableName = tblParsed.table || parsed.table;
              return {
                action: 'describe' as const,
                tableName,
                schema: input.schema ?? tblParsed.schema ?? safeSchema,
                source: 'schema' as const,
                columns,
                indexes: pkColumns.length
                  ? [{ name: `PK_${tableName}`, columns: pkColumns, isUnique: true, isPrimary: true }]
                  : [],
              };
            }
          }
        }

        // Fall back to project .an5 schema files when present.
        if (resolveSchemaDir(context?.schemaPath)) {
          const models = await parseModels(context?.schemaPath, inferredDialect).catch(() => []);
          const matched = models.find((m) => {
            if (m.name.toLowerCase() === rawTableName.trim().toLowerCase()) return true;
            const tblName = (m.tableName || '').toLowerCase();
            if (qualifiedInput) {
              if (m.schema) return `${m.schema}.${m.tableName || ''}`.toLowerCase() === qualifiedInput;
              return implicitSchemas.has(parsed.schema!.toLowerCase()) && tblName === parsed.table.toLowerCase();
            }
            return tblName === parsed.table.toLowerCase();
          });
          if (matched) {
            const scalarFields = matched.fields.filter((f) => !f.relation);
            const columns = scalarFields.map((f) => ({
              name: f.name,
              type: f.sqlType || f.dbType || f.type,
              isNullable: !f.isRequired,
              isPrimaryKey: Boolean(f.isId),
              maxLength: undefined as number | undefined,
              defaultValue: undefined as string | undefined,
            }));
            const pkFields = scalarFields.filter((f) => f.isId).map((f) => f.name);
            return {
              action: 'describe' as const,
              tableName: matched.tableName || parsed.table,
              schema: input.schema ?? ((matched.schema || undefined) ?? parsed.schema ?? inferredDefaultSchema),
              source: 'schema' as const,
              columns,
              indexes: pkFields.length
                ? [{ name: `PK_${matched.tableName || matched.name}`, columns: pkFields, isUnique: true, isPrimary: true }]
                : [],
            };
          }
        }

        // Fallback to live database introspection
        if (!connectionString) {
          return {
            action: 'describe' as const,
            tableName: parsed.table,
            schema: safeSchema,
            source: 'database' as const,
            columns: [],
            error: 'No connection string provided and no matching schema metadata found.',
          };
        }
        try {
          const adapter = createAdapter(connectionString);
          const described = adapter.describeTable
            ? await adapter.describeTable(parsed.table, parsed.schema)
            : {
                columns: await adapter.describe!(parsed.table, parsed.schema),
                indexes: adapter.describeIndexes ? await adapter.describeIndexes(parsed.table, parsed.schema) : [],
                resolvedSchema: parsed.schema ?? safeSchema,
              };
          return {
            action: 'describe' as const,
            tableName: parsed.table,
            schema: described.resolvedSchema ?? safeSchema,
            source: 'database' as const,
            adapter: 'an5Adapters',
            columns: described.columns,
            ...(described.indexes.length > 0 ? { indexes: described.indexes } : {}),
          };
        } catch (err: any) {
          return {
            action: 'describe' as const,
            tableName: parsed.table,
            schema: safeSchema,
            source: 'database' as const,
            columns: [],
            error: sanitizeConnectionError(err) || 'Failed to describe table',
          };
        }
      }
      case 'health': {
        if (!connectionString) {
          return { action: 'health' as const, connected: false, error: 'No connection string provided.' };
        }
        try {
          const adapter = createAdapter(connectionString);
          const start = Date.now();
          const info = await adapter.version();
          const elapsed = Date.now() - start;
          return { action: 'health' as const, connected: true, adapter: 'an5Adapters', serverVersion: info.version, databaseName: info.dbName, latencyMs: elapsed };
        } catch (err: any) {
          return { action: 'health' as const, connected: false, error: sanitizeConnectionError(err) || 'Connection failed' };
        }
      }
      case 'vector_search': {
        if (!connectionString) {
          return { action: 'vector_search' as const, success: false, error: 'No connection string provided.' };
        }
        const rawTable = String(input.tableName || '').trim();
        if (!rawTable) {
          return { action: 'vector_search' as const, success: false, error: 'Table or collection name (tableName) is required.' };
        }
        try {
          // Validate vector/text/option inputs before opening a connection.
          if (/^googlesheets:/i.test(connectionString.trim())) {
            safeSheetTabName(rawTable);
          } else {
            safeVectorIdent(rawTable, true);
          }
          buildAgentVectorSearchArgs(input, false, rawTable);
          const adapter = createAdapter(connectionString);
          const start = Date.now();
          const result = await adapter.vectorSearch!({
            tableName: rawTable,
            vector: input.vector,
            text: input.text,
            take: input.take,
            collection: input.collection,
            namespace: input.namespace,
            vectorField: input.vectorField,
            distanceMetric: input.distanceMetric,
            alpha: input.alpha,
            rrfK: input.rrfK,
            rerank: input.rerank,
            includeText: input.includeText,
          });
          const elapsed = Date.now() - start;
          return {
            action: 'vector_search' as const,
            success: true,
            adapter: 'an5Adapters',
            provider: result.provider,
            vectorOnly: result.vectorOnly,
            rows: result.rows,
            rowCount: result.rows.length,
            executionTimeMs: elapsed,
          };
        } catch (err: any) {
          return { action: 'vector_search' as const, success: false, error: sanitizeConnectionError(err) || 'Vector search failed' };
        }
      }
      case 'list_collections': {
        if (!connectionString) {
          return { action: 'list_collections' as const, success: false, error: 'No connection string provided.' };
        }
        try {
          const adapter = createAdapter(connectionString);
          const start = Date.now();
          const result = await adapter.listCollections!();
          const elapsed = Date.now() - start;
          return {
            action: 'list_collections' as const,
            success: true,
            adapter: 'an5Adapters',
            provider: result.provider,
            vectorOnly: result.vectorOnly,
            collections: result.collections,
            collectionCount: result.collections.length,
            executionTimeMs: elapsed,
          };
        } catch (err: any) {
          return { action: 'list_collections' as const, success: false, error: sanitizeConnectionError(err) || 'Failed to list collections' };
        }
      }
    }
  },
};

function mockQueryResult(sql: string): Array<Record<string, unknown>> {
  const upper = sql.toUpperCase();
  if (upper.includes('USER')) {
    return [
      { id: '1', email: 'alice@example.com', name: 'Alice', createdAt: '2026-01-15T10:00:00Z' },
      { id: '2', email: 'bob@example.com', name: 'Bob', createdAt: '2026-02-20T14:30:00Z' },
      { id: '3', email: 'charlie@example.com', name: 'Charlie', createdAt: '2026-03-10T09:15:00Z' },
    ];
  }
  if (upper.includes('ORDER')) {
    return [
      { id: '101', userId: '1', total: 250, createdAt: '2026-03-01T12:00:00Z' },
      { id: '102', userId: '2', total: 180, createdAt: '2026-03-05T15:45:00Z' },
      { id: '103', userId: '1', total: 99, createdAt: '2026-03-12T08:30:00Z' },
    ];
  }
  return [{ id: '1', name: 'Sample', createdAt: '2026-01-01T00:00:00Z' }];
}
