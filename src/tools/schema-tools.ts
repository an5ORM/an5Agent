import { z } from 'zod';
import type { Tool } from './tool-types';
import { ModelSchema } from './tool-types';
import { loadMetadata } from './metadata';

const schemaInputSchema = z.object({
  action: z.enum(['list', 'describe', 'relations']).describe('Action to perform'),
  schemaPath: z.string().optional().describe('Path to .an5 schema file or directory'),
  modelName: z.string().optional().describe('Model name (required for describe, optional for relations)'),
});

const schemaOutputSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('list'),
    models: z.array(
      z.object({
        name: z.string(),
        schema: z.string().optional(),
        fieldCount: z.number(),
        relationCount: z.number(),
      })
    ),
    totalModels: z.number(),
  }),
  z.object({
    action: z.literal('describe'),
    model: ModelSchema.nullable(),
    found: z.boolean(),
  }),
  z.object({
    action: z.literal('relations'),
    relations: z.array(
      z.object({
        fromModel: z.string(),
        fromField: z.string(),
        toModel: z.string(),
        toField: z.string(),
        type: z.enum(['one-to-many', 'many-to-one', 'one-to-one', 'many-to-many']),
        description: z.string().optional(),
      })
    ),
  }),
]);

export interface ParsedSchemaField {
  name: string;
  type: string;
  sqlType?: string;
  isRequired: boolean;
  isUnique?: boolean;
  isIndexed?: boolean;
  isId?: boolean;
  hasDefault?: boolean;
  dbType?: string;
  relation?: string;
  description?: string;
}

export interface ParsedSchemaRelation {
  fromField: string;
  toModel: string;
  toField: string;
  foreignKey?: string;
  type: string;
  description?: string;
}

export interface ParsedSchemaModel {
  name: string;
  tableName?: string;
  schema?: string;
  description?: string;
  isView?: boolean;
  indexes?: string[];
  fields: ParsedSchemaField[];
  relations?: ParsedSchemaRelation[];
}

export const schemaTool: Tool = {
  name: 'schema',
  description:
    'Explore data models and schema structure. Actions: list (all models), describe (model details), relations (foreign keys).',
  inputSchema: schemaInputSchema,
  outputSchema: schemaOutputSchema,
  async execute(input: z.infer<typeof schemaInputSchema>, context) {
    const models = await parseModels(context?.schemaPath || input.schemaPath);

    switch (input.action) {
      case 'list': {
        return {
          action: 'list' as const,
          models: models.map((m) => ({
            name: m.name,
            schema: m.schema,
            fieldCount: m.fields.length,
            relationCount: m.relations?.length ?? 0,
          })),
          totalModels: models.length,
        };
      }
      case 'describe': {
        const raw = models.find((m) => m.name === input.modelName) ?? null;
        const model = raw
          ? {
              ...raw,
              relations: raw.relations?.map((r: any) => ({
                ...r,
                type: r.type as 'one-to-many' | 'many-to-one' | 'one-to-one' | 'many-to-many',
              })),
            }
          : null;
        return { action: 'describe' as const, model, found: model !== null };
      }
      case 'relations': {
        const allRelations = models.flatMap((m) =>
          (m.relations ?? []).map((r: any) => ({
            fromModel: m.name,
            fromField: r.fromField,
            toModel: r.toModel,
            toField: r.toField,
            type: r.type as 'one-to-many' | 'many-to-one' | 'one-to-one' | 'many-to-many',
            ...(r.description ? { description: r.description } : {}),
          }))
        );
        const relations = input.modelName
          ? allRelations.filter((r) => r.fromModel === input.modelName || r.toModel === input.modelName)
          : allRelations;
        return { action: 'relations' as const, relations };
      }
    }
  },
};

/**
 * Parses the schema with `@an5/orm`'s own SchemaParser.
 *
 * The provider is read from the project's config: the ORM validates field types
 * per provider, so parsing as SQL Server would reject a schema written for
 * another database and send the caller to the fallback for no reason.
 *
 * Returns undefined when the package is not installed, so the caller can fall
 * back to the local parsers instead of failing.
 */
interface ModelModifiers {
  isView: boolean;
  uniqueFields: Set<string>;
  indexedFields: Set<string>;
}

