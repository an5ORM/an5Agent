function stripIdentQuotes(segment: string): string {
  const trimmed = segment.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1).replace(/\]\]/g, ']').trim();
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/""/g, '"').trim();
  }
  if (trimmed.startsWith('`') && trimmed.endsWith('`')) {
    return trimmed.slice(1, -1).replace(/``/g, '`').trim();
  }
  return trimmed;
}

/** Split `[schema].[table]` or `schema.table` into `{ schema, table }`, preserving an explicit schema argument. */
export function parseTableReference(rawTable: string, explicitSchema?: string): { table: string; schema?: string } {
  const trimmed = rawTable.trim();
  const segments: string[] = [];
  const tokenPattern = /\[(?:\]\]|[^\]])+\]|"(?:""|[^"])+"|`(?:``|[^`])+`|[^.]+/g;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(trimmed)) !== null) {
    const clean = stripIdentQuotes(match[0]);
    if (clean) segments.push(clean);
  }
  const table = segments.length > 0 ? segments[segments.length - 1]! : trimmed;
  const parsedSchema = segments.length >= 2 ? segments[segments.length - 2] : undefined;
  const resolvedSchema = explicitSchema?.trim() || parsedSchema;
  return { table, ...(resolvedSchema ? { schema: resolvedSchema } : {}) };
}

export function isGoogleSheetsAdapter(adapter: any): boolean {
  return (
    adapter?.dialect === 'googlesheets'
    || (typeof adapter?.readRange === 'function'
      && typeof adapter?.listSheets === 'function'
      && typeof adapter?.config?.spreadsheetId === 'string')
  );
}

export function safeSheetTabName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 255 || /[\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid table or collection name "${name}".`);
  }
  return trimmed;
}

function escapeSheetTabName(name: string): string {
  return name.includes(' ') || /[^\w]/.test(name) ? `'${name.replace(/'/g, "''")}'` : name;
}

/** Read column metadata through the adapter's supported raw-query or Google Sheets API. */
export async function describeColumns(adapter: any, table: string, schema?: string): Promise<any[]> {
  const parsed = parseTableReference(table, schema);
  if (isGoogleSheetsAdapter(adapter)) {
    if (typeof adapter?.readRange !== 'function') {
      throw new Error('Table introspection requires readRange() on Google Sheets adapters');
    }
    const rows = await adapter.readRange(`${escapeSheetTabName(parsed.table)}!A1:ZZ1`);
    if (!Array.isArray(rows) || rows.length === 0 || !Array.isArray(rows[0])) {
      return [];
    }
    const headers = rows[0]
      .map((cell: any) => String(cell ?? '').trim())
      .filter((name: string) => name.length > 0);
    return headers.map((name: string) => ({
      name,
      type: 'string',
      isNullable: name.toLowerCase() !== 'id',
      isPrimaryKey: name.toLowerCase() === 'id',
    }));
  }
  if (adapter.dialect === 'sqlite') {
    // table-valued PRAGMA accepts a bound name and cannot inject identifiers.
    const rows = await adapter.exec('SELECT * FROM pragma_table_info(@p_0)', { p_0: parsed.table });
    return rows.map((row: any) => ({ name: row.name, type: row.type,
      isNullable: !row.notnull && !row.pk, isPrimaryKey: !!row.pk,
      ...(row.dflt_value != null ? { defaultValue: String(row.dflt_value) } : {}) }));
  }
  if (!['mssql', 'postgres', 'mysql'].includes(adapter.dialect)) {
    throw new Error(`Table introspection is unsupported for ${adapter.dialect}`);
  }
  const defaultSchema = 'dbo';
  const schemaFilter = !parsed.schema
    ? adapter.dialect === 'mysql'
      ? 'DATABASE()'
      : adapter.dialect === 'postgres'
        ? 'current_schema()'
        : '@p_1'
    : '@p_1';
  const typeExpr = adapter.dialect === 'postgres'
    ? "CASE WHEN c.DATA_TYPE IN ('USER-DEFINED', 'ARRAY') THEN COALESCE(NULLIF(c.UDT_NAME, ''), c.DATA_TYPE) ELSE c.DATA_TYPE END"
    : 'c.DATA_TYPE';
  const rows = await adapter.exec(`SELECT c.COLUMN_NAME AS name, ${typeExpr} AS type,
    c.IS_NULLABLE AS nullable, c.CHARACTER_MAXIMUM_LENGTH AS max_length,
    c.COLUMN_DEFAULT AS default_value,
    CASE WHEN EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
      JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k ON k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
        AND k.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND k.TABLE_NAME = tc.TABLE_NAME
      WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' AND tc.TABLE_NAME = c.TABLE_NAME
        AND tc.TABLE_SCHEMA = c.TABLE_SCHEMA AND k.COLUMN_NAME = c.COLUMN_NAME)
      THEN 1 ELSE 0 END AS primary_key
    FROM INFORMATION_SCHEMA.COLUMNS c
    WHERE c.TABLE_NAME = @p_0 AND c.TABLE_SCHEMA = ${schemaFilter}
    ORDER BY c.ORDINAL_POSITION`, { p_0: parsed.table, ...(schemaFilter === '@p_1' ? { p_1: parsed.schema || defaultSchema } : {}) });
  return rows.map((row: any) => ({ name: row.name, type: row.type,
    isNullable: row.nullable === 'YES', isPrimaryKey: Number(row.primary_key) === 1,
    ...(row.max_length != null ? { maxLength: Number(row.max_length) } : {}),
    ...(row.default_value != null ? { defaultValue: String(row.default_value) } : {}) }));
}
