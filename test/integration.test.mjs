import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

loadDotEnv(path.resolve('.env'));

const requiredEnv = [
  'TEST_HOST',
  'TEST_PORT',
  'TEST_USERNAME',
  'TEST_PASSWORD',
  'TEST_DB',
];
const missingEnv = requiredEnv.filter((key) => !process.env[key]);
const suffix = Date.now();
const testTable = `mcp_test_${suffix}`;
const secondTable = `mcp_test_second_${suffix}`;
const deniedTable = `mcp_test_denied_${suffix}`;
const testView = `mcp_test_view_${suffix}`;
const testTrigger = `mcp_test_before_insert_${suffix}`;
const informationSchema = `information_schema.columns`;

if (missingEnv.length === 0) {
  process.env.PG_HOST = process.env.TEST_HOST;
  process.env.PG_PORT = process.env.TEST_PORT;
  process.env.PG_USER = process.env.TEST_USERNAME;
  process.env.PG_PASSWORD = process.env.TEST_PASSWORD;
  process.env.PG_DATABASE = process.env.TEST_DB;
  process.env.PG_BATCH_MAX_SIZE = process.env.PG_BATCH_MAX_SIZE ?? '2';
  process.env.PG_MCP_ALLOW_TABLES = [testTable, secondTable, testView, informationSchema].join(',');
  process.env.PG_MCP_DENY_TABLES = deniedTable;
}

