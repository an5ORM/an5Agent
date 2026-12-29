# Changelog

## [Unreleased]

### Added
- **Vector similarity, NBase BM25/hybrid search, and collection discovery in `database` tool (`src/tools/database-tools.ts`, `src/index.ts`, `README.md`)** — added `vector_search` (supporting dense `vector` queries, NBase BM25 `text` queries, hybrid RRF fusion with `alpha`, `rrfK`, `rerank`, `includeText`, `collection`, `namespace`, `vectorField`, `distanceMetric`, and bounded `take` 1–50) and `list_collections` actions (querying live collections via `$listVectorCollections()` / `store.listCollections()` across NBase, Qdrant, Chroma, Pinecone, Weaviate, and Milvus with configured fallbacks) to `databaseTool` with credential redaction, safe identifier validation, and `An5Agent.process()`/`buildAnswer()` collection routing; verified across input validation, local SQLite vectors, and mocked NBase/Qdrant/Milvus endpoints in `test/database-runtime.test.js`.

### Fixed
- **Dialect-aware `.an5` schema default resolution in `database(describe)` and query `key=` redaction (`src/tools/database-tools.ts`, `test/database-runtime.test.js`)**: Extracted `defaultSchemaForDialect()` shared with `defaultSchemaForAdapter()` so `database(describe)` resolves `public` (PostgreSQL), `main` (SQLite), `googlesheets` (Google Sheets), `mysql` (MySQL), or `dbo` (SQL Server) from `connectionString` across `.an5` schema, generated metadata, and fallback error paths instead of returning `'dbo'`; matched implicit dialect schemas (`main.<table>`) against unqualified models; and extended `sanitizeConnectionError()` to redact `?key=`/`&key=` query secrets (preserving `primaryKey=`). Verified in `test/database-runtime.test.js`.
- **Single-connection `database(describe)`, dialect default schema resolution, live Google Sheets `listSheets()` health probe, and spaced Google Sheets tab `vector_search` (`src/tools/database-tools.ts`, `src/tools/describe-table.ts`, `test/database-runtime.test.js`)**: Added `describeTable()` on `createAdapter` so column and index introspection share one connected `An5Adapter` instance and resolve accurate dialect default schemas (`public` for PostgreSQL, `main` for SQLite, `googlesheets` for Google Sheets, `mysql` fallback for MySQL) instead of returning `'dbo'`; verified Google Sheets connectivity via `adapter.listSheets()` inside `database(health)`; and exported `isGoogleSheetsAdapter()` and `safeSheetTabName()` so `database(vector_search)` supports spaced/quoted Google Sheets tab names while keeping strict identifier validation on SQL and vector stores.
- **PostgreSQL `UDT_NAME` column resolution and Google Sheets `describe` introspection (`src/tools/describe-table.ts`, `test/database-runtime.test.js`)**: Updated `describeColumns()` to resolve PostgreSQL `USER-DEFINED` (e.g. `pgvector` `vector`) and `ARRAY` (e.g. `_text`) types via `c.UDT_NAME`, and to inspect Google Sheets tab headers via escaped `readRange('<tab>!A1:ZZ1')` queries (marking `id` as primary key / non-nullable) instead of throwing unsupported-dialect errors.
- **Credential redaction hardening & PostgreSQL `current_schema()` / key-index introspection (`src/tools/database-tools.ts`, `src/tools/describe-table.ts`)**: Hardened `sanitizeConnectionError()` to redact URL passwords containing `@`, quoted key-value secrets (`Password="..."`), `clientSecret`/`authToken`/`secret`, and HTTP `Bearer` tokens; updated `parseTableReference()` to unescape doubled delimiter quotes (`""`, `]]`, `` `` ``); and updated PostgreSQL `describeColumns()` and `describeTableIndexes()` to query `current_schema()` when no explicit schema is passed while filtering valid key columns (`ix.indisvalid`, `k.ord <= ix.indnkeyatts`). Verified in `test/database-runtime.test.js`.
- **PostgreSQL dollar-quoted string scanning in `query-tools.ts` (`src/tools/query-tools.ts`, `test/query-tools.test.js`)**: Added `$$...$$` / `$tag$...$tag$` handling to `scanSql()` (matching `select-query.ts`) so apostrophes/semicolons/keywords inside dollar-quoted literals are handled accurately and unterminated literals flag `hasUnbalancedQuotes`. Verified in `test/query-tools.test.js`.
- **Credential redaction in `database(execute)` and `database(describe)` errors (`src/tools/database-tools.ts`, `test/database-runtime.test.js`)**: Replaced raw `err.message` handling in `execute` and `describe` catch blocks with `sanitizeConnectionError(err)` so embedded URI passwords, `password=`, and `apiKey=` secrets are masked and non-Error throws never raise `TypeError`. Verified in `test/database-runtime.test.js`.
- **Vector-store & Google Sheets `database(action: 'health')`, custom `@id` metadata parsing, and `isId` preservation (`src/tools/database-tools.ts`, `src/tools/metadata.ts`)** — updated `createAdapter().version()` to check `adapter.$vectorHealth()` for vector-only connections (`nbase://`, `qdrant://`, `chroma://`, `pinecone://`, `weaviate://`, `milvus://`, surfacing `{ connected: false, error }` when unhealthy instead of throwing `Health query is unsupported`) and handle `An5SheetsAdapter` proxies cleanly for `googlesheets://`; updated `tryLoadFromFile()` with brace-balanced `modelFields` object scanning that preserves `isId` (instead of breaking on nested field braces) and `describe()` metadata resolution to honor explicit `fieldDef.isId` flags; verified in `test/database-runtime.test.js`.
- **Read-only CTE (`WITH ... SELECT`) and mutation-keyword hardening in `database` tool (`src/tools/select-query.ts`, `src/tools/database-tools.ts`)** — updated `assertSelectQuery()` to allow single-statement read-only `WITH ... SELECT` CTEs while expanding the blocked keyword list with `TRUNCATE`, `REPLACE`, `GRANT`, `REVOKE`, `PRAGMA`, `ATTACH`, `DETACH`, `VACUUM`, `REINDEX`, `COPY`, and `RETURNING` so data-modifying CTEs and destructive statements remain blocked; verified in `test/database-runtime.test.js`.
- **SQLite `Data Source=` / `file:`, ADO dialect detection, and identifier quoting parity (`src/tools/query-tools.ts`)** — aligned `detectDialectFromConnectionString()` so `Data Source=./app.db;Mode=ReadWrite` and `Data Source=:memory:` resolve to `sqlite` while `Data Source=<host>` remains `mssql`, recognized MySQL `AllowPublicKeyRetrieval`/`AllowUserVariables` and PostgreSQL `Port=5432`/`Host=` + hints (`SSL Mode=`, `Database=`, `Username=`), and escaped closing identifier delimiters cleanly in `quoteIdent()`; verified in `test/query-tools.test.js`.
- **Brace-resilient schema modifier & fallback block scanning (`src/tools/schema-tools.ts`)** — extracted `scanSchemaBlocks()`, `splitFieldLine()`, and `stripDescriptions()` to replace `[^}]*` block regexes across both `extractModelModifiersFromContent()` and `parseAn5Content()` so `@default("{}")`, `@description("... {}")`, and triple-quoted `@@sql("""...""")` views containing `}` no longer truncate models before `@unique` / `@@index` directives; preserved `@@schema("")`, spaced parameterized types (`DECIMAL(10, 2)?`) and multi-word types (`DOUBLE PRECISION`), `@unique(map: "...")`, and accurate description isolation; verified in `test/schema-analyze.test.js`.
- **README tool table parity (`README.md`)** — added `generateCode` to the Available Tools table and architecture tree so all 8 consolidated default tools match the codebase.
- **Schema-qualified and quoted table introspection (`src/tools/describe-table.ts`, `src/tools/database-tools.ts`)** — added `parseTableReference()` to split `schema.table`, `[schema].[table]`, `"schema"."table"`, and `` `schema`.`table` `` inputs cleanly across `describeColumns()`, `describeTableIndexes()`, and `databaseTool` (`action: 'describe'`) so non-default schemas (e.g. `@@schema("sales")`) match both `.an5` schema/metadata definitions and live `INFORMATION_SCHEMA`/`sys.indexes`/`pg_class` lookups accurately; verified in `test/database-runtime.test.js`.
- **Connection-string & SQL dialect detection parity (`src/tools/query-tools.ts`, `src/index.ts`)** — added `mysql2://` and `mariadb://` scheme support plus `mysql2`/`mariadb` dialect aliases across `detectDialectFromConnectionString()`, `resolveSqlDialect()`, `queryTool`, and `detectQuestionSqlDialect()`, and classified ADO MySQL (`Server=...;Port=3306;...`) and ADO PostgreSQL (`Host=...;Port=5432|DbName=...`) strings before falling back to MSSQL `Server=` detection so queries avoid emitting T-SQL brackets/`WITH (NOLOCK)` for MySQL or PostgreSQL databases; verified in `test/query-tools.test.js`.

