import { z } from 'zod';
import type { Tool } from './tool-types';
import { parseModels, resolveSchemaDir, type ParsedSchemaModel } from './schema-tools';

export type SqlDialect = 'mssql' | 'postgres' | 'mysql' | 'sqlite';

const DIALECT_VALUES = [
  'mssql',
  'tsql',
  'postgres',
  'postgresql',
  'mysql',
  'mysql2',
  'mariadb',
  'sqlite',
] as const;
export type DialectInput = (typeof DIALECT_VALUES)[number];

const DIALECT_LABELS: Record<SqlDialect, string> = {
  mssql: 'MSSQL (T-SQL)',
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
  sqlite: 'SQLite',
};

/** Detect SQL dialect from a database connection string when available. */
export function detectDialectFromConnectionString(connectionString?: string): SqlDialect | undefined {
  if (!connectionString) return undefined;
  const trimmed = connectionString.trim();
  if (!trimmed) return undefined;
  if (/^postgres(?:ql)?:\/\//i.test(trimmed) || /^postgres(?:ql)?:/i.test(trimmed)) return 'postgres';
  if (/^(?:mysql2?|mariadb):/i.test(trimmed)) return 'mysql';
  if (/^(mssql|sqlserver):/i.test(trimmed)) return 'mssql';
  const basePath = trimmed.split('?')[0] ?? trimmed;
  if (
    /^(?:sqlite:|file:|:memory:$)/i.test(trimmed)
    || /\.(?:sqlite|sqlite3|db)$/i.test(basePath)
    || /(?:^|;)\s*(?:data\s*source|datasource)\s*=\s*(?::memory:|[^;]*\.(?:sqlite|sqlite3|db))(?:\s*(?:;|$))/i.test(trimmed)
  ) {
    return 'sqlite';
  }
  // Check ADO-style keyword strings only after URL scheme and SQLite checks so MySQL
  // (`Server=...;Port=3306;...`) and PostgreSQL (`Host=...;Port=5432;...`) are
  // not misclassified as SQL Server.
  if (/(?:^|;)\s*(?:port\s*=\s*3306\b|(?:allowpublickeyretrieval|allowuservariables)\s*=)/i.test(trimmed)) {
    return 'mysql';
  }
  if (
    /(?:^|;|\s)port\s*=\s*5432\b/i.test(trimmed)
    || (
      /(?:^|;|\s)host\s*=/i.test(trimmed)
      && /(?:^|;|\s)(?:dbname|sslmode|ssl\s*mode|username|database|user|user\s*id|uid|password|pwd)\s*=/i.test(trimmed)
    )
  ) {
    return 'postgres';
  }
  if (/(?:^|;)\s*(?:server|data\s*source|datasource)\s*=/i.test(trimmed)) return 'mssql';
  return undefined;
}

/** Normalize dialect input aliases and infer from connectionString when omitted. */
export function resolveSqlDialect(dialect?: string, connectionString?: string): SqlDialect {
  if (dialect) {
    const normalized = dialect.trim().toLowerCase();
    if (normalized === 'mssql' || normalized === 'tsql') return 'mssql';
    if (normalized === 'postgres' || normalized === 'postgresql') return 'postgres';
    if (normalized === 'mysql' || normalized === 'mysql2' || normalized === 'mariadb') return 'mysql';
    if (normalized === 'sqlite') return 'sqlite';
  }
  return detectDialectFromConnectionString(connectionString) ?? 'mssql';
}

function inferDialectFromSql(sql: string): SqlDialect | undefined {
  if (/\bWITH\s*\(\s*NOLOCK\s*\)/i.test(sql) || /\bSELECT\s+TOP\s+\d+\b/i.test(sql) || /\[[^\]]+\]/.test(sql)) {
    return 'mssql';
  }
  if (/`[^`]+`/.test(sql)) return 'mysql';
  if (/^\s*PRAGMA\b/i.test(sql)) return 'sqlite';
  if (/\$\d+\b/.test(sql) || /\bILIKE\b/i.test(sql) || /::\w+/.test(sql)) return 'postgres';
  return undefined;
}

function quoteIdent(name: string, dialect: SqlDialect): string {
  switch (dialect) {
    case 'mssql':
      return `[${name.replace(/\]/g, ']]')}]`;
    case 'mysql':
      return `\`${name.replace(/`/g, '``')}\``;
    case 'postgres':
    case 'sqlite':
      return `"${name.replace(/"/g, '""')}"`;
  }
}

