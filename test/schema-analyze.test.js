const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('path');
const { An5Agent, analyzeSchema, schemaTool } = require('../dist');

async function withTempSchema(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'an5-agent-analyze-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content, 'utf8');
    }
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('analyzeSchema uses explicit schemaPath, honors multiple/composite @@index and @unique FKs, and ignores views', async () => {
  await withTempSchema(
    {
      'app.an5': `
model Organization {
  id        NVARCHAR(64) @id
  slug      NVARCHAR(64) @unique
  createdAt DATETIME2    @default(now())
  members   Membership[]
}

model Membership {
  id             NVARCHAR(64) @id
  orgId          NVARCHAR(64)
  userId         NVARCHAR(64) @unique
  ownerRef       NVARCHAR(64)
  createdAt      DATETIME2    @default(now())
  organization   Organization @relation(fields: [orgId], references: [id])
  owner          Organization @relation(fields: [ownerRef], references: [id])

  @@index([userId, createdAt])
  @@index([orgId])
}

view ActiveOrganizations {
  id   NVARCHAR(64)
  slug NVARCHAR(64)
  @@sql("SELECT id, slug FROM organizations")
}
`,
    },
    async (schemaDir) => {
      const result = await analyzeSchema.execute({ schemaPath: schemaDir });

      // View ActiveOrganizations is excluded from missing-@id and audit-timestamp table rules.
      assert.equal(result.summary.totalModels, 2);
      assert.equal(result.summary.missingPrimaryKeys, 0);
      assert.ok(result.summary.totalRelations >= 2);
      assert.equal(result.issues.some((issue) => issue.model === 'ActiveOrganizations'), false);

      // orgId (second @@index) and userId (@unique + composite @@index) must not trigger missing index warnings.
      assert.equal(result.issues.some((issue) => issue.field === 'orgId' && issue.category === 'index'), false);
      assert.equal(result.issues.some((issue) => issue.field === 'userId' && issue.category === 'index'), false);

      // ownerRef does not end in `Id` but is declared via `@relation(fields: [ownerRef])` without an index.
      const ownerIssue = result.issues.find((issue) => issue.field === 'ownerRef' && issue.category === 'index');
      assert.ok(ownerIssue, 'Expected FK index issue for ownerRef');
      assert.equal(ownerIssue.model, 'Membership');

      // slug has @unique and must not trigger missing-unique warning.
      assert.equal(result.issues.some((issue) => issue.field === 'slug' && issue.category === 'unique'), false);
    },
  );
});

test('analyzeSchema reports empty schema explicitly instead of falling back to workspace metadata', async () => {
  await withTempSchema({}, async (emptyDir) => {
    const result = await analyzeSchema.execute({ schemaPath: emptyDir });
    assert.equal(result.summary.totalModels, 0);
    assert.equal(result.issues.length, 1);
    assert.equal(result.issues[0].category, 'empty');
  });
});

test('schemaTool(relations) preserves @description metadata and An5Agent formats it cleanly', async () => {
  await withTempSchema(
    {
      'crm.an5': `
model Customer {
  id      NVARCHAR(64) @id
  tickets Ticket[]     @description("Support tickets opened by customer")
}

model Ticket {
  id         NVARCHAR(64) @id
  customerId NVARCHAR(64)
  customer   Customer     @relation(fields: [customerId], references: [id]) @description("Customer who submitted this ticket")
}
`,
    },
    async (schemaDir) => {
      const relResult = await schemaTool.execute({ action: 'relations', schemaPath: schemaDir });
      const ticketCustomer = relResult.relations.find((r) => r.fromModel === 'Ticket' && r.fromField === 'customer');
      assert.ok(ticketCustomer);
      assert.equal(ticketCustomer.description, 'Customer who submitted this ticket');

      const response = await new An5Agent().process({
        userQuestion: 'Show relations in the schema',
        toolContext: { schemaPath: schemaDir },
      });
      assert.match(response.answer, /Customer who submitted this ticket/);
    },
  );
});

test('extractModelModifiers and fallback parser survive closing braces in defaults/views and keep @unique after them', async () => {
  await withTempSchema(
    {
      'settings.an5': `
model Setting {
  id        NVARCHAR(64)   @id
  payload   NVARCHAR(MAX)  @default("{}") @description("Default JSON {}")
  price     DECIMAL(10, 2)?
  email     NVARCHAR(255)  @unique
  accountId NVARCHAR(64)
  note      NVARCHAR(255)  @description("Mentions @unique in text only")
  createdAt DATETIME2      @default(now())

  @@index([accountId])
}

view ActiveSettings {
  id NVARCHAR(64)
  @@sql("""
    SELECT id FROM settings
    WHERE '}' <> '{'
  """)
}
`,
    },
    async (schemaDir) => {
      const analysis = await analyzeSchema.execute({ schemaPath: schemaDir });
      // Both Setting and view ActiveSettings exist; view must be excluded cleanly and model @unique/@@index must hold.
      assert.equal(analysis.summary.totalModels, 1);
      assert.equal(analysis.issues.some((i) => i.field === 'email' && i.category === 'unique'), false);
      assert.equal(analysis.issues.some((i) => i.field === 'accountId' && i.category === 'index'), false);
      assert.equal(analysis.issues.some((i) => i.model === 'ActiveSettings'), false);

      const described = await schemaTool.execute({
        action: 'describe',
        modelName: 'Setting',
        schemaPath: schemaDir,
      });
      assert.equal(described.found, true);
      assert.equal(described.model.fields.find((f) => f.name === 'email').isUnique, true);
      assert.equal(described.model.fields.find((f) => f.name === 'note').isUnique, false);
      assert.ok(described.model.indexes.includes('accountId'));
    },
  );
});
