import type { Tool, ToolContext } from './tools';
import {
  schemaTool,
  queryTool,
  databaseTool,
  generateClientCode,
  generateCode,
  analyzeSchema,
  retrieveTool,
  taskTool,
} from './tools';
import { defaultSchemaPath } from './tools/schema-tools';

export type { Tool, ToolContext } from './tools';
export {
  schemaTool,
  queryTool,
  databaseTool,
  generateClientCode,
  generateCode,
  analyzeSchema,
  retrieveTool,
  taskTool,
} from './tools';
export { indexSchema, indexQuerySamples, retrieveSchema, retrieveQuerySamples, parseAn5Schema, autoSyncSchemaIndex, checkSchemaIndexStale } from './rag/indexer';

export interface DatabaseInsight {
  databaseName?: string;
  schemaName?: string;
  tables: string[];
  notes?: string[];
}

export interface AgentContext {
  userQuestion: string;
  database?: DatabaseInsight;
  toolContext?: ToolContext;
}

export interface AgentResponse {
  answer: string;
  toolCalls?: Array<{ tool: string; input: unknown; output: unknown }>;
}

const DEFAULT_TOOLS: Tool[] = [
  schemaTool,
  queryTool,
  databaseTool,
  generateClientCode,
  generateCode,
  analyzeSchema,
  retrieveTool,
  taskTool,
];

export class An5Agent {
  private tools: Map<string, Tool>;

  constructor(tools?: Tool[]) {
    this.tools = new Map();
    const allTools = [...DEFAULT_TOOLS, ...(tools ?? [])];
    for (const tool of allTools) {
      this.tools.set(tool.name, tool);
    }
  }

  getTools(): Tool[] {
    return Array.from(this.tools.values());
  }