function parseDirectiveFieldList(rawList: string): string[] {
  return rawList
    .split(',')
    .map((part) => part.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

function extractModelModifiersFromContent(content: string): Map<string, ModelModifiers> {
  const result = new Map<string, ModelModifiers>();
  const blockRegex = /\b(model|view)\s+(\w+)\s*\{([^}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(content)) !== null) {
    const kind = match[1];
    const name = match[2];
    const body = match[3] ?? '';
    if (!name) continue;

    const uniqueFields = new Set<string>();
    const indexedFields = new Set<string>();

    const indexRe = /@@index\s*\(\s*\[([^\]]+)\]/g;
    let idxMatch: RegExpExecArray | null;
    while ((idxMatch = indexRe.exec(body)) !== null) {
      for (const col of parseDirectiveFieldList(idxMatch[1] ?? '')) {
        indexedFields.add(col);
      }
    }

    const uniqueRe = /@@unique\s*\(\s*\[([^\]]+)\]/g;
    let uqMatch: RegExpExecArray | null;
    while ((uqMatch = uniqueRe.exec(body)) !== null) {
      const cols = parseDirectiveFieldList(uqMatch[1] ?? '');
      for (const col of cols) {
        indexedFields.add(col);
      }
      if (cols.length === 1 && cols[0]) {
        uniqueFields.add(cols[0]);
      }
    }

    for (const rawLine of body.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('//') || line.startsWith('@@')) continue;
      const parts = line.split(/\s+/);
      const fieldName = parts[0];
      if (!fieldName) continue;
      if (line.includes('@id') || line.includes('@index')) {
        indexedFields.add(fieldName);
      }
      if (line.includes('@unique')) {
        uniqueFields.add(fieldName);
        indexedFields.add(fieldName);
      }
    }

    result.set(name, {
      isView: kind === 'view',
      uniqueFields,
      indexedFields,
    });
  }
  return result;
}

function readModelModifiersForDir(schemaDir: string): Map<string, ModelModifiers> {
  const fs = require('fs');
  const path = require('path');
  const merged = new Map<string, ModelModifiers>();
  try {
    const files = fs.readdirSync(schemaDir).filter((f: string) => f.endsWith('.an5')).sort();
    for (const file of files) {
      const content = fs.readFileSync(path.join(schemaDir, file), 'utf8');
      for (const [name, mods] of extractModelModifiersFromContent(content)) {
        merged.set(name, mods);
      }
    }
  } catch {
    // Ignore errors when reading optional index/unique modifiers.
  }
  return merged;
}

async function parseWithOrmGenerator(
  schemaPath?: string,
  preferredProvider?: string,
): Promise<ParsedSchemaModel[] | undefined> {
  const target = schemaPath || defaultSchemaPath();
  if (!target) return undefined;

  const fs = require('fs');
  const path = require('path');
  let dir: string;
  try {
    const fullPath = path.resolve(target);
    dir = fs.statSync(fullPath).isDirectory() ? fullPath : path.dirname(fullPath);
  } catch {
    return undefined;
  }
  if (fs.readdirSync(dir).some((f: string) => f.endsWith('.an5')) === false) return undefined;

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const gen = require('@an5/orm/generator');
    const provider = preferredProvider || (typeof gen.providerForProject === 'function'
      ? gen.providerForProject(path.dirname(dir))
      : undefined);
    const models = await new gen.SchemaParser(dir, provider).parse();
    const modifierMap = readModelModifiersForDir(dir);
    return models.map((m: any) => {
      const mods = modifierMap.get(m.name);
      const indexedList = mods ? Array.from(mods.indexedFields) : [];
      return {
        name: m.name,
        tableName: m.tableName || m.name,
        schema: m.schemaName,
        description: m.description,
        isView: Boolean(m.isView || mods?.isView),
        ...(indexedList.length > 0 ? { indexes: indexedList } : {}),
        fields: m.fields.map((f: any) => ({
          name: f.name,
          type: f.type,
          sqlType: f.sqlType,
          isRequired: !f.isOptional,
          isUnique: Boolean(f.isUnique || mods?.uniqueFields.has(f.name)),
          isIndexed: Boolean(f.isId || f.isUnique || mods?.indexedFields.has(f.name)),
          isId: f.isId,
          hasDefault: f.hasDefault,
          description: f.description,
        })),
        relations: m.relations.map((r: any) => ({
          fromField: r.name,
          toModel: r.type,
          toField: r.localKey || 'id',
          foreignKey: r.foreignKey,
          type: r.isArray ? 'one-to-many' : 'many-to-one',
          description: r.description,
        })),
      };
    });
  } catch {
    return undefined;
  }
}