## [0.3.3] - 2026-12-14

### Added
- Added `test/schema-analyze.test.js` (wired into `npm test`) verifying `analyzeSchema` index/unique/view/`@relation` handling, explicit empty schema reporting, and relation `@description` preservation.

### Fixed
- **Shared `@an5/orm` `SchemaParser` parity in `analyzeSchema` and `schemaTool`** — `analyzeSchema` (`src/tools/codegen-tools.ts`) now parses explicit `schemaPath` directories through `parseModels()` / `@an5/orm/generator`'s `SchemaParser` instead of letting unrelated generated workspace metadata shadow `schemaPath`, skips `view` blocks from table-level `@id`/audit/index checks, collects all `@@index`, `@@unique`, `@unique`, and `@index` modifiers in `src/tools/schema-tools.ts` (`extractModelModifiersFromContent`) so composite and multiple indexes do not produce false FK warnings, detects foreign keys declared via `@relation(fields: [...])` even without an `*Id` suffix, and fixes nested `relationMap` reading when falling back to workspace metadata.
- **`schema` relation descriptions and default schema fallback (`src/tools/schema-tools.ts`, `src/index.ts`)** — `schema({ action: 'relations' })` and `An5Agent` relation output now preserve `@description` metadata, and `An5Agent.process()` resolves `defaultSchemaPath()` automatically when routing `generateClientCode` without an explicit `toolContext.schemaPath`.