  getTool(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  addTool(tool: Tool): void {
    this.tools.set(tool.name, tool);
  }

  async executeTool(name: string, input: unknown, context?: ToolContext): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`Tool "${name}" not found. Available tools: ${Array.from(this.tools.keys()).join(', ')}`);
    }
    return tool.execute(input, context);
  }

  async process(context: AgentContext): Promise<AgentResponse> {
    const { userQuestion, database, toolContext } = context;
    const q = userQuestion.toLowerCase();
    const toolCalls: Array<{ tool: string; input: unknown; output: unknown }> = [];

    // Application code requests are routed once, separately from SQL/client generation.
    if (/(viết|sinh|tạo)\s+(mã|code|hàm)|(?:write|generate|create)\s+(?:a\s+)?(?:function|service|repository|application code|code)/i.test(userQuestion) && !/generate.*client/i.test(userQuestion)) { // an5:allow-non-english
      const output = await this.executeTool('generateCode', { request: userQuestion }, toolContext) as { status: string; code?: string; language: string };
      return { answer: output.code || `Prepared AN5 code context for ${output.language}. The calling model must use the returned schema and APIs to produce the requested code.`, toolCalls: [{ tool: 'generateCode', input: { request: userQuestion }, output }] };
    }

    // Schema tool
    if ((q.includes('list') || q.includes('what') || q.includes('show') || q.includes('schema?')) && (q.includes('model') || q.includes('table') || q.includes('schema'))) {
      const output = await this.executeTool('schema', { action: 'list', schemaPath: toolContext?.schemaPath }, toolContext);
      toolCalls.push({ tool: 'schema', input: { action: 'list' }, output });
    }

    if (q.includes('describe') || q.includes('detail') || q.includes('structure')) {
      const modelName = extractModelName(userQuestion);
      if (modelName) {
        const output = await this.executeTool('schema', { action: 'describe', modelName, schemaPath: toolContext?.schemaPath }, toolContext);
        toolCalls.push({ tool: 'schema', input: { action: 'describe', modelName }, output });
      }
    }

    if (q.includes('relation') || q.includes('foreign') || q.includes('join') || q.includes('connect')) {
      const output = await this.executeTool('schema', { action: 'relations', schemaPath: toolContext?.schemaPath }, toolContext);
      toolCalls.push({ tool: 'schema', input: { action: 'relations' }, output });
    }

    const sqlBlock = userQuestion.match(/```sql\s*([\s\S]*?)```/);
    const requestedDialect = detectQuestionSqlDialect(userQuestion);

    // Query tool
    if (!sqlBlock && (q.includes('query') || q.includes('sql') || q.includes('select') || q.includes('generate')) && !isClientCodeRequest(userQuestion)) {
      const input = {
        action: 'generate' as const,
        description: userQuestion,
        ...(requestedDialect ? { dialect: requestedDialect } : {}),
      };
      const output = await this.executeTool('query', input, toolContext);
      toolCalls.push({ tool: 'query', input, output });
    }

    if (sqlBlock) {
      if ((q.includes('explain') || q.includes('understand'))) {
        const input = {
          action: 'explain' as const,
          sql: sqlBlock[1],
          ...(requestedDialect ? { dialect: requestedDialect } : {}),
        };
        const output = await this.executeTool('query', input, toolContext);
        toolCalls.push({ tool: 'query', input, output });
      }
      if (q.includes('validate') || q.includes('check') || q.includes('test')) {
        const input = {
          action: 'validate' as const,
          sql: sqlBlock[1],
          ...(requestedDialect ? { dialect: requestedDialect } : {}),
        };
        const output = await this.executeTool('query', input, toolContext);
        toolCalls.push({ tool: 'query', input, output });
      }
    }

    // Database tool
    if (sqlBlock && (q.includes('execute') || q.includes('run'))) {
      const output = await this.executeTool('database', { action: 'execute', sql: sqlBlock[1], connectionString: toolContext?.connectionString }, toolContext);
      toolCalls.push({ tool: 'database', input: { action: 'execute', sql: sqlBlock[1] }, output });
    }

    if (q.includes('describe') && (q.includes('table') || q.includes('column'))) {
      const tableName = extractTableName(userQuestion);
      if (tableName) {
        const output = await this.executeTool('database', { action: 'describe', tableName, connectionString: toolContext?.connectionString }, toolContext);
        toolCalls.push({ tool: 'database', input: { action: 'describe', tableName }, output });
      }
    }

    if (q.includes('ping') || q.includes('status') || q.includes('connect')) {
      const output = await this.executeTool('database', { action: 'health', connectionString: toolContext?.connectionString }, toolContext);
      toolCalls.push({ tool: 'database', input: { action: 'health' }, output });
    }

    if ((q.includes('collection') || q.includes('collections')) && (q.includes('list') || q.includes('show'))) {
      const output = await this.executeTool('database', { action: 'list_collections', connectionString: toolContext?.connectionString }, toolContext);
      toolCalls.push({ tool: 'database', input: { action: 'list_collections' }, output });
    }

    // Code generation tools
    if (isClientCodeRequest(userQuestion)) {
      const lang = detectClientLanguage(userQuestion) ?? 'typescript';
      const output = await this.executeTool('generateClientCode', { schemaPath: toolContext?.schemaPath || defaultSchemaPath() || '.', language: lang }, toolContext);
      toolCalls.push({ tool: 'generateClientCode', input: { language: lang }, output });
    }

    if (q.includes('analyze') || q.includes('review') || q.includes('health')) {
      const output = await this.executeTool('analyzeSchema', { schemaPath: toolContext?.schemaPath }, toolContext);
      toolCalls.push({ tool: 'analyzeSchema', input: {}, output });
    }

    // Retrieve tool
    if (q.includes('search') || q.includes('find') || q.includes('similar')) {
      if (q.includes('query') || q.includes('sql')) {
        const output = await this.executeTool('retrieve', { action: 'queries', query: userQuestion }, toolContext);
        toolCalls.push({ tool: 'retrieve', input: { action: 'queries', query: userQuestion }, output });
      } else {
        const output = await this.executeTool('retrieve', { action: 'schema', query: userQuestion }, toolContext);
        toolCalls.push({ tool: 'retrieve', input: { action: 'schema', query: userQuestion }, output });
      }
    }

    // Task tool
    if (q.includes('task') || q.includes('todo') || q.includes('issue list')) {
      if (q.includes('create') || q.includes('add') || q.includes('new')) {
        const typeMatch = userQuestion.match(/\b(bug|warning|todo|issue|optimization|concern)\b/i);
        const type = (typeMatch?.[1] ?? 'ISSUE').toUpperCase();
        const output = await this.executeTool('task', { action: 'create', type, description: userQuestion, workspaceDir: toolContext?.schemaPath }, toolContext);
        toolCalls.push({ tool: 'task', input: { action: 'create', type, description: userQuestion }, output });
      } else if (q.includes('delete') || q.includes('remove')) {
        const idMatch = userQuestion.match(/TASK-[\d]+-[\w]+/);
        if (idMatch) {
          const output = await this.executeTool('task', { action: 'delete', taskId: idMatch[0], workspaceDir: toolContext?.schemaPath }, toolContext);
          toolCalls.push({ tool: 'task', input: { action: 'delete', taskId: idMatch[0] }, output });
        }
      } else {
        const statusMatch = userQuestion.match(/\b(todo|in-progress|done)\b/i);
        const output = await this.executeTool('task', { action: 'list', status: statusMatch?.[1], workspaceDir: toolContext?.schemaPath }, toolContext);
        toolCalls.push({ tool: 'task', input: { action: 'list', status: statusMatch?.[1] }, output });
      }
    }

    return {
      toolCalls,
      answer: buildAnswer(userQuestion, database, toolCalls),
    };
  }
}

