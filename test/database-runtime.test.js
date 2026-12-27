const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { databaseTool } = require('../dist/tools/database-tools');
const { describeColumns, parseTableReference } = require('../dist/tools/describe-table');

test('parseTableReference and describeColumns split schema-qualified and quoted table names', async () => {
  assert.deepEqual(parseTableReference('users'), { table: 'users' });
  assert.deepEqual(parseTableReference('sales.orders'), { table: 'orders', schema: 'sales' });
  assert.deepEqual(parseTableReference('[sales].[orders]'), { table: 'orders', schema: 'sales' });
  assert.deepEqual(parseTableReference('"analytics"."events"', 'override'), { table: 'events', schema: 'override' });

  const captured = [];
  const makeStub = (dialect) => ({
    dialect,
    async exec(sql, params) {
      captured.push({ dialect, sql, params });
      return [{ name: 'id', type: 'int', nullable: 'NO', primary_key: 1 }];
    },
  });

  await describeColumns(makeStub('mssql'), '[sales].[orders]');
  assert.deepEqual(captured.at(-1).params, { p_0: 'orders', p_1: 'sales' });
  assert.match(captured.at(-1).sql, /c\.TABLE_SCHEMA = @p_1/);

  await describeColumns(makeStub('postgres'), '"analytics"."events"');
  assert.deepEqual(captured.at(-1).params, { p_0: 'events', p_1: 'analytics' });

  await describeColumns(makeStub('mysql'), 'orders');
  assert.deepEqual(captured.at(-1).params, { p_0: 'orders' });
  assert.match(captured.at(-1).sql, /c\.TABLE_SCHEMA = DATABASE\(\)/);

  await describeColumns(makeStub('mysql'), '`reporting`.`metrics`');
  assert.deepEqual(captured.at(-1).params, { p_0: 'metrics', p_1: 'reporting' });
  assert.match(captured.at(-1).sql, /c\.TABLE_SCHEMA = @p_1/);
});

