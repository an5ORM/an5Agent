const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAn5Adapter } = require('@an5/adapters');
const { createAgent } = require('../dist/index');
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
      const target = String(url);
      if (target.includes('healthy-nbase')) {
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          async text() { return JSON.stringify({ status: 'ok' }); },
        };
      }
      if (target.includes('sheets.googleapis.com') && target.includes('sp_agent_health')) {
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          async text() { return JSON.stringify({ sheets: [{ properties: { title: 'Sheet1', sheetId: 0 } }] }); },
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

test('database(vector_search) and database(list_collections) validate inputs and query SQLite + NBase', async () => {
  // 1. Validation before connecting
  assert.equal((await databaseTool.execute({ action: 'list_collections' })).success, false);
  assert.equal((await databaseTool.execute({ action: 'vector_search', tableName: 'docs', vector: [1, 0] })).success, false);

  const cs = 'nbase://127.0.0.1:1307/docs';
  const missingTable = await databaseTool.execute({ action: 'vector_search', vector: [1, 0], connectionString: cs });
  assert.equal(missingTable.success, false);
  assert.match(missingTable.error, /tableName/i);

  const missingQuery = await databaseTool.execute({ action: 'vector_search', tableName: 'docs', vector: [], connectionString: cs });
  assert.equal(missingQuery.success, false);
  assert.match(missingQuery.error, /vector or text/i);

  const badTake = await databaseTool.execute({ action: 'vector_search', tableName: 'docs', vector: [1, 0], take: 51, connectionString: cs });
  assert.equal(badTake.success, false);
  assert.match(badTake.error, /between 1 and 50/i);

  const badAlpha = await databaseTool.execute({ action: 'vector_search', tableName: 'docs', text: 'auth', alpha: 1.5, connectionString: cs });
  assert.equal(badAlpha.success, false);
  assert.match(badAlpha.error, /alpha/i);

  const badIdent = await databaseTool.execute({ action: 'vector_search', tableName: 'docs; DROP TABLE users', vector: [1, 0], connectionString: cs });
  assert.equal(badIdent.success, false);
  assert.match(badIdent.error, /Invalid table or collection name/i);

  // 2. Real local SQLite vector similarity + list_collections
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'an5-agent-vec-sqlite-'));
  const dbPath = path.join(dir, 'vectors.db');
  const sqliteCs = `sqlite://${dbPath}`;
  const sqliteAdapter = createAn5Adapter({ connectionString: sqliteCs });
  try {
    await sqliteAdapter.$connect();
    await sqliteAdapter.exec('CREATE TABLE embeddings (id TEXT PRIMARY KEY, title TEXT, embedding TEXT)');
    await sqliteAdapter.exec('INSERT INTO embeddings (id, title, embedding) VALUES (@p_0, @p_1, @p_2)', {
      p_0: 'd1', p_1: 'Exact Match', p_2: JSON.stringify([1, 0, 0]),
    });
    await sqliteAdapter.exec('INSERT INTO embeddings (id, title, embedding) VALUES (@p_0, @p_1, @p_2)', {
      p_0: 'd2', p_1: 'Orthogonal', p_2: JSON.stringify([0, 1, 0]),
    });
    await sqliteAdapter.$disconnect();

    const sqliteCollections = await databaseTool.execute({ action: 'list_collections', connectionString: sqliteCs });
    assert.equal(sqliteCollections.success, true, sqliteCollections.error);
    assert.deepEqual(sqliteCollections.collections, []);
    assert.equal(sqliteCollections.vectorOnly, false);

    const sqliteSearch = await databaseTool.execute({
      action: 'vector_search',
      tableName: 'embeddings',
      vector: [1, 0, 0],
      take: 2,
      distanceMetric: 'cosine',
      connectionString: sqliteCs,
    });
    assert.equal(sqliteSearch.success, true, sqliteSearch.error);
    assert.equal(sqliteSearch.provider, 'sqlite');
    assert.equal(sqliteSearch.vectorOnly, false);
    assert.equal(sqliteSearch.rowCount, 2);
    assert.equal(sqliteSearch.rows[0].id, 'd1');
    assert.ok(sqliteSearch.rows[0].distance <= sqliteSearch.rows[1].distance);
  } finally {
    await sqliteAdapter.$disconnect().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3. Mocked NBase collections discovery, BM25 text, hybrid search, and An5Agent routing
  const calls = [];
  const originalFetch = global.fetch;
  try {
    global.fetch = async (url, init = {}) => {
      const target = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: target, method, body });

      if (target.endsWith('/api/collections') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          async text() { return JSON.stringify({ collections: [{ name: 'docs' }, { name: 'kb_v2' }] }); },
        };
      }
      if (target.includes('/api/collections/kb_v2/search/hybrid') && method === 'POST') {
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          async text() {
            return JSON.stringify({
              results: [{ id: 'doc:42', distance: 0.04, text: 'Hybrid auth snippet', metadata: { title: 'OAuth Guide' } }],
            });
          },
        };
      }
      if (target.includes('/api/collections/docs/search/hybrid') && method === 'POST') {
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          async text() {
            return JSON.stringify({
              results: [{ id: 'doc:7', distance: 0.19, text: 'BM25 match', metadata: { title: 'BM25 Notes' } }],
            });
          },
        };
      }
      if (target.includes('bad-secret-host')) {
        throw new Error('Request failed for nbase://alice:topsecret@bad-secret-host:1307/docs');
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        async text() { return JSON.stringify({ status: 'ok', results: [] }); },
      };
    };

    const listed = await databaseTool.execute({ action: 'list_collections', connectionString: 'nbase://127.0.0.1:1307/docs' });
    assert.equal(listed.success, true, listed.error);
    assert.equal(listed.provider, 'nbase');
    assert.equal(listed.vectorOnly, true);
    assert.deepEqual(listed.collections, ['docs', 'kb_v2']);
    assert.equal(listed.collectionCount, 2);

    const bm25 = await databaseTool.execute({
      action: 'vector_search',
      tableName: 'docs',
      text: 'oauth refresh token',
      take: 3,
      includeText: true,
      connectionString: 'nbase://127.0.0.1:1307/docs',
    });
    assert.equal(bm25.success, true, bm25.error);
    assert.equal(bm25.provider, 'nbase');
    assert.equal(bm25.vectorOnly, true);
    assert.equal(bm25.rowCount, 1);
    assert.equal(bm25.rows[0].title, 'BM25 Notes');

    const hybrid = await databaseTool.execute({
      action: 'vector_search',
      tableName: 'docs',
      collection: 'kb_v2',
      vector: [0.9, 0.1],
      text: 'oauth guide',
      take: 4,
      alpha: 0.65,
      rrfK: 60,
      rerank: true,
      includeText: true,
      connectionString: 'nbase://127.0.0.1:1307/docs',
    });
    assert.equal(hybrid.success, true, hybrid.error);
    assert.equal(hybrid.rows[0].id, 'doc:42');
    const hybridCall = calls.find((c) => c.url.includes('/api/collections/kb_v2/search/hybrid'));
    assert.ok(hybridCall, 'hybrid query should call NBase scoped hybrid search endpoint');
    assert.equal(hybridCall.body.text, 'oauth guide');
    assert.equal(hybridCall.body.alpha, 0.65);
    assert.equal(hybridCall.body.rrf_k ?? hybridCall.body.rrfK, 60);

    const agent = createAgent();
    const listResp = await agent.process({
      userQuestion: 'List vector collections',
      toolContext: { connectionString: 'nbase://127.0.0.1:1307/docs' },
    });
    assert.match(listResp.answer, /kb_v2/);
    assert.equal(listResp.toolCalls[0].tool, 'database');
    assert.equal(listResp.toolCalls[0].input.action, 'list_collections');

    const errResp = await databaseTool.execute({
      action: 'list_collections',
      connectionString: 'nbase://alice:topsecret@bad-secret-host:1307/docs',
    });
    assert.equal(errResp.success, false);
    assert.equal(errResp.error.includes('topsecret'), false);
  } finally {
    global.fetch = originalFetch;
  }

  // 4. External vector store collection discovery (Qdrant & Milvus)
  const originalExternalFetch = global.fetch;
  try {
    global.fetch = async (url, init = {}) => {
      const target = String(url);
      const method = String(init.method || 'GET').toUpperCase();
      if (target.endsWith('/collections') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          async text() { return JSON.stringify({ result: { collections: [{ name: 'q_docs' }, { name: 'q_items' }] } }); },
        };
      }
      if (target.endsWith('/v2/vectordb/collections/list') && method === 'POST') {
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          async text() { return JSON.stringify({ code: 0, data: ['m_vectors', 'm_notes'] }); },
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        async text() { return JSON.stringify({ status: 'ok' }); },
      };
    };

    const qdrantListed = await databaseTool.execute({ action: 'list_collections', connectionString: 'qdrant://127.0.0.1:6333/q_docs' });
    assert.equal(qdrantListed.success, true, qdrantListed.error);
    assert.equal(qdrantListed.provider, 'qdrant');
    assert.deepEqual(qdrantListed.collections, ['q_docs', 'q_items']);

    const milvusListed = await databaseTool.execute({ action: 'list_collections', connectionString: 'milvus://127.0.0.1:19530/m_vectors' });
    assert.equal(milvusListed.success, true, milvusListed.error);
    assert.equal(milvusListed.provider, 'milvus');
    assert.deepEqual(milvusListed.collections, ['m_vectors', 'm_notes']);
  } finally {
    global.fetch = originalExternalFetch;
  }
});

