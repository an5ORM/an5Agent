const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { An5Agent, queryTool, databaseTool } = require('../dist');

async function withTempSchema(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'an5-agent-query-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content, 'utf8');
    }
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('query(generate) emits dialect-appropriate SQL for mssql, postgres, mysql, and sqlite', async () => {
  const schemaDir = path.join(__dirname, 'fixtures', 'schema');

  const mssql = await queryTool.execute(
    { action: 'generate', description: 'get latest 5 orders', dialect: 'tsql' },
    { schemaPath: schemaDir },
  );
  assert.equal(mssql.dialect, 'mssql');
  assert.match(mssql.sql, /SELECT TOP 5 /);
  assert.match(mssql.sql, /\[dbo\]\.\[orders\] WITH \(NOLOCK\)/);
  assert.match(mssql.sql, /ORDER BY \[createdAt\] DESC;/);

  const pg = await queryTool.execute(
    { action: 'generate', description: 'get latest 5 orders', dialect: 'postgresql' },
    { schemaPath: schemaDir },
  );
  assert.equal(pg.dialect, 'postgres');
  assert.doesNotMatch(pg.sql, /NOLOCK|SELECT TOP/i);
  assert.match(pg.sql, /FROM "orders"/);
  assert.match(pg.sql, /ORDER BY "createdAt" DESC\nLIMIT 5;/);

  const mysql = await queryTool.execute(
    { action: 'generate', description: 'list all users', dialect: 'mysql' },
    { schemaPath: schemaDir },
  );
  assert.equal(mysql.dialect, 'mysql');
  assert.match(mysql.sql, /SELECT `id`, `email`, `name`, `createdAt`\nFROM `users`/);
  assert.doesNotMatch(mysql.sql, /NOLOCK|dbo/i);

  const mariadb = await queryTool.execute(
    { action: 'generate', description: 'list all users', dialect: 'mariadb' },
    { schemaPath: schemaDir },
  );
  assert.equal(mariadb.dialect, 'mysql');
  assert.match(mariadb.sql, /FROM `users`/);

  const mysql2Ado = await queryTool.execute(
    { action: 'generate', description: 'list all users' },
    { schemaPath: schemaDir, connectionString: 'Server=db.internal;Port=3306;Database=app;Uid=root;Pwd=pw' },
  );
  assert.equal(mysql2Ado.dialect, 'mysql');
  assert.match(mysql2Ado.sql, /FROM `users`/);

  const pgAdo = await queryTool.execute(
    { action: 'generate', description: 'list all users' },
    { schemaPath: schemaDir, connectionString: 'Host=pg.internal;Port=5432;DbName=app;Username=postgres' },
  );
  assert.equal(pgAdo.dialect, 'postgres');
  assert.match(pgAdo.sql, /FROM "users"/);

  const mysqlUri = await queryTool.execute(
    { action: 'generate', description: 'list all users' },
    { schemaPath: schemaDir, connectionString: 'mysql2://root:pw@localhost:3306/app' },
  );
  assert.equal(mysqlUri.dialect, 'mysql');

  const sqlite = await queryTool.execute(
    { action: 'generate', description: 'count orders', dialect: 'sqlite' },
    { schemaPath: schemaDir },
  );
  assert.equal(sqlite.dialect, 'sqlite');

  const sqliteAdo = await queryTool.execute(
    { action: 'generate', description: 'list all users' },
    { schemaPath: schemaDir, connectionString: 'Data Source=./app.db;Mode=ReadWrite' },
  );
  assert.equal(sqliteAdo.dialect, 'sqlite');

  const sqliteMemoryAdo = await queryTool.execute(
    { action: 'generate', description: 'list all users' },
    { schemaPath: schemaDir, connectionString: 'Data Source=:memory:' },
  );
  assert.equal(sqliteMemoryAdo.dialect, 'sqlite');

  const mssqlDataSource = await queryTool.execute(
    { action: 'generate', description: 'list all users' },
    { schemaPath: schemaDir, connectionString: 'Data Source=sqlhost,1433;Initial Catalog=app;User ID=sa' },
  );
  assert.equal(mssqlDataSource.dialect, 'mssql');

  const mysqlFlagAdo = await queryTool.execute(
    { action: 'generate', description: 'list all users' },
    { schemaPath: schemaDir, connectionString: 'Server=localhost;AllowPublicKeyRetrieval=True;Database=app' },
  );
  assert.equal(mysqlFlagAdo.dialect, 'mysql');

  const pgSslModeAdo = await queryTool.execute(
    { action: 'generate', description: 'list all users' },
    { schemaPath: schemaDir, connectionString: 'Host=pg.internal;Database=app;SSL Mode=Require' },
  );
  assert.equal(pgSslModeAdo.dialect, 'postgres');
  assert.match(sqlite.sql, /SELECT COUNT\(\*\) AS "orderCount"\nFROM "orders";/);
});