export async function parseModels(schemaPath?: string, preferredProvider?: string): Promise<ParsedSchemaModel[]> {
  // `@an5/orm` is the single source of truth for `.an5` syntax, so use its
  // parser whenever the project has it installed. Only a workspace without the
  // ORM falls back to the regex parsing below.
  const generatorModels = await parseWithOrmGenerator(schemaPath, preferredProvider);
  if (generatorModels && generatorModels.length > 0) return generatorModels;

  // When an explicit schemaPath is provided, parse it directly instead of
  // shadowing it with unrelated workspace-level generated metadata.
  if (!schemaPath) {
    const metadata = loadMetadata();
    if (metadata) {
      const { modelToTable, modelFields } = metadata;
      return Object.entries(modelToTable).map(([modelName, tableName]) => {
        const fields = modelFields[modelName] || {};
        const fieldList = Object.entries(fields).map(([fieldName, fieldDef]: [string, any]) => {
          const ts = typeof fieldDef === 'string' ? fieldDef : (fieldDef?.ts || '');
          const sql = typeof fieldDef === 'string' ? '' : (fieldDef?.sql || '');
          const description = typeof fieldDef === 'string' ? undefined : fieldDef?.description;
          return {
            name: fieldName,
            type: ts,
            sqlType: sql,
            isRequired: !ts.endsWith('?'),
            isId: fieldName === 'id',
            hasDefault: fieldName === 'id' || fieldName === 'createdAt',
            ...(description ? { description } : {}),
          };
        });
        const normalizedName = modelName.charAt(0).toUpperCase() + modelName.slice(1);
        return { name: normalizedName, tableName, schema: 'dbo', fields: fieldList };
      });
    }
  }

  const target = schemaPath || defaultSchemaPath();
  if (target) {
    try {
      const fs = require('fs');
      const path = require('path');
      const fullPath = path.resolve(target);
      const stat = fs.statSync(fullPath);
      const files = stat.isDirectory()
        ? fs.readdirSync(fullPath).filter((f: string) => f.endsWith('.an5'))
        : [path.basename(fullPath)];
      const allModels: any[] = [];
      for (const file of files) {
        const dir = stat.isDirectory() ? fullPath : path.dirname(fullPath);
        const content = fs.readFileSync(path.join(dir, file), 'utf-8');
        allModels.push(...parseAn5Content(content));
      }
      if (allModels.length > 0) return allModels;
    } catch {}
  }
  return sampleModels();
}

export function resolveSchemaDir(schemaPath?: string): string | undefined {
  const path = require('path');
  const fs = require('fs');
  if (schemaPath) {
    try {
      const fullPath = path.resolve(schemaPath);
      const stat = fs.statSync(fullPath);
      if (stat.isDirectory()) {
        return fs.readdirSync(fullPath).some((f: string) => f.endsWith('.an5')) ? fullPath : undefined;
      }
      return fullPath.endsWith('.an5') ? fullPath : undefined;
    } catch {
      return undefined;
    }
  }
  return defaultSchemaPath();
}

export function defaultSchemaPath(): string | undefined {
  const path = require('path');
  const candidates = [
    path.join(__dirname, '..', '..', '..', 'an5Schema'),
    path.join(process.cwd(), 'an5Schema'),
    path.join(process.cwd(), 'schema'),
  ];
  try {
    const fs = require('fs');
    for (const dir of candidates) {
      if (fs.existsSync(dir)) {
        const files = fs.readdirSync(dir).filter((f: string) => f.endsWith('.an5'));
        if (files.length > 0) return dir;
      }
    }
  } catch {}
  return undefined;
}