test('database(describe) resolves schema-qualified @@schema models from .an5 files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'an5-agent-schema-qual-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'sales.an5'),
      'model SalesOrder {\n  id INT @id\n  total DECIMAL(10, 2)\n  @@schema("sales")\n  @@map("orders")\n}\n',
    );
    const described = await databaseTool.execute(
      { action: 'describe', tableName: '[sales].[orders]' },
      { schemaPath: dir },
    );
    assert.equal(described.source, 'schema');
    assert.equal(described.schema, 'sales');
    assert.equal(described.tableName, 'orders');
    assert.ok(described.columns.some((c) => c.name === 'total'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('database rejects writes before connecting and reports correct mock row count', async () => {
  for (const sql of [
    'SELECT 1; DELETE FROM users',
    'SELECT * INTO copy FROM users',
    'TRUNCATE TABLE users',
    'WITH deleted AS (DELETE FROM users RETURNING *) SELECT * FROM deleted',
    'WITH src AS (SELECT 1 AS id) INSERT INTO users SELECT id FROM src',
    'PRAGMA table_info(users)',
  ]) {
    assert.equal((await databaseTool.execute({ action: 'execute', sql })).success, false);
  }
  const result = await databaseTool.execute({ action: 'execute', sql: "SELECT ';' AS value" });
  assert.equal(result.adapter, 'mock');
  assert.equal(result.rowCount, result.rows.length);
  const cteResult = await databaseTool.execute({ action: 'execute', sql: 'WITH cte AS (SELECT id FROM users) SELECT id FROM cte' });
  assert.equal(cteResult.success, true);
  assert.equal(cteResult.adapter, 'mock');
  const described = await databaseTool.execute({ action: 'describe', tableName: 'nonexistent_review_table' });
  assert.deepEqual(described.columns, []);
  assert.match(described.error, /No connection string/);
});

test('database executes, describes and checks health through installed SQLite adapter', async () => {
  const { createAn5Adapter } = require('@an5/adapters');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'an5-agent-db-'));
  const connectionString = path.join(dir, 'test.sqlite');
  const adapter = createAn5Adapter({ connectionString });
  try {
    await adapter.exec('CREATE TABLE review_unique_table (key INTEGER PRIMARY KEY, value TEXT)');
    await adapter.exec("INSERT INTO review_unique_table (key, value) VALUES (1, 'one'), (2, 'two')");
    await adapter.$disconnect();
    const health = await databaseTool.execute({ action: 'health', connectionString });
    assert.equal(health.connected, true, health.error);
    assert.match(health.serverVersion, /^\d+\./);
    const result = await databaseTool.execute({ action: 'execute', connectionString, sql: 'SELECT @value AS value', params: { value: 42 } });
    assert.equal(result.success, true, result.error);
    assert.equal(result.rows[0].value, 42);
    const cteExec = await databaseTool.execute({
      action: 'execute',
      connectionString,
      sql: 'WITH filtered AS (SELECT key, value FROM review_unique_table WHERE key = @target) SELECT key, value FROM filtered',
      params: { target: 2 },
    });
    assert.equal(cteExec.success, true, cteExec.error);
    assert.deepEqual(cteExec.rows, [{ key: 2, value: 'two' }]);
    const described = await databaseTool.execute({ action: 'describe', connectionString, tableName: 'review_unique_table' });
    assert.equal(described.error, undefined);
    assert.equal(described.columns[0].isPrimaryKey, true);
    const failed = await databaseTool.execute({ action: 'execute', connectionString, sql: 'SELECT * FROM missing_table' });
    assert.equal(failed.success, false);
    assert.equal((await databaseTool.execute({ action: 'health', connectionString })).connected, true);
  } finally { await adapter.$disconnect(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('database(health) checks external vector stores and metadata parser preserves isId', async () => {
  const { tryLoadFromFile } = require('../dist/tools/metadata');
  const originalFetch = global.fetch;
  try {
    global.fetch = async (url) => {
      if (String(url).includes('healthy-nbase')) {
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          async text() { return JSON.stringify({ status: 'ok' }); },
        };
      }
      return {
        ok: false,
        status: 503,
        headers: new Map([['content-type', 'application/json']]),
        async text() { return JSON.stringify({ status: 'error', error: 'NBase index warming up' }); },
      };
    };

    const up = await databaseTool.execute({ action: 'health', connectionString: 'nbase://healthy-nbase:1307' });
    assert.equal(up.connected, true, up.error);
    assert.equal(up.serverVersion, 'nbase');
    assert.equal(up.databaseName, 'http://healthy-nbase:1307');

    const down = await databaseTool.execute({ action: 'health', connectionString: 'nbase://down-nbase:1307' });
    assert.equal(down.connected, false);
    assert.match(down.error, /health check failed/i);

    const qdrantDown = await databaseTool.execute({ action: 'health', connectionString: 'qdrant://down-qdrant:6333/docs' });
    assert.equal(qdrantDown.connected, false);
    assert.match(qdrantDown.error, /503|unavailable|failed/i);

    const sheetsHealth = await databaseTool.execute({
      action: 'health',
      connectionString: 'googlesheets://sp_agent_health;apiKey=test_key',
    });
    assert.equal(sheetsHealth.connected, true, sheetsHealth.error);
    assert.equal(sheetsHealth.serverVersion, 'googlesheets');
    assert.equal(sheetsHealth.databaseName, 'sp_agent_health');
  } finally {
    global.fetch = originalFetch;
  }

  const metaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'an5-agent-meta-pk-'));
  try {
    const metaPath = path.join(metaDir, 'an5Metadata.ts');
    fs.writeFileSync(
      metaPath,
      'export const modelToTable = { CustomCounter: "counters" };\n'
      + 'export const modelFields = { CustomCounter: { seq: { ts: "number", sql: "INT", isId: true }, label: { ts: "string", sql: "NVARCHAR(100)", isId: false } } };\n'
      + 'export const relationMap = { CustomCounter: {} };\n',
    );
    const parsedMeta = tryLoadFromFile(metaPath);
    assert.equal(parsedMeta.modelFields.CustomCounter.seq.isId, true);
    assert.equal(parsedMeta.modelFields.CustomCounter.label.isId, false);

    fs.writeFileSync(
      path.join(metaDir, 'counter.an5'),
      'model CustomCounter {\n  seq   INT @id\n  label NVARCHAR(100)\n  @@map("counters")\n}\n',
    );
    const described = await databaseTool.execute(
      { action: 'describe', tableName: 'CustomCounter' },
      { schemaPath: metaDir },
    );
    assert.equal(described.source, 'schema');
    assert.equal(described.columns.find((c) => c.name === 'seq').isPrimaryKey, true);
    assert.equal(described.columns.find((c) => c.name === 'label').isPrimaryKey, false);
    assert.deepEqual(described.indexes, [{ name: 'PK_counters', columns: ['seq'], isUnique: true, isPrimary: true }]);
  } finally {
    fs.rmSync(metaDir, { recursive: true, force: true });
  }
});