test('query(generate) infers dialect from connectionString and grounds joins in .an5 schema relations', async () => {
  await withTempSchema(
    {
      'blog.an5': `model Author {
  id        String    @id @default(uuid())
  handle    String    @unique
  articles  Article[]
  @@map("authors")
}

model Article {
  id          String   @id @default(uuid())
  authorId    String
  title       String
  publishedAt DateTime @default(now())
  author      Author   @relation(fields: [authorId], references: [id])
  @@map("articles")
}
`,
    },
    async (schemaDir) => {
      const result = await queryTool.execute(
        { action: 'generate', description: 'join authors with articles top 3' },
        { schemaPath: schemaDir, connectionString: 'postgres://user:pass@localhost:5432/blog' },
      );
      assert.equal(result.dialect, 'postgres');
      assert.deepEqual(result.tables, ['authors', 'articles']);
      assert.match(result.sql, /FROM "authors" a\nLEFT JOIN "articles" b ON a\."id" = b\."authorId"/);
      assert.match(result.sql, /LIMIT 3;/);
      assert.match(result.sql, /"handle"/);
      assert.match(result.sql, /"title"/);
    },
  );
});

test('query(explain) gives dialect-accurate notes without suggesting NOLOCK outside MSSQL', async () => {
  const pgExplain = await queryTool.execute({
    action: 'explain',
    dialect: 'postgres',
    sql: 'SELECT u."id", COUNT(o."id") FROM "users" u LEFT JOIN "orders" o ON u."id" = o."userId" GROUP BY u."id" LIMIT 10',
  });
  assert.equal(pgExplain.dialect, 'postgres');
  assert.equal(pgExplain.estimatedComplexity, 'complex');
  assert.ok(!(pgExplain.notes ?? []).some((n) => n.includes('NOLOCK')));

  const mismatchExplain = await queryTool.execute({
    action: 'explain',
    dialect: 'sqlite',
    sql: 'SELECT TOP 5 * FROM [users] WITH (NOLOCK)',
  });
  assert.ok(mismatchExplain.notes.some((n) => n.includes('NOLOCK') && n.includes('SQLite')));
  assert.ok(mismatchExplain.notes.some((n) => n.includes('SELECT TOP')));

  const mssqlExplain = await queryTool.execute({
    action: 'explain',
    dialect: 'mssql',
    sql: 'SELECT [id] FROM [dbo].[users]',
  });
  assert.ok(mssqlExplain.notes.some((n) => n.includes('WITH (NOLOCK)')));
});

test('query(validate) catches SQL injection, stacked statements, unbalanced syntax, and dialect mismatches', async () => {
  const inj = await queryTool.execute({
    action: 'validate',
    sql: "SELECT * FROM users WHERE name = '' OR '1'='1'",
  });
  assert.equal(inj.isValid, false);
  assert.ok(inj.errors.some((e) => /injection/i.test(e)));

  const stacked = await queryTool.execute({
    action: 'validate',
    sql: 'SELECT 1; DROP TABLE users',
  });
  assert.equal(stacked.isValid, false);
  assert.ok(stacked.errors.some((e) => /Multiple SQL statements/i.test(e)));

  const quotedSemicolon = await queryTool.execute({
    action: 'validate',
    dialect: 'sqlite',
    sql: "SELECT ';' AS sep FROM \"users\"",
  });
  assert.equal(quotedSemicolon.isValid, true);

  const unbalancedQuote = await queryTool.execute({
    action: 'validate',
    sql: "SELECT * FROM users WHERE name = 'alice",
  });
  assert.equal(unbalancedQuote.isValid, false);
  assert.ok(unbalancedQuote.errors.some((e) => /Unbalanced SQL quote/i.test(e)));

  const unbalancedParens = await queryTool.execute({
    action: 'validate',
    sql: 'SELECT COUNT(id FROM users',
  });
  assert.equal(unbalancedParens.isValid, false);
  assert.ok(unbalancedParens.errors.some((e) => /parentheses/i.test(e)));

  const pragmaSqlite = await queryTool.execute({
    action: 'validate',
    dialect: 'sqlite',
    sql: "PRAGMA table_info('users')",
  });
  assert.equal(pragmaSqlite.isValid, true);
  assert.equal(pragmaSqlite.warnings.length, 0);

  const pgWithTop = await queryTool.execute({
    action: 'validate',
    dialect: 'postgres',
    sql: 'SELECT TOP 10 id FROM users WITH (NOLOCK)',
  });
  assert.equal(pgWithTop.isValid, true);
  assert.ok(pgWithTop.warnings.some((w) => w.includes('WITH (NOLOCK)')));
  assert.ok(pgWithTop.warnings.some((w) => w.includes('SELECT TOP')));

  const dollarQuoted = await queryTool.execute({
    action: 'validate',
    dialect: 'postgres',
    sql: "SELECT $tag$it's; fine $$ nested$tag$ AS note FROM \"users\"",
  });
  assert.equal(dollarQuoted.isValid, true);
  assert.deepEqual(dollarQuoted.errors, []);

  const dollarUnclosed = await queryTool.execute({
    action: 'validate',
    dialect: 'postgres',
    sql: 'SELECT $$unterminated FROM "users"',
  });
  assert.equal(dollarUnclosed.isValid, false);
  assert.ok(dollarUnclosed.errors.some((e) => /Unbalanced SQL quote/i.test(e)));

  const dollarExplain = await queryTool.execute({
    action: 'explain',
    dialect: 'postgres',
    sql: 'SELECT $$JOIN fake_table$$ AS txt FROM "users"',
  });
  assert.deepEqual(dollarExplain.tables, ['users']);
  assert.equal(dollarExplain.estimatedComplexity, 'simple');
});