export function createAgent(tools?: Tool[]): An5Agent {
  return new An5Agent(tools);
}

function detectClientLanguage(question: string): string | null {
  const q = question.toLowerCase();
  if (/\bpython\b|\bpy\b/.test(q)) return 'python';
  if (/c#|\bcsharp\b|\.net\b|\bdotnet\b/.test(q)) return 'dotnet';
  if (/\brust\b/.test(q)) return 'rust';
  if (/\bgolang\b|\bgo\b/.test(q)) return 'golang';
  if (/\bkotlin\b/.test(q)) return 'kotlin';
  if (/\bswift\b/.test(q)) return 'swift';
  if (/\bjava\b/.test(q)) return 'java';
  if (/\btypescript\b|\bts\b/.test(q)) return 'typescript';
  return null;
}

function isClientCodeRequest(question: string): boolean {
  const q = question.toLowerCase();
  if (!q.includes('generate')) return false;
  return q.includes('client') || q.includes('code') || detectClientLanguage(question) !== null;
}

function detectQuestionSqlDialect(question: string): 'mssql' | 'postgres' | 'mysql' | 'sqlite' | undefined {
  const q = question.toLowerCase();
  if (/\b(postgres|postgresql)\b/.test(q)) return 'postgres';
  if (/\b(mysql|mysql2|mariadb)\b/.test(q)) return 'mysql';
  if (/\bsqlite\b/.test(q)) return 'sqlite';
  if (/\b(mssql|t-?sql|sql\s*server)\b/.test(q)) return 'mssql';
  return undefined;
}

function extractModelName(question: string): string | null {
  const patterns = [
    /describe\s+(?:the\s+)?(\w+)\s+(?:model|table)/i,
    /(\w+)\s+(?:model|table)\s+(?:details|structure|schema)/i,
    /tell\s+me\s+about\s+(\w+)/i,
    /what\s+is\s+(\w+)/i,
  ];
  for (const pattern of patterns) {
    const match = question.match(pattern);
    if (match) {
      const name = match[1];
      if (name === undefined) continue;
      if (!['the', 'a', 'an', 'this', 'that', 'your', 'my'].includes(name.toLowerCase())) {
        return name;
      }
    }
  }
  return null;
}

function extractTableName(question: string): string | null {
  const patterns = [
    /describe\s+(?:the\s+)?(\w+)\s+table/i,
    /table\s+(\w+)/i,
    /columns?\s+(?:of|in)\s+(\w+)/i,
  ];
  for (const pattern of patterns) {
    const match = question.match(pattern);
    if (match) {
      const name = match[1];
      if (name === undefined) continue;
      if (!['the', 'a', 'an', 'this', 'that', 'your', 'my'].includes(name.toLowerCase())) {
        return name;
      }
    }
  }
  return null;
}

function buildAnswer(question: string, _database?: DatabaseInsight, toolCalls?: Array<{ tool: string; input: unknown; output: unknown }>): string {
  if (toolCalls && toolCalls.length > 0) {
    return toolCalls.map((tc) => formatToolOutput(tc.tool, tc.output)).join('\n\n');
  }
  const parts = [`Question: ${question}`, 'No specific tools were triggered. Try asking about:'];
  parts.push('- List models/tables in the schema');
  parts.push('- Describe a specific table structure');
  parts.push('- Generate a SQL query from description');
  parts.push('- Explain or validate a SQL query');
  parts.push('- Analyze schema for issues');
  parts.push('- Generate client code');
  return parts.join('\n');
}

function formatToolOutput(toolName: string, output: any): string {
  switch (toolName) {
    case 'schema': {
      if (output.action === 'list') {
        const models = output.models ?? [];
        if (models.length === 0) return 'No models found in schema.';
        const lines = models.map((m: any) => `  - **${m.name}** (${m.fieldCount} fields, ${m.relationCount} relations)`);
        return `Found **${output.totalModels}** models:\n${lines.join('\n')}`;
      }
      if (output.action === 'describe') {
        if (!output.found) return 'Model not found.';
        const m = output.model;
        if (!m) return 'Model not found.';
        const fields = (m.fields ?? []).map((f: any) =>
          `  - \`${f.name}\`: ${f.type}${f.isRequired ? '' : '?'}${f.isId ? ' 🔑' : ''}${f.isUnique ? ' ⚡' : ''}${f.dbType ? ` [${f.dbType}]` : ''}${f.relation ? ` → ${f.relation}` : ''}`
        ).join('\n');
        return `**${m.name}** ${m.schema ? `(${m.schema})` : ''}\n\nFields:\n${fields}`;
      }
      if (output.action === 'relations') {
        const rels = output.relations ?? [];
        if (rels.length === 0) return 'No relations defined.';
        return rels
          .map((r: any) => `  - \`${r.fromModel}.${r.fromField}\` → \`${r.toModel}.${r.toField}\` (${r.type})${r.description ? ` — ${r.description}` : ''}`)
          .join('\n');
      }
      break;
    }
    case 'query': {
      if (output.action === 'generate') {
        return `**Generated SQL:**\n\`\`\`sql\n${output.sql}\n\`\`\`\n${output.explanation}${output.warnings?.length ? '\n\n⚠️ ' + output.warnings.join('\n') : ''}`;
      }
      if (output.action === 'explain') {
        return `**Query Analysis:**\n- Intent: ${output.interpretedIntent}\n- Tables: ${output.tables.join(', ')}\n- Complexity: ${output.estimatedComplexity}${output.notes?.length ? '\n- Notes:\n  - ' + output.notes.join('\n  - ') : ''}`;
      }
      if (output.action === 'validate') {
        if (output.isValid) return '✅ Query looks valid.' + (output.warnings?.length ? '\n\n⚠️ Warnings:\n- ' + output.warnings.join('\n- ') : '');
        return '❌ Validation errors:\n- ' + (output.errors ?? []).join('\n- ') + (output.suggestions?.length ? '\n\n💡 Suggestions:\n- ' + output.suggestions.join('\n- ') : '');
      }
      break;
    }
    case 'database': {
      if (output.action === 'execute') {
        if (!output.success) return `❌ Query failed: ${output.error}`;
        const rows = output.rows ?? [];
        return `✅ Query returned ${output.rowCount} rows in ${output.executionTimeMs}ms\n\`\`\`json\n${JSON.stringify(rows, null, 2)}\n\`\`\``;
      }
      if (output.action === 'describe') {
        const source = output.source === 'schema' ? ' (from schema)' : '';
        const cols = output.columns ?? [];
        const lines = cols.map((c: any) => `  - \`${c.name}\`: ${c.type}${c.isPrimaryKey ? ' 🔑' : ''}${c.isNullable ? '' : ' NOT NULL'}`);
        return `**${output.tableName}** (${output.schema})${source}\n\nColumns:\n${lines.join('\n')}`;
      }
      if (output.action === 'health') {
        if (!output.connected) return `❌ Connection failed: ${output.error}`;
        return `✅ Connected to **${output.databaseName}**\n- Server: ${output.serverVersion}\n- Latency: ${output.latencyMs}ms`;
      }
      if (output.action === 'vector_search') {
        if (!output.success) return `❌ Vector search failed: ${output.error}`;
        const rows = output.rows ?? [];
        return `✅ Vector search (${output.provider || 'vector'}) returned ${output.rowCount} hits in ${output.executionTimeMs}ms\n\`\`\`json\n${JSON.stringify(rows, null, 2)}\n\`\`\``;
      }
      if (output.action === 'list_collections') {
        if (!output.success) return `❌ Failed to list collections: ${output.error}`;
        const collections = output.collections ?? [];
        if (collections.length === 0) return `No vector collections found (${output.provider || 'unknown'}).`;
        return `✅ Vector collections (${output.provider || 'vector'}):\n${collections.map((c: string) => `  - \`${c}\``).join('\n')}`;
      }
      break;
    }
    case 'generateClientCode': {
      if (!output.success) return `❌ Generation failed: ${output.message}`;
      return `✅ ${output.message}\n\nFiles:\n${output.files.map((f: any) => `  - \`${f.path}\``).join('\n')}`;
    }
    case 'analyzeSchema': {
      const issues = output.issues ?? [];
      const summary = output.summary ?? {};
      const parts = [`**Schema Analysis:**`];
      parts.push(`- Models: ${summary.totalModels}, Fields: ${summary.totalFields}, Relations: ${summary.totalRelations}`);
      if (summary.missingPrimaryKeys > 0) parts.push(`- ⚠️ Missing PKs: ${summary.missingPrimaryKeys}`);
      if (issues.length > 0) {
        parts.push('', 'Issues:');
        for (const issue of issues) {
          const icon = issue.severity === 'error' ? '❌' : issue.severity === 'warning' ? '⚠️' : '💡';
          parts.push(`  ${icon} [${issue.model}] ${issue.message}`);
          if (issue.suggestion) parts.push(`     → ${issue.suggestion}`);
        }
      }
      return parts.join('\n');
    }
    case 'retrieve': {
      const results = output.results ?? [];
      if (results.length === 0) return 'No results found.';
      const lines = results.map((r: any) => `  - (score: ${r.score?.toFixed(2) || 'N/A'}) ${r.content.substring(0, 100)}...`);
      return `**${output.action === 'schema' ? 'Schema' : 'Query'} Results:**\n${lines.join('\n')}`;
    }
    case 'task': {
      if (output.action === 'create') {
        if (!output.task) return '❌ Failed to create task';
        return `✅ Task created: **${output.task.id}**\n- Title: ${output.task.title}\n- Priority: ${output.task.priority}\n- Status: ${output.task.status}`;
      }
      if (output.action === 'list') {
        const tasks = output.tasks ?? [];
        if (tasks.length === 0) return '📋 No tasks found.';
        const lines = tasks.map((t: any) => `  - \`${t.id}\` [${t.status}] ${t.priority} — ${t.title}`);
        return `📋 **${output.total}** tasks:\n${lines.join('\n')}`;
      }
      if (output.action === 'update') {
        if (!output.task) return '❌ Task not found or update failed';
        return `✅ Task ${output.task.id} updated: status=${output.task.status}, priority=${output.task.priority}`;
      }
      if (output.action === 'delete') {
        return output.success ? '✅ Task deleted' : '❌ Task not found';
      }
      break;
    }
    default:
      return JSON.stringify(output, null, 2);
  }
  return JSON.stringify(output, null, 2);
}