function qualifyTable(table: string, schema: string | undefined, dialect: SqlDialect): string {
  if (dialect === 'mssql') {
    return `${quoteIdent(schema || 'dbo', dialect)}.${quoteIdent(table, dialect)}`;
  }
  if (dialect === 'postgres' && schema && schema !== 'dbo' && schema !== 'public') {
    return `${quoteIdent(schema, dialect)}.${quoteIdent(table, dialect)}`;
  }
  return quoteIdent(table, dialect);
}

const queryInputSchema = z.object({
  action: z.enum(['generate', 'explain', 'validate']).describe('Action to perform'),
  description: z.string().optional().describe('Natural language description (for generate)'),
  sql: z.string().optional().describe('SQL query (for explain/validate)'),
  tables: z.array(z.string()).optional().describe('Specific tables to query (for generate)'),
  dialect: z
    .enum(DIALECT_VALUES)
    .optional()
    .describe('SQL dialect (mssql, tsql, postgres, postgresql, mysql, mysql2, mariadb, sqlite)'),
});

const queryOutputSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('generate'),
    sql: z.string(),
    explanation: z.string(),
    tables: z.array(z.string()),
    dialect: z.enum(['mssql', 'postgres', 'mysql', 'sqlite']).optional(),
    warnings: z.array(z.string()).optional(),
  }),
  z.object({
    action: z.literal('explain'),
    original: z.string(),
    interpretedIntent: z.string(),
    generatedSql: z.string().optional(),
    tables: z.array(z.string()),
    estimatedComplexity: z.enum(['simple', 'moderate', 'complex']),
    dialect: z.enum(['mssql', 'postgres', 'mysql', 'sqlite']).optional(),
    notes: z.array(z.string()).optional(),
  }),
  z.object({
    action: z.literal('validate'),
    isValid: z.boolean(),
    errors: z.array(z.string()),
    warnings: z.array(z.string()),
    dialect: z.enum(['mssql', 'postgres', 'mysql', 'sqlite']).optional(),
    suggestions: z.array(z.string()).optional(),
  }),
]);

export const queryTool: Tool = {
  name: 'query',
  description:
    'Work with SQL queries across MSSQL, PostgreSQL, MySQL, and SQLite. Actions: generate (from description), explain (analyze SQL), validate (check SQL).',
  inputSchema: queryInputSchema,
  outputSchema: queryOutputSchema,
  async execute(input: z.infer<typeof queryInputSchema>, context) {
    const explicitDialect = input.dialect ? resolveSqlDialect(input.dialect) : undefined;
    const contextDialect = detectDialectFromConnectionString(context?.connectionString);

    switch (input.action) {
      case 'generate': {
        const dialect = explicitDialect ?? contextDialect ?? 'mssql';
        const models = resolveSchemaDir(context?.schemaPath)
          ? await parseModels(context?.schemaPath, dialect).catch(() => [])
          : [];
        const generated = generateSqlFromDescription(input.description || '', input.tables, dialect, models);
        return {
          action: 'generate' as const,
          sql: generated.sql,
          dialect,
          explanation: `Generated a ${DIALECT_LABELS[dialect]} query${
            generated.tables.length ? ` targeting tables: ${generated.tables.join(', ')}` : ''
          } based on the description: "${input.description || ''}"`,
          tables: generated.tables,
          warnings: generated.sql.includes('SELECT *')
            ? ['SELECT * retrieves all columns; consider specifying only needed columns for better performance']
            : undefined,
        };
      }
      case 'explain': {
        const sql = input.sql || '';
        const dialect = explicitDialect ?? contextDialect ?? inferDialectFromSql(sql);
        return { action: 'explain' as const, ...explainSqlQuery(sql, dialect) };
      }
      case 'validate': {
        const sql = input.sql || '';
        const dialect = explicitDialect ?? contextDialect ?? inferDialectFromSql(sql);
        return { action: 'validate' as const, ...validateSqlQuery(sql, dialect) };
      }
    }
  },
};