test('database(execute) and database(describe) sanitize credentials in errors', async () => {
  const adaptersPath = require.resolve('@an5/adapters');
  const originalModule = require.cache[adaptersPath];
  const secretError = new Error('Connection failed for postgres://alice:supersecret@db.internal:5432/app?password=inlinepass&apiKey=secretkey');

  try {
    require.cache[adaptersPath] = {
      id: adaptersPath,
      filename: adaptersPath,
      loaded: true,
      exports: {
        createAn5Adapter: () => ({
          dialect: 'postgres',
          async $connect() { throw secretError; },
          async $disconnect() {},
          async exec() { throw secretError; },
        }),
      },
    };

    const execResult = await databaseTool.execute({
      action: 'execute',
      connectionString: 'postgres://alice:supersecret@db.internal:5432/app',
      sql: 'SELECT 1 AS ok',
    });
    assert.equal(execResult.success, false);
    assert.equal(execResult.error.includes('supersecret'), false);
    assert.equal(execResult.error.includes('inlinepass'), false);
    assert.equal(execResult.error.includes('secretkey'), false);
    assert.match(execResult.error, /••••••••/);

    const describeResult = await databaseTool.execute({
      action: 'describe',
      connectionString: 'postgres://alice:supersecret@db.internal:5432/app',
      tableName: 'nonexistent_sanitized_table',
    });
    assert.deepEqual(describeResult.columns, []);
    assert.equal(describeResult.error.includes('supersecret'), false);
    assert.equal(describeResult.error.includes('inlinepass'), false);
    assert.equal(describeResult.error.includes('secretkey'), false);
    assert.match(describeResult.error, /••••••••/);
  } finally {
    if (originalModule) require.cache[adaptersPath] = originalModule;
    else delete require.cache[adaptersPath];
  }
});