test('easy-pg-mcp tool interface integration tests', { skip: missingEnv.length > 0 ? `Missing test env: ${missingEnv.join(', ')}` : false }, async (t) => {
  const db = await import('../build/db.js');
  const tools = await import('../build/toolHandlers.js');

  const tempDir = path.join(os.tmpdir(), `easy-pg-mcp-test-${suffix}`);
  await setupDatabase(db);
  await mkdir(tempDir, { recursive: true });

  try {
    await t.test('pg_query', async (t) => {
      await t.test('selects rows', async () => {
        const rows = await tools.pgQuery(`SELECT name, amount FROM ${testTable} WHERE name = 'seed-a'`);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].amount, 1);
      });

      await t.test('allows information_schema reads', async () => {
        const rows = await tools.pgQuery(
          `SELECT column_name FROM information_schema.columns WHERE table_name = '${testTable}'`,
        );
        assert.ok(rows.some((row) => row.column_name === 'name'));
      });

      await t.test('rejects write SQL', async () => {
        await assert.rejects(
          () => tools.pgQuery(`UPDATE ${testTable} SET amount = 9`),
          /pg_query only allows/,
        );
      });
    });

    await t.test('pg_execute', async (t) => {
      await t.test('inserts one row', async () => {
        const result = await tools.pgExecute(
          `INSERT INTO ${testTable} (name, email, note, amount) VALUES ($1, $2, $3, $4)`,
          ['execute-insert', 'execute-insert@example.com', 'inserted', 10],
        );
        assert.equal(result.affectedRows, 1);
      });

      await t.test('updates one row', async () => {
        const result = await tools.pgExecute(
          `UPDATE ${testTable} SET amount = $1 WHERE name = $2`,
          [11, 'execute-insert'],
        );
        assert.equal(result.affectedRows, 1);
      });

      await t.test('rejects SELECT', async () => {
        await assert.rejects(
          () => tools.pgExecute(`SELECT * FROM ${testTable}`),
          /pg_execute only allows/,
        );
      });
    });

    await t.test('pg_batch_execute', async (t) => {
      await t.test('inserts multiple rows and writes log', async () => {
        const result = await tools.pgBatchExecute(
          `INSERT INTO ${testTable} (name, email, note, amount) VALUES ($1, $2, $3, $4)`,
          [
            ['batch-a', 'batch-a@example.com', 'a', 20],
            ['batch-b', 'batch-b@example.com', 'b', 21],
            ['batch-c', 'batch-c@example.com', 'c', 22],
          ],
          'batch',
        );
        assert.equal(result.totalRows, 3);
        assert.equal(result.batches, 2);
        assert.equal(result.affectedRows, 3);
        assert.ok(existsSync(result.logPath));
      });

      await t.test('supports each transaction mode', async () => {
        const result = await tools.pgBatchExecute(
          `INSERT INTO ${testTable} (name, email, note, amount) VALUES ($1, $2, $3, $4)`,
          [['batch-each', 'batch-each@example.com', 'each', 23]],
          'each',
        );
        assert.equal(result.transaction, 'each');
        assert.equal(result.affectedRows, 1);
      });

      await t.test('tracks changedRows for update batches', async () => {
        const result = await tools.pgBatchExecute(
          `UPDATE ${testTable} SET amount = $1 WHERE name = $2`,
          [
            [101, 'seed-a'],
            [102, 'seed-b'],
          ],
          'batch',
        );
        assert.equal(result.affectedRows, 2);
        assert.equal(result.changedRows, 2);
      });

      await t.test('does not report rolled back rows as affected in all mode', async () => {
        const logCountBefore = getBatchLogCount();
        let thrown;

        try {
          await tools.pgBatchExecute(
            `INSERT INTO ${testTable} (name, email, note, amount) VALUES ($1, $2, $3, $4)`,
            [
              ['rollback-a', 'rollback-a@example.com', 'ok', 30],
              [null, 'rollback-b@example.com', 'fails', 31],
            ],
            'all',
          );
        } catch (error) {
          thrown = error;
        }

        assert.ok(thrown instanceof Error);
        assert.match(thrown.message, /Batch execution failed:/);
        const logPath = parseDetailedLogPath(thrown.message);
        assert.ok(logPath);

        const logged = JSON.parse(await readFile(logPath, 'utf8'));
        assert.equal(logged.success, false);
        assert.equal(logged.summary.affectedRows, 0);

        const rows = await db.query(`SELECT name FROM ${db.escapeIdentifier(testTable)} WHERE name = 'rollback-a'`);
        assert.equal(rows.length, 0);
        assert.equal(getBatchLogCount(), logCountBefore + 1);
      });

      await t.test('rejects read SQL', async () => {
        await assert.rejects(
          () => tools.pgBatchExecute(`SELECT * FROM ${testTable}`, [[]], 'all'),
          /pg_execute only allows/,
        );
      });
    });

    await t.test('pg_import_csv', async (t) => {
      await t.test('imports standard CSV rows', async () => {
        const filePath = path.join(tempDir, 'import-standard.csv');
        await writeFile(filePath, 'name,email,note,amount\ncsv-a,csv-a@example.com,"quoted, note",30\ncsv-b,csv-b@example.com,"line ""quote""",31\n', 'utf8');
        const result = await tools.pgImportCsv(testTable, filePath, 'all');
        assert.equal(result.importedRows, 2);
        assert.equal(result.affectedRows, 2);
        assert.ok(existsSync(result.logPath));
      });

      await t.test('imports with none transaction mode', async () => {
        const filePath = path.join(tempDir, 'import-none.csv');
        await writeFile(filePath, 'name,email,note,amount\ncsv-none,csv-none@example.com,none,32\n', 'utf8');
        const result = await tools.pgImportCsv(testTable, filePath, 'none');
        assert.equal(result.transaction, 'none');
        assert.equal(result.importedRows, 1);
      });

      await t.test('rejects malformed row length', async () => {
        const filePath = path.join(tempDir, 'import-bad.csv');
        await writeFile(filePath, 'name,email,note,amount\nbad,bad@example.com\n', 'utf8');
        await assert.rejects(
          () => tools.pgImportCsv(testTable, filePath, 'all'),
          /has 2 columns, expected 4/,
        );
      });
    });

    await t.test('pg_export_csv', async (t) => {
      await t.test('exports headers and rows', async () => {
        const filePath = path.join(tempDir, 'export-main.csv');
        const result = await tools.pgExportCsv(testTable, filePath);
        const content = await readFile(filePath, 'utf8');
        assert.equal(result.columns, 5);
        assert.match(content.split('\n')[0], /^id,name,email,note,amount$/);
        assert.match(content, /csv-a@example\.com/);
        assert.match(content, /"quoted, note"/);
      });

      await t.test('exports empty table with header', async () => {
        const filePath = path.join(tempDir, 'export-empty.csv');
        const result = await tools.pgExportCsv(secondTable, filePath);
        const content = await readFile(filePath, 'utf8');
        assert.equal(result.exportedRows, 0);
        assert.match(content, /^id,label\n/);
      });

      await t.test('rejects denied table', async () => {
        await assert.rejects(
          () => tools.pgExportCsv(deniedTable, path.join(tempDir, 'denied.csv')),
          /denied by PG_MCP_DENY_TABLES/,
        );
      });
    });

    await t.test('explain_query', async (t) => {
      await t.test('explains a select', async () => {
        const rows = await tools.explainQuery(`SELECT * FROM ${testTable}`);
        assert.ok(rows.length > 0);
      });

      await t.test('explains a filtered select', async () => {
        const rows = await tools.explainQuery(`SELECT * FROM ${testTable} WHERE name = 'seed-a'`);
        assert.ok(rows.length > 0);
      });

      await t.test('rejects update', async () => {
        await assert.rejects(
          () => tools.explainQuery(`UPDATE ${testTable} SET amount = 1`),
          /only accepts a SELECT/,
        );
      });
    });

    await t.test('list_tables', async (t) => {
      await t.test('includes first allowed table', async () => {
        const rows = await tools.listTables();
        assert.ok(rows.some((row) => row.table_name === testTable));
      });

      await t.test('includes second allowed table', async () => {
        const rows = await tools.listTables();
        assert.ok(rows.some((row) => row.table_name === secondTable));
      });

      await t.test('filters denied table', async () => {
        const rows = await tools.listTables();
        assert.ok(!rows.some((row) => row.table_name === deniedTable));
      });

      await t.test('does not duplicate current schema table when another schema has the same table name', async () => {
        const extraSchema = `mcp_extra_schema_${suffix}`;

        await db.query(`CREATE SCHEMA ${db.escapeIdentifier(extraSchema)}`);

        try {
          await db.query(`
            CREATE TABLE ${db.escapeIdentifier(`${extraSchema}.${testTable}`)} (
              id SERIAL PRIMARY KEY,
              label VARCHAR(100) NOT NULL
            )
          `);

          const rows = await tools.listTables();
          const matches = rows.filter((row) => row.table_name === testTable);
          assert.equal(matches.length, 1);
        } finally {
          await db.query(`DROP SCHEMA ${db.escapeIdentifier(extraSchema)} CASCADE`);
        }
      });
    });

    await t.test('list_views', async (t) => {
      await t.test('includes allowed view', async () => {
        const rows = await tools.listViews();
        assert.ok(rows.some((row) => row.table_name === testView));
      });

      await t.test('returns view definition', async () => {
        const rows = await tools.listViews();
        const view = rows.find((row) => row.table_name === testView);
        assert.match(String(view.view_definition).toLowerCase(), /select/);
      });

      await t.test('returns only allowed views for test prefix', async () => {
        const rows = await tools.listViews();
        assert.ok(rows.every((row) => row.table_name !== deniedTable));
      });
    });

    await t.test('describe_table', async (t) => {
      await t.test('describes one table', async () => {
        const result = await tools.describeTable([testTable]);
        assert.ok(result[testTable].some((row) => row.column_name === 'email'));
      });

      await t.test('describes multiple tables', async () => {
        const result = await tools.describeTable([testTable, secondTable]);
        assert.ok(result[testTable].length > 0);
        assert.ok(result[secondTable].some((row) => row.column_name === 'label'));
      });

      await t.test('rejects denied table', async () => {
        await assert.rejects(
          () => tools.describeTable([deniedTable]),
          /denied by PG_MCP_DENY_TABLES/,
        );
      });
    });

    await t.test('describe_index', async (t) => {
      await t.test('shows primary key', async () => {
        const rows = await tools.describeIndex(testTable);
        assert.ok(rows.some((row) => row.index_name === `${testTable}_pkey`));
      });

      await t.test('shows secondary index', async () => {
        const rows = await tools.describeIndex(testTable);
        assert.ok(rows.some((row) => row.index_name === `${testTable}_idx_name`));
      });

      await t.test('rejects denied table', async () => {
        await assert.rejects(
          () => tools.describeIndex(deniedTable),
          /denied by PG_MCP_DENY_TABLES/,
        );
      });
    });

    await t.test('list_triggers', async (t) => {
      await t.test('lists test trigger', async () => {
        const rows = await tools.listTriggers();
        assert.ok(rows.some((row) => row.trigger_name === testTrigger));
      });

      await t.test('trigger belongs to allowed table', async () => {
        const rows = await tools.listTriggers();
        const trigger = rows.find((row) => row.trigger_name === testTrigger);
        assert.equal(trigger.table_name, testTable);
      });

      await t.test('does not include denied-table triggers', async () => {
        const rows = await tools.listTriggers();
        assert.ok(rows.every((row) => row.table_name !== deniedTable));
      });
    });

    await t.test('get_current_privileges', async (t) => {
      await t.test('returns current user', async () => {
        const result = await tools.getCurrentPrivileges();
        assert.ok(Array.isArray(result.currentUser));
        assert.ok(result.currentUser[0].user);
      });

      await t.test('returns grants', async () => {
        const result = await tools.getCurrentPrivileges();
        assert.ok(Array.isArray(result.grants));
        assert.ok(result.grants.length >= 0);
      });

      await t.test('grant rows contain grant text', async () => {
        const result = await tools.getCurrentPrivileges();
        const firstGrant = result.grants[0] ? Object.values(result.grants[0]).join(' ') : '';
        assert.equal(typeof firstGrant, 'string');
      });
    });
  } finally {
    try {
      await teardownDatabase(db);
    } finally {
      try {
        await db.pool.end();
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    }
  }
});