interface ResolvedTarget {
  tableName: string;
  schemaName?: string | undefined;
  model?: ParsedSchemaModel | undefined;
}

function singularize(word: string): string {
  if (word.endsWith('ies') && word.length > 3) return `${word.slice(0, -3)}y`;
  if (word.endsWith('ses') && word.length > 3) return word.slice(0, -2);
  if (word.endsWith('s') && word.length > 2 && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

function matchModelByToken(token: string, models: ParsedSchemaModel[]): ParsedSchemaModel | undefined {
  const lower = token.toLowerCase();
  const singular = singularize(lower);
  return models.find((m) => {
    const mName = m.name.toLowerCase();
    const tName = (m.tableName || m.name).toLowerCase();
    return (
      mName === lower ||
      mName === singular ||
      tName === lower ||
      tName === singular ||
      singularize(tName) === singular
    );
  });
}

function resolveTargets(
  description: string,
  explicitTables: string[] | undefined,
  models: ParsedSchemaModel[],
): ResolvedTarget[] {
  if (explicitTables && explicitTables.length > 0) {
    return explicitTables.map((raw) => {
      const model = matchModelByToken(raw, models);
      return {
        tableName: model?.tableName || raw,
        schemaName: model?.schema,
        model,
      };
    });
  }

  const matched: ResolvedTarget[] = [];
  const seen = new Set<string>();
  const words = description.toLowerCase().match(/[a-z_][a-z0-9_]*/g) ?? [];
  for (const word of words) {
    const candidate = matchModelByToken(word, models)
      ?? (word === 'customer' || word === 'customers' ? matchModelByToken('user', models) : undefined);
    if (candidate && !seen.has(candidate.name)) {
      seen.add(candidate.name);
      matched.push({
        tableName: candidate.tableName || candidate.name,
        schemaName: candidate.schema,
        model: candidate,
      });
    }
  }
  return matched;
}

function findJoinCondition(left: ParsedSchemaModel | undefined, right: ParsedSchemaModel | undefined): { leftKey: string; rightKey: string } {
  if (left && right) {
    const rightToLeft = right.relations?.find((r) => r.toModel.toLowerCase() === left.name.toLowerCase());
    if (rightToLeft) {
      return {
        leftKey: rightToLeft.toField || 'id',
        rightKey: rightToLeft.foreignKey || `${left.name.charAt(0).toLowerCase()}${left.name.slice(1)}Id`,
      };
    }
    const leftToRight = left.relations?.find((r) => r.toModel.toLowerCase() === right.name.toLowerCase());
    if (leftToRight) {
      return {
        leftKey: leftToRight.toField || 'id',
        rightKey: leftToRight.foreignKey || `${left.name.charAt(0).toLowerCase()}${left.name.slice(1)}Id`,
      };
    }
  }
  return { leftKey: 'id', rightKey: left ? `${left.name.charAt(0).toLowerCase()}${left.name.slice(1)}Id` : 'userId' };
}

function pickSelectColumns(target: ResolvedTarget | undefined, dialect: SqlDialect, alias?: string): string {
  const prefix = alias ? `${alias}.` : '';
  const fields = target?.model?.fields.filter((f) => !f.relation) ?? [];
  if (fields.length === 0) return `${prefix}*`;
  return fields
    .slice(0, 4)
    .map((f) => `${prefix}${quoteIdent(f.name, dialect)}`)
    .join(', ');
}

function pickOrderColumn(target: ResolvedTarget | undefined): string | undefined {
  const fields = target?.model?.fields ?? [];
  const created = fields.find((f) => /^(created_?at|created|timestamp|updated_?at)$/i.test(f.name));
  if (created) return created.name;
  const idField = fields.find((f) => f.isId);
  return idField?.name;
}

function formatTableRef(target: ResolvedTarget, dialect: SqlDialect): string {
  const base = qualifyTable(target.tableName, target.schemaName, dialect);
  return dialect === 'mssql' ? `${base} WITH (NOLOCK)` : base;
}

function buildSelectWithLimit(
  selectClause: string,
  fromClause: string,
  orderByClause: string | undefined,
  limit: number | undefined,
  dialect: SqlDialect,
): string {
  const orderLine = orderByClause ? `\n${orderByClause}` : '';
  if (limit !== undefined && dialect === 'mssql') {
    return `SELECT TOP ${limit} ${selectClause}\nFROM ${fromClause}${orderLine};`;
  }
  const limitLine = limit !== undefined ? `\nLIMIT ${limit}` : '';
  return `SELECT ${selectClause}\nFROM ${fromClause}${orderLine}${limitLine};`;
}

function generateSqlFromDescription(
  description: string,
  explicitTables: string[] | undefined,
  dialect: SqlDialect,
  models: ParsedSchemaModel[],
): { sql: string; tables: string[] } {
  const desc = description.toLowerCase();
  if (/\bselect\b/i.test(description) && /\bfrom\b/i.test(description)) {
    return { sql: description, tables: explicitTables ?? extractTableNames(description) };
  }

  const targets = resolveTargets(description, explicitTables, models);
  const fallbackPrimary: ResolvedTarget = {
    tableName: desc.includes('order') && !desc.includes('user') ? 'Orders' : 'Users',
    schemaName: dialect === 'mssql' ? 'dbo' : undefined,
  };
  const primary = targets[0] ?? fallbackPrimary;
  const limitMatch = desc.match(/\b(?:top|first|last|latest|recent|limit)\s+(\d+)\b/i);
  const parsedLimit = limitMatch?.[1] ? Math.max(1, parseInt(limitMatch[1], 10)) : undefined;

  if (targets.length >= 2 || desc.includes('join') || (desc.includes('with') && (desc.includes('order') || desc.includes('user')))) {
    const left = targets[0] ?? {
      tableName: models.find((m) => m.name === 'User')?.tableName || 'User',
      schemaName: models.find((m) => m.name === 'User')?.schema,
      model: models.find((m) => m.name === 'User'),
    };
    const right = targets[1] ?? {
      tableName: models.find((m) => m.name === 'Order')?.tableName || 'Order',
      schemaName: models.find((m) => m.name === 'Order')?.schema,
      model: models.find((m) => m.name === 'Order'),
    };
    const { leftKey, rightKey } = findJoinCondition(left.model, right.model);
    const leftCols = pickSelectColumns(left, dialect, 'a');
    const rightCols = pickSelectColumns(right, dialect, 'b');
    const leftRef = qualifyTable(left.tableName, left.schemaName, dialect);
    const rightRef = qualifyTable(right.tableName, right.schemaName, dialect);
    const nolock = dialect === 'mssql' ? ' WITH (NOLOCK)' : '';
    const orderCol = pickOrderColumn(left) || leftKey;
    const sql = buildSelectWithLimit(
      `${leftCols}, ${rightCols}`,
      `${leftRef} a${nolock}\nLEFT JOIN ${rightRef} b${nolock} ON a.${quoteIdent(leftKey, dialect)} = b.${quoteIdent(rightKey, dialect)}`,
      `ORDER BY a.${quoteIdent(orderCol, dialect)} ASC`,
      parsedLimit,
      dialect,
    );
    return { sql, tables: [left.tableName, right.tableName] };
  }

  if (desc.includes('count')) {
    const countAlias = quoteIdent(`${singularize(primary.tableName)}Count`, dialect);
    return {
      sql: `SELECT COUNT(*) AS ${countAlias}\nFROM ${formatTableRef(primary, dialect)};`,
      tables: [primary.tableName],
    };
  }

  if (desc.includes('recent') || desc.includes('latest') || desc.includes('last') || parsedLimit !== undefined) {
    const limit = parsedLimit ?? 10;
    const orderCol = pickOrderColumn(primary) ?? 'createdAt';
    const selectCols = primary.model ? pickSelectColumns(primary, dialect) : '*';
    const sql = buildSelectWithLimit(
      selectCols,
      formatTableRef(primary, dialect),
      `ORDER BY ${quoteIdent(orderCol, dialect)} DESC`,
      limit,
      dialect,
    );
    return { sql, tables: [primary.tableName] };
  }

  if (desc.includes('all') || desc.includes('list')) {
    const orderCol = pickOrderColumn(primary);
    const selectCols = primary.model ? pickSelectColumns(primary, dialect) : '*';
    const sql = buildSelectWithLimit(
      selectCols,
      formatTableRef(primary, dialect),
      orderCol ? `ORDER BY ${quoteIdent(orderCol, dialect)} DESC` : undefined,
      undefined,
      dialect,
    );
    return { sql, tables: [primary.tableName] };
  }

  const selectCols = primary.model ? pickSelectColumns(primary, dialect) : '*';
  return {
    sql: buildSelectWithLimit(selectCols, formatTableRef(primary, dialect), undefined, undefined, dialect),
    tables: [primary.tableName],
  };
}

interface SqlScanResult {
  strippedSql: string;
  statements: string[];
  hasUnbalancedQuotes: boolean;
  hasUnbalancedParens: boolean;
  doubleQuotedValueAssignment: boolean;
}

/**
 * Scans SQL while respecting comments and quoted literals so validation and
 * explanation never confuse text inside quotes with SQL syntax.
 */
function scanSql(sql: string): SqlScanResult {
  const parts: string[] = [];
  const statements: string[] = [];
  let currentStmt = '';
  let parenDepth = 0;
  let hasUnbalancedQuotes = false;
  let hasUnbalancedParens = false;

  for (let i = 0; i < sql.length;) {
    const ch = sql[i]!;
    const rest = sql.slice(i);

    if (rest.startsWith('--')) {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end + 1;
      parts.push(' ');
      continue;
    }
    if (rest.startsWith('/*')) {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) {
        hasUnbalancedQuotes = true;
        break;
      }
      i = end + 2;
      parts.push(' ');
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      let closed = false;
      const start = i;
      i++;
      while (i < sql.length) {
        if (sql[i] === '\\' && ch !== '[') {
          i += 2;
          continue;
        }
        if (sql[i] === close) {
          i++;
          if (sql[i] === close) {
            i++;
            continue;
          }
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        hasUnbalancedQuotes = true;
      }
      const literal = sql.slice(start, i);
      // Preserve identifier brackets/quotes for table extraction while masking single-quoted strings.
      const masked = ch === "'" ? "'_'" : literal;
      parts.push(masked);
      currentStmt += masked;
      continue;
    }

    const dollar = rest.match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)?.[0];
    if (dollar) {
      const end = sql.indexOf(dollar, i + dollar.length);
      if (end < 0) {
        hasUnbalancedQuotes = true;
        parts.push("'_'");
        currentStmt += "'_'";
        break;
      }
      i = end + dollar.length;
      parts.push("'_'");
      currentStmt += "'_'";
      continue;
    }

    if (ch === '(') parenDepth++;
    if (ch === ')') {
      parenDepth--;
      if (parenDepth < 0) hasUnbalancedParens = true;
    }

    if (ch === ';') {
      if (currentStmt.trim()) statements.push(currentStmt.trim());
      currentStmt = '';
      parts.push(';');
      i++;
      continue;
    }

    parts.push(ch);
    currentStmt += ch;
    i++;
  }

  if (currentStmt.trim()) statements.push(currentStmt.trim());
  if (parenDepth !== 0) hasUnbalancedParens = true;

  const strippedSql = parts.join('');
  const doubleQuotedValueAssignment = /(?:=|!=|<>|\bSET\s+\w+\s*=)\s*"[^"]*"/i.test(strippedSql);

  return {
    strippedSql,
    statements,
    hasUnbalancedQuotes,
    hasUnbalancedParens,
    doubleQuotedValueAssignment,
  };
}