test('describeColumns, describeTableIndexes, and error redaction handle PG search_path, escaped quotes, @ passwords, and Bearer tokens', async () => {
  assert.deepEqual(parseTableReference('"my.schema"."my""table"'), { table: 'my"table', schema: 'my.schema' });
  assert.deepEqual(parseTableReference('[sales].[orders]]v2]'), { table: 'orders]v2', schema: 'sales' });

  const captured = [];
  const pgStub = {
    dialect: 'postgres',
    async exec(sql, params) {
      captured.push({ sql, params });
      return [{ name: 'id', type: 'integer', nullable: 'NO', primary_key: 1 }];
    },
  };
  await describeColumns(pgStub, 'widgets');
  assert.deepEqual(captured[0].params, { p_0: 'widgets' });
  assert.match(captured[0].sql, /c\.TABLE_SCHEMA = current_schema\(\)/);

  const adaptersPath = require.resolve('@an5/adapters');
  const originalModule = require.cache[adaptersPath];
  const indexQueries = [];
  require.cache[adaptersPath] = {
    id: adaptersPath,
    filename: adaptersPath,
    loaded: true,
    exports: {
      createAn5Adapter({ connectionString }) {
        return {
          dialect: 'postgres',
          async $connect() {},
          async $disconnect() {},
          async exec(sql, params) {
            if (String(connectionString).includes('fail-secret')) {
              throw new Error(
                'Auth failed postgres://admin:p@ss@s3cr3t@db.internal:5432/app;Password="q secret;1";clientSecret=cs123;Authorization: Bearer tok_xyz_999',
              );
            }
            indexQueries.push({ sql, params });
            if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
              return [{ name: 'id', type: 'integer', nullable: 'NO', primary_key: 1 }];
            }
            if (sql.includes('pg_index')) {
              return [{ index_name: 'ix_widgets_code', is_unique: false, is_primary_key: false, column_name: 'code' }];
            }
            return [];
          },
        };
      },
    },
  };

  try {
    const descOk = await databaseTool.execute({
      action: 'describe',
      connectionString: 'postgres://ok@localhost:5432/app',
      tableName: 'widgets',
    });
    assert.equal(descOk.source, 'database');
    assert.equal(descOk.indexes[0].name, 'ix_widgets_code');
    const idxCall = indexQueries.find((q) => q.sql.includes('pg_index'));
    assert.ok(idxCall);
    assert.match(idxCall.sql, /n\.nspname = current_schema\(\)/);
    assert.match(idxCall.sql, /ix\.indisvalid/);
    assert.match(idxCall.sql, /k\.ord <= ix\.indnkeyatts/);

    const errRes = await databaseTool.execute({
      action: 'execute',
      connectionString: 'postgres://admin:fail-secret@db.internal:5432/app',
      sql: 'SELECT 1',
    });
    assert.equal(errRes.success, false);
    assert.ok(!errRes.error.includes('p@ss'));
    assert.ok(!errRes.error.includes('s3cr3t'));
    assert.ok(!errRes.error.includes('q secret;1'));
    assert.ok(!errRes.error.includes('cs123'));
    assert.ok(!errRes.error.includes('tok_xyz_999'));
    assert.match(errRes.error, /postgres:\/\/admin:••••••••@db\.internal:5432\/app/);
    assert.match(errRes.error, /Password=••••••••/);
    assert.match(errRes.error, /clientSecret=••••••••/);
    assert.match(errRes.error, /Bearer ••••••••/);
  } finally {
    if (originalModule) require.cache[adaptersPath] = originalModule;
    else delete require.cache[adaptersPath];
  }
});