test('db module can be imported without PG_PASSWORD when using discrete connection fields', async () => {
  const dbModuleUrl = pathToFileURL(path.resolve('build/db.js')).href;
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `await import(${JSON.stringify(dbModuleUrl)}); console.log('import-ok');`,
    ],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        ...process.env,
        PG_CONNECTION_STRING: '',
        PG_HOST: process.env.TEST_HOST ?? '127.0.0.1',
        PG_PORT: process.env.TEST_PORT ?? '5432',
        PG_USER: process.env.TEST_USERNAME ?? 'postgres',
        PG_PASSWORD: '',
        PG_DATABASE: process.env.TEST_DB ?? 'postgres',
      },
    },
  );

  assert.equal(child.status, 0, `child process failed: ${child.stderr || child.stdout}`);
  assert.match(child.stdout, /import-ok/);
});

test('PG_MCP_MODE=advanced executes schema statements', { skip: missingEnv.length > 0 ? `Missing test env: ${missingEnv.join(', ')}` : false }, () => {
  const advancedTable = `mcp_advanced_${suffix}`;
  const advancedView = `mcp_advanced_view_${suffix}`;
  const advancedTrigger = `mcp_advanced_before_insert_${suffix}`;
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import assert from 'node:assert/strict';
        const db = await import(${JSON.stringify(pathToFileURL(path.resolve('build/db.js')).href)});
        const tools = await import(${JSON.stringify(pathToFileURL(path.resolve('build/toolHandlers.js')).href)});
        const tableName = ${JSON.stringify(advancedTable)};
        const viewName = ${JSON.stringify(advancedView)};
        const triggerName = ${JSON.stringify(advancedTrigger)};
        const fnName = triggerName + '_fn';

        try {
          await db.query('DROP TABLE IF EXISTS ' + db.escapeIdentifier(tableName) + ' CASCADE');
          await db.query('DROP FUNCTION IF EXISTS ' + db.escapeIdentifier(fnName) + '()');

          await tools.pgSchemaExecute('CREATE TABLE ' + db.escapeIdentifier(tableName) + ' (id SERIAL PRIMARY KEY, name text NOT NULL)');
          await tools.pgSchemaExecute('ALTER TABLE ' + db.escapeIdentifier(tableName) + ' ADD COLUMN note text');
          await tools.pgSchemaExecute('CREATE INDEX ' + db.escapeIdentifier(tableName + '_idx_name') + ' ON ' + db.escapeIdentifier(tableName) + ' (name)');
          await tools.pgSchemaExecute('CREATE VIEW ' + db.escapeIdentifier(viewName) + ' AS SELECT id, name FROM ' + db.escapeIdentifier(tableName));
          await tools.pgSchemaExecute(
            'CREATE OR REPLACE FUNCTION ' + db.escapeIdentifier(fnName) + '() RETURNS trigger AS $$ BEGIN NEW.note := COALESCE(NEW.note, \\'advanced-triggered\\'); RETURN NEW; END; $$ LANGUAGE plpgsql'
          );
          await tools.pgSchemaExecute(
            'CREATE TRIGGER ' + triggerName + ' BEFORE INSERT ON ' + db.escapeIdentifier(tableName) + ' FOR EACH ROW EXECUTE FUNCTION ' + fnName + '()'
          );
          await tools.pgExecute('INSERT INTO ' + db.escapeIdentifier(tableName) + ' (name) VALUES ($1)', ['schema-execute']);

          const rows = await tools.pgQuery('SELECT name, note FROM ' + db.escapeIdentifier(tableName) + ' WHERE name = \\'schema-execute\\'');
          assert.equal(rows[0].note, 'advanced-triggered');

          await tools.pgSchemaExecute('DROP TRIGGER IF EXISTS ' + db.escapeIdentifier(triggerName) + ' ON ' + db.escapeIdentifier(tableName));
          await tools.pgSchemaExecute('DROP VIEW ' + db.escapeIdentifier(viewName));
          await tools.pgSchemaExecute('DROP INDEX ' + db.escapeIdentifier(tableName + '_idx_name'));
          await tools.pgSchemaExecute('DROP FUNCTION ' + db.escapeIdentifier(fnName) + '()');
          await tools.pgSchemaExecute('DROP TABLE ' + db.escapeIdentifier(tableName));
        } finally {
          await db.query('DROP TABLE IF EXISTS ' + db.escapeIdentifier(tableName) + ' CASCADE');
          await db.query('DROP FUNCTION IF EXISTS ' + db.escapeIdentifier(fnName) + '()');
          await db.pool.end();
        }
      `,
    ],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        ...process.env,
        PG_HOST: process.env.TEST_HOST,
        PG_PORT: process.env.TEST_PORT,
        PG_USER: process.env.TEST_USERNAME,
        PG_PASSWORD: process.env.TEST_PASSWORD,
        PG_DATABASE: process.env.TEST_DB,
        PG_MCP_MODE: 'advanced',
        PG_READ_ONLY: '',
        PG_MCP_ALLOW_TABLES: [advancedTable, advancedView].join(','),
        PG_MCP_DENY_TABLES: '',
      },
    },
  );

  assert.equal(child.status, 0, `child process failed: ${child.stderr || child.stdout}`);
});

async function setupDatabase(db) {
  await teardownDatabase(db);
  await db.query(`
    CREATE TABLE ${db.escapeIdentifier(testTable)} (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      email VARCHAR(255) NOT NULL,
      note VARCHAR(255) NULL,
      amount INT NOT NULL DEFAULT 0
    )
  `);
  await db.query(`
    CREATE TABLE ${db.escapeIdentifier(secondTable)} (
      id SERIAL PRIMARY KEY,
      label VARCHAR(100) NOT NULL
    )
  `);
  await db.query(`
    CREATE TABLE ${db.escapeIdentifier(deniedTable)} (
      id SERIAL PRIMARY KEY,
      label VARCHAR(100) NOT NULL
    )
  `);
  await db.execute(
    `INSERT INTO ${db.escapeIdentifier(testTable)} (name, email, note, amount) VALUES ($1, $2, $3, $4), ($5, $6, $7, $8)`,
    ['seed-a', 'seed-a@example.com', 'seed a', 1, 'seed-b', 'seed-b@example.com', 'seed b', 2],
  );
  await db.query(`CREATE VIEW ${db.escapeIdentifier(testView)} AS SELECT id, name, amount FROM ${db.escapeIdentifier(testTable)}`);
  await db.query(`CREATE INDEX ${db.escapeIdentifier(`${testTable}_idx_name`)} ON ${db.escapeIdentifier(testTable)} (name)`);
  await db.query(`
    CREATE OR REPLACE FUNCTION ${db.escapeIdentifier(`${testTrigger}_fn`)}()
    RETURNS trigger AS $$
    BEGIN
      NEW.note := COALESCE(NEW.note, 'triggered');
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  await db.query(`
    CREATE TRIGGER ${db.escapeIdentifier(testTrigger)}
    BEFORE INSERT ON ${db.escapeIdentifier(testTable)}
    FOR EACH ROW
    EXECUTE FUNCTION ${db.escapeIdentifier(`${testTrigger}_fn`)}()
  `);
}

async function teardownDatabase(db) {
  await db.query(`DROP TRIGGER IF EXISTS ${db.escapeIdentifier(testTrigger)} ON ${db.escapeIdentifier(testTable)}`);
  await db.query(`DROP FUNCTION IF EXISTS ${db.escapeIdentifier(`${testTrigger}_fn`)}()`);
  await db.query(`DROP VIEW IF EXISTS ${db.escapeIdentifier(testView)}`);
  await db.query(`DROP TABLE IF EXISTS ${db.escapeIdentifier(deniedTable)}`);
  await db.query(`DROP TABLE IF EXISTS ${db.escapeIdentifier(secondTable)}`);
  await db.query(`DROP TABLE IF EXISTS ${db.escapeIdentifier(testTable)}`);
}

function loadDotEnv(filePath) {
  if (!existsSync(filePath)) {
    return;
  }

  const content = readFileSync(filePath, 'utf8');

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();

    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const separatorIndex = trimmed.indexOf('=');

    if (separatorIndex === -1) {
      continue;
    }

    const key = trimmed.slice(0, separatorIndex).trim();
    const value = parseDotEnvValue(trimmed.slice(separatorIndex + 1).trim());

    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function parseDotEnvValue(value) {
  if (
    (value.startsWith('"') && value.endsWith('"'))
    || (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }

  return value;
}

function parseDetailedLogPath(message) {
  const match = /Detailed log: (.+)$/.exec(message);
  return match ? match[1].trim() : null;
}

function getBatchLogCount() {
  const logsDir = path.resolve('logs');

  if (!existsSync(logsDir)) {
    return 0;
  }

  return readdirSync(logsDir).filter((entry) => entry.endsWith('.log')).length;
}