## [0.3.2] - 2026-12-08

### Added
- Multi-dialect SQL support (`mssql`/`tsql`, `postgres`/`postgresql`, `mysql`, `sqlite`) in `query` (`generate`, `explain`, `validate`), with automatic dialect inference from `ToolContext.connectionString` or SQL syntax.
- Schema-grounded SQL generation in `query` (`generate`), resolving physical `@@map` table names, fields, and `@relation` foreign-key joins from the project `.an5` schema.
- `.an5` schema fallback and live index introspection (`indexes`) for SQLite, MSSQL, PostgreSQL, and MySQL in `database` (`describe`).
- Comprehensive test coverage in `test/query-tools.test.js`, wired into `npm test` alongside `test/unit.test.js`.

### Fixed
- `An5Agent.process()` now routes `java`, `kotlin`, and `swift` client generation requests to `generateClientCode` (all 8 supported languages) and forwards SQL dialect hints to `query`.
- `query` (`validate` and `explain`) now scans SQL comments and quoted string literals properly, detects SQL injection tautologies, stacked multi-statement queries, and unbalanced delimiters, and avoids recommending `WITH (NOLOCK)` on PostgreSQL, MySQL, and SQLite.

## [0.3.1] - 2026-11-28

### Added
- `generateClientCode` now emits Java, Kotlin and Swift in addition to TypeScript, Python, .NET, Go and Rust, using the project's schema and generated API context.

## [0.3.0] - 2026-10-04

### Added
- Add generateCode with project language detection and actual schema/generated API context. An application model callback can return code; without it, the tool returns context_ready rather than claiming generated code.
- Route multilingual code requests to this read-only tool. Code generation context requires @an5/orm 1.2.0 or newer.

## [0.2.2] - 2026-10-03

- Harden SELECT validation and support database introspection across providers.