test('describeColumns and database(describe) resolve PostgreSQL UDT_NAME types and Google Sheets headers', async () => {
  const capturedPg = [];
  const pgStub = {
    dialect: 'postgres',
    async exec(sql, params) {
      capturedPg.push({ sql, params });
      return [
        { name: 'id', type: 'uuid', nullable: 'NO', primary_key: 1 },
        { name: 'embedding', type: 'vector', nullable: 'YES', primary_key: 0 },
        { name: 'tags', type: '_text', nullable: 'YES', primary_key: 0 },
      ];
    },
  };
  const pgCols = await describeColumns(pgStub, 'documents');
  assert.match(capturedPg[0].sql, /UDT_NAME/);
  assert.equal(pgCols.find((c) => c.name === 'embedding').type, 'vector');
  assert.equal(pgCols.find((c) => c.name === 'tags').type, '_text');

  const ranges = [];
  const sheetsStub = {
    config: { spreadsheetId: 'sp_meta_test' },
    async listSheets() {
      return ["Customer Orders'26", 'Empty Sheet'];
    },
    async readRange(range) {
      ranges.push(range);
      if (range.startsWith("'Empty Sheet'")) return [];
      return [['id', 'email', '  embedding  ', '']];
    },
  };
  const sheetCols = await describeColumns(sheetsStub, "Customer Orders'26");
  assert.equal(ranges[0], "'Customer Orders''26'!A1:ZZ1");
  assert.deepEqual(sheetCols, [
    { name: 'id', type: 'string', isNullable: false, isPrimaryKey: true },
    { name: 'email', type: 'string', isNullable: true, isPrimaryKey: false },
    { name: 'embedding', type: 'string', isNullable: true, isPrimaryKey: false },
  ]);
  const emptyCols = await describeColumns(sheetsStub, 'Empty Sheet');
  assert.deepEqual(emptyCols, []);

  const adaptersPath = require.resolve('@an5/adapters');
  const originalModule = require.cache[adaptersPath];
  let adapterInstances = 0;
  let sheetsHealthShouldFail = false;
  let searchedTable = '';
  require.cache[adaptersPath] = {
    id: adaptersPath,
    filename: adaptersPath,
    loaded: true,
    exports: {
      createAn5Adapter() {
        adapterInstances += 1;
        return {
          dialect: 'googlesheets',
          config: { spreadsheetId: 'sp_live_desc' },
          async $connect() {},
          async $disconnect() {},
          async listSheets() {
            if (sheetsHealthShouldFail) {
              throw new Error('Request failed with Bearer secret_oauth_tok');
            }
            return ['Leads', "Customer Orders'26"];
          },
          async readRange(range) {
            ranges.push(range);
            return [['id', 'full_name', 'score']];
          },
          table(name) {
            searchedTable = name;
            return {
              async vectorSearch() {
                return [{ id: 's1', distance: 0.1 }];
              },
            };
          },
        };
      },
    },
  };

  try {
    const described = await databaseTool.execute({
      action: 'describe',
      connectionString: 'googlesheets://sp_live_desc;apiKey=test_key',
      tableName: 'Leads',
    });
    assert.equal(described.error, undefined);
    assert.equal(described.source, 'database');
    assert.equal(described.schema, 'googlesheets');
    assert.equal(described.tableName, 'Leads');
    assert.equal(adapterInstances, 1);
    assert.deepEqual(described.columns, [
      { name: 'id', type: 'string', isNullable: false, isPrimaryKey: true },
      { name: 'full_name', type: 'string', isNullable: true, isPrimaryKey: false },
      { name: 'score', type: 'string', isNullable: true, isPrimaryKey: false },
    ]);
    assert.equal(ranges.includes('Leads!A1:ZZ1'), true);

    const healthySheets = await databaseTool.execute({
      action: 'health',
      connectionString: 'googlesheets://sp_live_desc;apiKey=test_key',
    });
    assert.equal(healthySheets.connected, true, healthySheets.error);
    assert.equal(healthySheets.serverVersion, 'googlesheets');

    sheetsHealthShouldFail = true;
    const failedSheets = await databaseTool.execute({
      action: 'health',
      connectionString: 'googlesheets://sp_live_desc;apiKey=test_key',
    });
    assert.equal(failedSheets.connected, false);
    assert.equal(failedSheets.error.includes('secret_oauth_tok'), false);
    assert.match(failedSheets.error, /Bearer ••••••••/);

    const vecSheets = await databaseTool.execute({
      action: 'vector_search',
      connectionString: 'googlesheets://sp_live_desc;apiKey=test_key',
      tableName: "Customer Orders'26",
      vector: [0.5, 0.5],
      take: 3,
    });
    assert.equal(vecSheets.success, true, vecSheets.error);
    assert.equal(vecSheets.provider, 'googlesheets');
    assert.equal(searchedTable, "Customer Orders'26");
  } finally {
    if (originalModule) require.cache[adaptersPath] = originalModule;
    else delete require.cache[adaptersPath];
  }
});

