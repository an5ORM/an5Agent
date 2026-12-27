import { describeColumns, parseTableReference } from './describe-table';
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

export interface DatabaseAdapter {
  exec<T = any>(query: string, params?: Record<string, any>): Promise<T[]>;
  describe?(table: string, schema?: string): Promise<any[]>;
  describeIndexes?(table: string, schema?: string): Promise<TableIndexInfo[]>;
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
      const targetSchema = schema || 'public';
      const rows = await adapter.exec(
        `SELECT i.relname AS index_name, ix.indisunique AS is_unique, ix.indisprimary AS is_primary_key, a.attname AS column_name
         FROM pg_class t
         JOIN pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_index ix ON ix.indrelid = t.oid
         JOIN pg_class i ON i.oid = ix.indexrelid
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey)
         WHERE t.relname = @p_0 AND n.nspname = @p_1
         ORDER BY i.relname, array_position(ix.indkey, a.attnum)`,
        { p_0: table, p_1: targetSchema },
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
  return {
    exec: (q, p) => run(adapter => adapter.exec(q, p)),
    describe: (table, schema) => run(async adapter => {
      if (adapter?.vectorStoreOnly === true || adapter?.nbaseOnly === true) {
        throw new Error(`Table introspection is unsupported for vector-only provider "${adapter.dialect}".`);
      }
      return describeColumns(adapter, table, schema);
    }),
    describeIndexes: (table, schema) => run(async adapter => {
      if (adapter?.vectorStoreOnly === true || adapter?.nbaseOnly === true) {
        return [];
      }
      return describeTableIndexes(adapter, table, schema);
    }),
    version: () => run(async adapter => {
      const dialect = typeof adapter?.dialect === 'string' ? adapter.dialect : undefined;
      if (adapter?.vectorStoreOnly === true || adapter?.nbaseOnly === true) {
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
      if (dialect === 'googlesheets' || (typeof adapter?.listSheets === 'function' && typeof adapter?.config?.spreadsheetId === 'string')) {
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
  };
}

const databaseInputSchema = z.object({
  action: z.enum(['execute', 'describe', 'health']).describe('Action to perform'),
  sql: z.string().optional().describe('SQL query (for execute)'),
  tableName: z.string().optional().describe('Table name (for describe)'),
  schema: z.string().optional().describe('Database schema (for describe)'),
  connectionString: z.string().optional().describe('Database connection string'),
  params: z.record(z.string(), z.unknown()).optional().describe('Query parameters (for execute)'),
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
]);

export const databaseTool: Tool = {
  name: 'database',
  description:
    'Database operations. Actions: execute (run read-only SELECT or WITH ... SELECT query), describe (table structure), health (connection check).',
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
          return { action: 'execute' as const, success: false, error: err.message || 'Unknown database error' };
        }
      }
      case 'describe': {
        const rawTableName = input.tableName || '';
        const parsed = parseTableReference(rawTableName, input.schema);
        const safeSchema = parsed.schema ?? 'dbo';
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
                return ['dbo', 'public'].includes(parsed.schema!.toLowerCase())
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
          const models = await parseModels(context?.schemaPath).catch(() => []);
          const matched = models.find((m) => {
            if (m.name.toLowerCase() === rawTableName.trim().toLowerCase()) return true;
            const tblName = (m.tableName || '').toLowerCase();
            if (qualifiedInput) {
              if (m.schema) return `${m.schema}.${m.tableName || ''}`.toLowerCase() === qualifiedInput;
              return ['dbo', 'public'].includes(parsed.schema!.toLowerCase()) && tblName === parsed.table.toLowerCase();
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
              schema: input.schema ?? matched.schema ?? parsed.schema ?? 'dbo',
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
          const [columns, indexes] = await Promise.all([
            adapter.describe!(parsed.table, parsed.schema),
            adapter.describeIndexes ? adapter.describeIndexes(parsed.table, parsed.schema) : Promise.resolve([]),
          ]);
          return {
            action: 'describe' as const,
            tableName: parsed.table,
            schema: safeSchema,
            source: 'database' as const,
            adapter: 'an5Adapters',
            columns,
            ...(indexes.length > 0 ? { indexes } : {}),
          };
        } catch (err: any) {
          return {
            action: 'describe' as const,
            tableName: parsed.table,
            schema: safeSchema,
            source: 'database' as const,
            columns: [],
            error: err.message || 'Failed to describe table',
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
          return { action: 'health' as const, connected: false, error: err.message || 'Connection failed' };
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