test('An5Agent.process routes all 8 languages and forwards SQL dialect context', async () => {
  const agent = new An5Agent();
  const schemaPath = path.join(__dirname, 'fixtures', 'schema');

  for (const [phrase, expected] of [
    ['generate typescript client', 'typescript'],
    ['generate python client', 'python'],
    ['generate c# client', 'dotnet'],
    ['generate golang client', 'golang'],
    ['generate rust client', 'rust'],
    ['generate java client', 'java'],
    ['generate kotlin client', 'kotlin'],
    ['generate swift client', 'swift'],
  ]) {
    const res = await agent.process({
      userQuestion: phrase,
      toolContext: { schemaPath },
    });
    const call = res.toolCalls.find((c) => c.tool === 'generateClientCode');
    assert.ok(call, `Expected generateClientCode for "${phrase}"`);
    assert.equal(call.input.language, expected);
    assert.equal(call.output.success, true, call.output.message);
  }

  const pgRes = await agent.process({
    userQuestion: 'Generate a PostgreSQL query to list all users',
    toolContext: { schemaPath },
  });
  const queryCall = pgRes.toolCalls.find((c) => c.tool === 'query');
  assert.ok(queryCall);
  assert.equal(queryCall.output.dialect, 'postgres');
  assert.match(queryCall.output.sql, /FROM "users"/);

  const mariadbRes = await agent.process({
    userQuestion: 'Generate a MariaDB query to list all users',
    toolContext: { schemaPath },
  });
  const mariadbCall = mariadbRes.toolCalls.find((c) => c.tool === 'query');
  assert.ok(mariadbCall);
  assert.equal(mariadbCall.output.dialect, 'mysql');
  assert.match(mariadbCall.output.sql, /FROM `users`/);
});

test('database(describe) falls back to .an5 schema and returns SQLite indexes when connected', async () => {
  const schemaDir = path.join(__dirname, 'fixtures', 'schema');
  const fromSchema = await databaseTool.execute(
    { action: 'describe', tableName: 'orders' },
    { schemaPath: schemaDir },
  );
  assert.equal(fromSchema.source, 'schema');
  assert.equal(fromSchema.tableName, 'orders');
  assert.ok(fromSchema.columns.some((c) => c.name === 'total'));
  assert.ok(fromSchema.indexes.some((idx) => idx.isPrimary && idx.columns.includes('id')));

  const { createAn5Adapter } = require('@an5/adapters');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'an5-agent-idx-'));
  const connectionString = path.join(dir, 'test.sqlite');
  const adapter = createAn5Adapter({ connectionString });
  try {
    await adapter.exec('CREATE TABLE items (id TEXT PRIMARY KEY, sku TEXT NOT NULL UNIQUE, category TEXT)');
    await adapter.exec('CREATE INDEX idx_items_category ON items (category)');
    await adapter.$disconnect();

    const live = await databaseTool.execute({
      action: 'describe',
      tableName: 'items',
      connectionString,
    });
    assert.equal(live.source, 'database');
    assert.ok(Array.isArray(live.indexes));
    assert.ok(live.indexes.some((idx) => idx.name === 'idx_items_category' && idx.columns.includes('category')));
    assert.ok(live.indexes.some((idx) => idx.isUnique && idx.columns.includes('sku')));
  } finally {
    await adapter.$disconnect().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