test('database(describe) uses a single connection and returns PostgreSQL public schema by default', async () => {
  const adaptersPath = require.resolve('@an5/adapters');
  const originalModule = require.cache[adaptersPath];
  let connectCount = 0;
  let disconnectCount = 0;
  require.cache[adaptersPath] = {
    id: adaptersPath,
    filename: adaptersPath,
    loaded: true,
    exports: {
      createAn5Adapter() {
        return {
          dialect: 'postgres',
          async $connect() { connectCount += 1; },
          async $disconnect() { disconnectCount += 1; },
          async exec(sql) {
            if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
              return [{ name: 'id', type: 'uuid', nullable: 'NO', primary_key: 1 }];
            }
            if (sql.includes('pg_index')) {
              return [{ index_name: 'ix_docs_id', is_unique: true, is_primary_key: true, column_name: 'id' }];
            }
            return [];
          },
        };
      },
    },
  };

  try {
    const described = await databaseTool.execute({
      action: 'describe',
      connectionString: 'postgres://u:p@localhost:5432/app',
      tableName: 'docs',
    });
    assert.equal(described.source, 'database');
    assert.equal(described.schema, 'public');
    assert.equal(described.indexes[0].name, 'ix_docs_id');
    assert.equal(connectCount, 1);
    assert.equal(disconnectCount, 1);
  } finally {
    if (originalModule) require.cache[adaptersPath] = originalModule;
    else delete require.cache[adaptersPath];
  }
});

