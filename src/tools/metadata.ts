import fs from 'fs';
import path from 'path';

/** The database providers this workspace can target; see `@an5/orm`. */
type Provider = 'mssql' | 'postgres' | 'mysql' | 'sqlite' | 'googlesheets';

export interface Metadata {
  modelToTable: Record<string, string>;
  relationMap: Record<string, any>;
  modelFields: Record<string, Record<string, { ts: string; sql: string; isId?: boolean; description?: string }>>;
}

function findClosingBrace(text: string, openIdx: number): number {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inStr) {
      if (esc) { esc = false; } else if (ch === '\\') { esc = true; } else if (ch === '"') { inStr = false; }
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return text.length;
}

function scanObjectBlocks(body: string, onObject: (key: string, inner: string) => void, onString?: (key: string, value: string) => void): void {
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s,]/.test(body[i]!)) i += 1;
    if (i >= body.length) break;
    const objKey = body.slice(i).match(/^(\w+)\s*:\s*\{/);
    if (objKey) {
      const openIdx = i + objKey[0].length - 1;
      const closeIdx = findClosingBrace(body, openIdx);
      onObject(objKey[1]!, body.slice(openIdx + 1, closeIdx));
      i = closeIdx + 1;
      continue;
    }
    const strKey = body.slice(i).match(/^(\w+)\s*:\s*"((?:\\.|[^"\\])*)"/);
    if (strKey) {
      onString?.(strKey[1]!, strKey[2]!.replace(/\\"/g, '"'));
      i += strKey[0].length;
      continue;
    }
    i += 1;
  }
}

export function tryLoadFromFile(filePath: string): Metadata | null {
  try {
    const absPath = path.resolve(filePath);
    if (!fs.existsSync(absPath)) return null;
    const content = fs.readFileSync(absPath, 'utf-8');

    // Strip TS interface declarations
    const cleaned = content
      .replace(/export\s+interface\s+\w+[^}]+\}/gs, '')
      .replace(/\/\/.*$/gm, '')
      .trim();

    // Extract modelToTable
    const mttMatch = cleaned.match(/export\s+const\s+modelToTable[^=]+=\s*\{([^}]+)\}/);
    const modelToTable: Record<string, string> = {};
    if (mttMatch) {
      const body = mttMatch[1] ?? '';
      body.split(',').forEach((line: string) => {
        const kv = line.trim().match(/(\w+)\s*:\s*"([^"]+)"/);
        const k = kv?.[1];
        const v = kv?.[2];
        if (k !== undefined && v !== undefined) modelToTable[k] = v;
      });
    }

    // Extract modelFields — supports both legacy flat format and nested { ts, sql, isId } format.
    const mfStart = cleaned.match(/export\s+const\s+modelFields[^=]+=\s*\{/);
    const modelFields: Record<string, Record<string, { ts: string; sql: string; isId?: boolean; description?: string }>> = {};
    if (mfStart && mfStart.index !== undefined) {
      const openIdx = mfStart.index + mfStart[0].length - 1;
      const closeIdx = findClosingBrace(cleaned, openIdx);
      const block = cleaned.slice(openIdx + 1, closeIdx);
      scanObjectBlocks(block, (modelKey, fieldBlock) => {
        const fields: Record<string, { ts: string; sql: string; isId?: boolean; description?: string }> = {};
        scanObjectBlocks(
          fieldBlock,
          (fieldKey, fieldBody) => {
            const ts = fieldBody.match(/\bts\s*:\s*"([^"]*)"/)?.[1];
            const sql = fieldBody.match(/\bsql\s*:\s*"([^"]*)"/)?.[1];
            const isIdRaw = fieldBody.match(/\bisId\s*:\s*(true|false)\b/)?.[1];
            const description = fieldBody.match(/\bdescription\s*:\s*"((?:\\.|[^"\\])*)"/)?.[1];
            if (ts !== undefined) {
              fields[fieldKey] = {
                ts,
                sql: sql ?? '',
                ...(isIdRaw !== undefined ? { isId: isIdRaw === 'true' } : {}),
                ...(description ? { description: description.replace(/\\"/g, '"') } : {}),
              };
            }
          },
          (fieldKey, rawTs) => {
            fields[fieldKey] = { ts: rawTs, sql: mapLegacyTsToSql(rawTs.replace('?', '')) };
          },
        );
        modelFields[modelKey] = fields;
      });
    }

    // Extract relationMap
    const rmMatch = cleaned.match(/export\s+const\s+relationMap[^=]+=\s*\{([\s\S]+?)\};/);
    const relationMap: Record<string, any> = {};
    if (rmMatch) {
      const block = rmMatch[1] ?? '';
      const modelBlocks = block.match(/(\w+)\s*:\s*\{([^}]*)\}/g);
      if (modelBlocks) {
        modelBlocks.forEach((mb: string) => {
          const m = mb.match(/(\w+)\s*:\s*\{([^}]*)\}/);
          const modelKey = m?.[1];
          if (modelKey !== undefined) relationMap[modelKey] = {};
        });
      }
    }

    if (Object.keys(modelToTable).length > 0) {
      return { modelToTable, relationMap, modelFields };
    }
  } catch {}
  return null;
}

/**
 * The database this workspace targets, or undefined when it cannot be told.
 *
 * Only used by the legacy path below; current generated metadata carries the type
 * the schema file declared.
 */
function projectProvider(): Provider | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const gen = require('@an5/orm/generator');
    if (typeof gen.providerForProject !== 'function') return undefined;
    return gen.providerForProject(path.resolve(__dirname, '..', '..', '..')) as Provider;
  } catch {
    return undefined;
  }
}

/**
 * A column type for a TypeScript type, for a client generated before the metadata
 * carried `sql`.
 *
 * Delegated to the ORM so the name is one that provider actually has: the previous
 * hardcoded SQL Server list produced `NVARCHAR(255)` and `BIT` for a PostgreSQL or
 * SQLite project, which the ORM's own validator then rejected.
 */
function mapLegacyTsToSql(tsType: string): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const gen = require('@an5/orm/generator');
    if (typeof gen.defaultSqlTypeForTs !== 'function') return 'NVARCHAR(MAX)';
    const provider = projectProvider();
    return provider
      ? gen.defaultSqlTypeForTs(tsType, provider)
      : gen.defaultSqlTypeForTs(tsType);
  } catch {
    return 'NVARCHAR(MAX)';
  }
}

export function loadMetadata(): Metadata | null {
  try {
    const clientDir = path.join(__dirname, '..', '..', '..', 'an5Client', 'typescript');
    const tsPath = path.join(clientDir, 'an5Metadata.ts');
    const jsPath = path.join(clientDir, 'an5Metadata.js');

    // The compiled metadata is CommonJS, so require it and read the real
    // objects instead of guessing at the source text.
    if (fs.existsSync(jsPath)) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const mod = require(jsPath) as Partial<Metadata>;
        if (mod.modelToTable || mod.modelFields) {
          return {
            modelToTable: mod.modelToTable ?? {},
            relationMap: mod.relationMap ?? {},
            modelFields: mod.modelFields ?? {},
          };
        }
      } catch {}
    }
    return tryLoadFromFile(jsPath) || tryLoadFromFile(tsPath);
  } catch {}
  return null;
}