function parseAn5Content(content: string): ParsedSchemaModel[] {
  const models: ParsedSchemaModel[] = [];
  const modifierMap = extractModelModifiersFromContent(content);
  const blockRegex = /\b(model|view)\s+(\w+)\s*\{([^}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(content)) !== null) {
    const kind = match[1];
    const name = match[2] ?? '';
    const body = match[3];
    if (body === undefined) continue;
    const mods = modifierMap.get(name);
    const fields: ParsedSchemaField[] = [];
    const relations: ParsedSchemaRelation[] = [];
    const lines = body.split('\n').map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (line.startsWith('//') || line.startsWith('@@')) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 2) continue;
      const fieldName = parts[0] ?? '';
      const fieldType = parts[1] ?? '';
      const attrs = line.substring(line.indexOf(fieldType) + fieldType.length).trim();
      const isId = attrs.includes('@id');
      const isUnique = attrs.includes('@unique') || Boolean(mods?.uniqueFields.has(fieldName));
      const isIndexed = isId || isUnique || attrs.includes('@index') || Boolean(mods?.indexedFields.has(fieldName));
      const hasDefault = attrs.includes('@default');
      const dbMatch = attrs.match(/@db\.(\w+)/);
      const dbType = dbMatch ? dbMatch[1] : undefined;
      const relMatch = line.match(/(\w+)\s+(\w+)\s+@relation\(([^)]*)\)/);
      const lineDescription = line.match(/@description\("(.+)"\)/)?.[1];
      if (relMatch) {
        const relArgs = relMatch[3] ?? '';
        const fk = relArgs.match(/fields:\s*\[([^\]]+)\]/)?.[1]?.split(',')[0]?.trim();
        const ref = relArgs.match(/references:\s*\[([^\]]+)\]/)?.[1]?.split(',')[0]?.trim();
        relations.push({
          fromField: relMatch[1] ?? fieldName,
          toModel: relMatch[2] ?? '',
          toField: ref || 'id',
          ...(fk ? { foreignKey: fk } : {}),
          type: 'many-to-one',
          ...(lineDescription ? { description: lineDescription } : {}),
        });
      }
      fields.push({
        name: fieldName,
        type: fieldType,
        isRequired: !fieldType.endsWith('?'),
        isUnique,
        isIndexed,
        isId,
        hasDefault,
        ...(dbType ? { dbType } : {}),
        ...(relMatch?.[2] ? { relation: relMatch[2] } : {}),
        ...(lineDescription ? { description: lineDescription } : {}),
      });
    }
    const tableName = body.match(/@@map\("([^"]+)"\)/)?.[1];
    const schemaName = body.match(/@@schema\("([^"]+)"\)/)?.[1];
    const modelDescription = body.match(/@@description\("(.+)"\)/)?.[1];
    const indexes = mods ? Array.from(mods.indexedFields) : [];
    models.push({
      name,
      ...(tableName ? { tableName } : {}),
      ...(schemaName ? { schema: schemaName } : {}),
      isView: kind === 'view',
      ...(indexes.length > 0 ? { indexes } : {}),
      fields,
      relations,
      ...(modelDescription ? { description: modelDescription } : {}),
    });
  }
  return models;
}

function sampleModels() {
  return [
    {
      name: 'User',
      schema: 'dbo',
      fields: [
        { name: 'id', type: 'String', isRequired: true, isId: true, hasDefault: true, dbType: 'NVarChar(1000)' },
        { name: 'email', type: 'String', isRequired: true, isUnique: true, dbType: 'NVarChar(255)' },
        { name: 'name', type: 'String', isRequired: false, dbType: 'NVarChar(255)' },
        { name: 'createdAt', type: 'DateTime', isRequired: true, hasDefault: true, dbType: 'DateTime2' },
      ],
      relations: [
        { fromField: 'id', toModel: 'Order', toField: 'userId', type: 'one-to-many' },
      ],
    },
    {
      name: 'Order',
      schema: 'dbo',
      fields: [
        { name: 'id', type: 'String', isRequired: true, isId: true, hasDefault: true, dbType: 'NVarChar(1000)' },
        { name: 'userId', type: 'String', isRequired: true, dbType: 'NVarChar(1000)' },
        { name: 'total', type: 'Int', isRequired: true, hasDefault: true, dbType: 'Int' },
        { name: 'createdAt', type: 'DateTime', isRequired: true, hasDefault: true, dbType: 'DateTime2' },
      ],
      relations: [
        { fromField: 'userId', toModel: 'User', toField: 'id', type: 'many-to-one' },
      ],
    },
  ];
}