test('database(describe) infers dialect default schema from connectionString on .an5 schemas and redacts ?key= secrets', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'an5-agent-schema-dialect-'));
  const adaptersPath = require.resolve('@an5/adapters');
  const originalModule = require.cache[adaptersPath];
  try {
    fs.writeFileSync(
      path.join(dir, 'app.an5'),
      'model Account {\n  id TEXT @id\n  email TEXT\n  @@map("accounts")\n}\n',
    );

    const pgDescribed = await databaseTool.execute(
      { action: 'describe', tableName: 'accounts' },
      { schemaPath: dir, connectionString: 'postgres://u:p@localhost:5432/app' },
    );
    assert.equal(pgDescribed.source, 'schema');
    assert.equal(pgDescribed.schema, 'public');

    const sqliteDescribed = await databaseTool.execute(
      { action: 'describe', tableName: 'main.accounts' },
      { schemaPath: dir, connectionString: 'sqlite:./dev.db' },
    );
    assert.equal(sqliteDescribed.source, 'schema');
    assert.equal(sqliteDescribed.schema, 'main');
    assert.equal(sqliteDescribed.tableName, 'accounts');

    require.cache[adaptersPath] = {
      id: adaptersPath,
      filename: adaptersPath,
      loaded: true,
      exports: {
        createAn5Adapter() {
          return {
            config: { spreadsheetId: 'sp_err' },
            async $connect() {},
            async $disconnect() {},
            async readRange() { return []; },
            async listSheets() {
              throw new Error('Request failed for https://sheets.googleapis.com/v4/spreadsheets?key=AIzaSecretKey123 primaryKey=id');
            },
          };
        },
      },
    };
    const sheetsDescribed = await databaseTool.execute({
      action: 'describe',
      tableName: 'Sheet1',
      connectionString: 'googlesheets://sp_err',
    });
    assert.equal(sheetsDescribed.source, 'database');
    assert.equal(sheetsDescribed.schema, 'googlesheets');

    const health = await databaseTool.execute({
      action: 'health',
      connectionString: 'googlesheets://sp_err;apiKey=secret',
    });
    assert.equal(health.connected, false);
    assert.doesNotMatch(health.error, /AIzaSecretKey123/);
    assert.match(health.error, /primaryKey=id/);
  } finally {
    if (originalModule) require.cache[adaptersPath] = originalModule;
    else delete require.cache[adaptersPath];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