function extractTableNames(sql: string): string[] {
  const tables: string[] = [];
  const regex = /(?:FROM|JOIN|INTO|UPDATE)\s+(?:(?:\[([^\]]+)\]|"([^"]+)"|`([^`]+)`|(\w+))\.)?(?:\[([^\]]+)\]|"([^"]+)"|`([^`]+)`|(\w+))/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(sql)) !== null) {
    const table = match[5] ?? match[6] ?? match[7] ?? match[8];
    if (table) tables.push(table);
  }
  return [...new Set(tables)];
}

function explainSqlQuery(sql: string, dialect?: SqlDialect) {
  const { strippedSql } = scanSql(sql);
  const tables = extractTableNames(strippedSql);
  const hasJoin = /\bJOIN\b/i.test(strippedSql);
  const hasWhere = /\bWHERE\b/i.test(strippedSql);
  const hasGroupBy = /\bGROUP\s+BY\b/i.test(strippedSql);
  const hasHaving = /\bHAVING\b/i.test(strippedSql);
  const hasSubquery = /\(\s*SELECT\b/i.test(strippedSql);
  const hasCte = /^\s*WITH\s+[A-Za-z_]\w*\s+AS\s*\(/i.test(strippedSql);
  const hasAggregate = /\b(COUNT|SUM|AVG|MIN|MAX)\s*\(/i.test(strippedSql);
  const hasNolock = /\bWITH\s*\(\s*NOLOCK\s*\)/i.test(strippedSql);
  const hasTop = /\bSELECT\s+TOP\s+\d+\b/i.test(strippedSql);
  const hasLimit = /\bLIMIT\s+\d+\b/i.test(strippedSql);

  let complexity: 'simple' | 'moderate' | 'complex' = 'simple';
  if (hasSubquery || hasCte || (hasJoin && (hasAggregate || hasGroupBy || hasHaving))) {
    complexity = 'complex';
  } else if (hasJoin || hasGroupBy || hasAggregate || hasHaving) {
    complexity = 'moderate';
  }

  const notes: string[] = [];
  const effectiveDialect = dialect ?? 'mssql';
  if (effectiveDialect === 'mssql' && !hasNolock && /^\s*SELECT\b/i.test(strippedSql)) {
    notes.push('Consider adding WITH (NOLOCK) for read-only MSSQL queries to avoid blocking');
  }
  if (effectiveDialect !== 'mssql' && hasNolock) {
    notes.push(`WITH (NOLOCK) is T-SQL-specific and is not supported in ${DIALECT_LABELS[effectiveDialect]}`);
  }
  if (effectiveDialect !== 'mssql' && hasTop) {
    notes.push(`SELECT TOP is T-SQL-specific; use LIMIT in ${DIALECT_LABELS[effectiveDialect]}`);
  }
  if (effectiveDialect === 'mssql' && hasLimit) {
    notes.push('LIMIT is not supported in MSSQL; use SELECT TOP N or OFFSET ... FETCH NEXT');
  }
  if (!hasWhere && /\b(UPDATE|DELETE)\b/i.test(strippedSql)) {
    notes.push('WARNING: No WHERE clause - this will affect ALL rows');
  }
  if (hasSubquery || hasCte) notes.push('Contains subquery/CTE - verify execution plan for performance');
  if (/\bSELECT\s+\*\b/i.test(strippedSql)) {
    notes.push('SELECT * returns all columns; consider selecting only needed columns');
  }

  return {
    original: sql,
    interpretedIntent: hasJoin
      ? 'Joining multiple tables to retrieve related data'
      : hasAggregate
        ? 'Aggregating data across rows'
        : 'Retrieving rows from a table',
    generatedSql: sql,
    tables,
    estimatedComplexity: complexity,
    ...(dialect ? { dialect } : {}),
    notes: notes.length > 0 ? notes : undefined,
  };
}

function validateSqlQuery(sql: string, dialect?: SqlDialect) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const suggestions: string[] = [];

  if (!sql || sql.trim().length === 0) {
    errors.push('Query is empty');
    return {
      isValid: false,
      errors,
      warnings,
      ...(dialect ? { dialect } : {}),
      suggestions: ['Provide a valid SQL query'],
    };
  }

  const scan = scanSql(sql);
  const trimmed = scan.strippedSql.trim();

  if (scan.hasUnbalancedQuotes) {
    errors.push('Unbalanced SQL quote or bracket delimiter');
  }
  if (scan.hasUnbalancedParens) {
    errors.push('Unbalanced parentheses in SQL query');
  }
  if (scan.statements.length > 1) {
    errors.push('Multiple SQL statements detected after semicolon; run one statement at a time');
  }

  if (!/^\s*(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|MERGE|WITH|EXEC|EXPLAIN|PRAGMA)\b/i.test(trimmed)) {
    errors.push('Query must start with a valid SQL statement');
  }

  if (/['"]\s*OR\s+(?:['"]?1['"]?\s*=\s*['"]?1['"]?|TRUE)\b/i.test(sql)) {
    errors.push('Query appears to contain a SQL injection tautology pattern');
  }

  if (/\bDROP\b/i.test(trimmed)) warnings.push('Query contains DROP statement - verify this is intentional');
  if (/\bTRUNCATE\b/i.test(trimmed)) warnings.push('Query contains TRUNCATE - this will remove all data from the table');
  if (/\bEXEC\b|\bsp_executesql\b/i.test(trimmed)) {
    warnings.push('Query uses dynamic execution - verify SQL injection is not possible');
  }
  if (/\bSELECT\s+\*\b/i.test(trimmed)) {
    suggestions.push('Replace SELECT * with specific column names for better performance and clarity');
  }
  if (!/\bWHERE\b/i.test(trimmed) && /^\s*(UPDATE|DELETE)\b/i.test(trimmed)) {
    errors.push('UPDATE/DELETE without WHERE clause will affect ALL rows - add a WHERE condition');
  }

  if (dialect && dialect !== 'mssql') {
    if (/\bWITH\s*\(\s*NOLOCK\s*\)/i.test(trimmed)) {
      warnings.push(`WITH (NOLOCK) is T-SQL-specific and unsupported in ${DIALECT_LABELS[dialect]}`);
      suggestions.push('Remove WITH (NOLOCK) for non-MSSQL dialects');
    }
    if (/\bSELECT\s+TOP\s+\d+\b/i.test(trimmed)) {
      warnings.push(`SELECT TOP is T-SQL-specific and unsupported in ${DIALECT_LABELS[dialect]}`);
      suggestions.push('Use LIMIT N instead of SELECT TOP N');
    }
    if (/^\s*EXEC\b/i.test(trimmed)) {
      warnings.push(`EXEC is T-SQL-specific and may not run in ${DIALECT_LABELS[dialect]}`);
    }
  }
  if (dialect === 'mssql' && /\bLIMIT\s+\d+\b/i.test(trimmed)) {
    warnings.push('LIMIT is not valid T-SQL in MSSQL');
    suggestions.push('Use SELECT TOP N or OFFSET ... FETCH NEXT in MSSQL');
  }
  if (dialect && dialect !== 'sqlite' && /^\s*PRAGMA\b/i.test(trimmed)) {
    warnings.push(`PRAGMA statements are SQLite-specific and unsupported in ${DIALECT_LABELS[dialect]}`);
  }
  if (scan.doubleQuotedValueAssignment && (dialect === 'mssql' || dialect === 'postgres')) {
    warnings.push('Double quotes appear to be used around a string value; standard SQL uses single quotes');
    suggestions.push("Wrap string literals in single quotes (e.g. 'value')");
  }

  return {
    isValid: errors.length === 0,
    errors,
    warnings,
    ...(dialect ? { dialect } : {}),
    suggestions: suggestions.length > 0 ? suggestions : undefined,
  };
}