### Fixed
- **`an5_query_database` accepted statements it meant to reject** — the
  `/^\s*SELECT\b/i` guard let `SELECT * INTO copy FROM users` through, and was defeated
  by a leading comment. A real lexer now skips `--` and `/* */` comments, honours `'`,
  `"`, backtick, `[...]` and `$tag$` quoting so `';DELETE'` inside a string is not read
  as a second statement, allows only one statement, and rejects `INTO`, `INSERT`,
  `UPDATE`, `DELETE`, `MERGE`, `CREATE`, `ALTER`, `DROP`, `EXEC`, `EXECUTE`, `CALL`,
  `OUTFILE`, `DUMPFILE` and `LOCK`. Nested, unterminated and executable (`/*! */`)
  comments are refused.
- **`an5_describe_table` was SQL Server only and read a column that does not exist** —
  it queried `INFORMATION_SCHEMA.COLUMNS` and expected an `isPrimaryKey` column. It is
  dialect-aware now (SQLite `pragma_table_info`, others `INFORMATION_SCHEMA` plus a
  correlated constraint lookup), defaults to `public`/`dbo`/the current database per
  dialect, and throws explicitly where introspection is unsupported.
- **`describe` without a connection string invented four columns and two indexes** — it
  returns an empty column list and an error naming the cause.
- **A failed query leaked the connection pool** — each operation opens and closes its own
  connection in a `finally`.
- **`health` was MSSQL only** — it reports version and current database on PostgreSQL,
  MySQL and SQLite, and throws a clear error elsewhere.
- **The mock execution path reported a fabricated result** — it returned a hard-coded
  `rowCount: 3` and `executionTimeMs: 12`; it now reports its adapter and the real row
  count.
- **The MSSQL fallback required a sibling repository path** — it now uses the published
  `@an5/adapters` package, and the reported adapter is always `an5Adapters`.

### Changed
- The `schema` argument lost its `.default('dbo')`. Pass the schema explicitly, or rely on
  the per-dialect default that `describe` applies. Connection-string field descriptions
  now say "Database connection string" rather than naming one provider.

### Added
- `test/database-runtime.test.js` covers the SELECT guard, the mock path's honesty, the
  describe-without-connection error, and a real SQLite round trip including `health` and
  `isPrimaryKey`.
- `test/rag-runtime.test.js` exercises the offline embedder through the installed Genkit.

## [0.2.1] - 2026-10-02

### Fixed
- **A schema for another database was reported as broken** — `@an5/orm` validates field
  types per provider and defaults to SQL Server when none is passed, so every tool here
  that parsed a `.an5` file rejected a PostgreSQL or SQLite schema and fell back to the
  local parser, silently. The provider is now read from the project config, and both
  calls are guarded because the installed ORM may predate the export.
- **A generated column type named a SQL Server type for any database** — reading a
  client generated before the metadata carried `sql` still names types from the
  TypeScript type alone, and the list was SQL Server's: `NVARCHAR(255)`, `BIT`,
  `DATETIME2`. The mapping comes from `@an5/orm`'s `defaultSqlTypeForTs` now, per
  provider.

## [0.2.0] - 2026-10-01

### Added
- **Go and Rust in `generateClientCode`** — the tool can emit every language the
  ORM supports, not just TypeScript, Python, .NET and Go.
- **The real `@an5/orm` generator** — codegen runs the actual generator, so
  agent output matches `npm run generate` instead of an approximation.
- **`autoSyncSchemaIndex`** — a RAG helper to keep the schema index current.
- **Deeper `analyzeSchema`** with `autoFixSql` hints.

### Fixed
- **Schema descriptions and metadata are no longer dropped** — fields lost their
  `@description` text and several metadata properties never reached callers.
- **`parseModelsForAnalysis`** return type now includes `isUnique` and the
  index properties, so schema analysis saw them.
- **Schemas are indexed with the ORM's own parser** — the RAG indexer read
  `.an5` files with a private parser that drifted from
  `@an5/orm`'s `SchemaParser`. Both now go through the same one.
- **Strict flags enabled**, with the fallout fixed.

> Note: a `0.1.2` heading appeared in this changelog earlier but was never in
> `package.json` and never published to npm. Those changes ship as `0.2.0`.

## [0.1.2] - 2026-08-19

- chore: update build

## [0.1.1] - 2026-07-28

- chore

## [0.1.0] - 2026-07-04

- Initial release
  - 11 agent tools
  - Schema exploration, query generation, database operations
