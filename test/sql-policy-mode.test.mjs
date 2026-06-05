import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import test from 'node:test';

const sqlPolicyUrl = pathToFileURL(path.resolve('build/sqlPolicy.js')).href;

test('PG_MCP_MODE=advanced allows schema execution policy', () => {
  const child = runPolicyProbe({
    PG_MCP_MODE: 'advanced',
    PG_MCP_ALLOW_TABLES: 'users,active_users',
    PG_MCP_DENY_TABLES: '',
  }, `
    const policy = await import(${JSON.stringify(sqlPolicyUrl)});
    const alter = policy.assertSchemaExecuteAllowed('ALTER TABLE users ADD COLUMN age int');
    assert.equal(alter.statementType, 'alter_table');
    assert.deepEqual(alter.tableNames, ['users']);

    const view = policy.assertSchemaExecuteAllowed('CREATE VIEW active_users AS SELECT id FROM users');
    assert.equal(view.statementType, 'create_view');
    assert.deepEqual(view.tableNames.sort(), ['active_users', 'users']);

    const dropTrigger = policy.assertSchemaExecuteAllowed('DROP TRIGGER IF EXISTS trg ON users');
    assert.equal(dropTrigger.statementType, 'drop_trigger');
    assert.deepEqual(dropTrigger.tableNames, ['users']);

    const dropFunction = policy.assertSchemaExecuteAllowed('DROP FUNCTION IF EXISTS trg_fn()');
    assert.equal(dropFunction.statementType, 'drop_function');
    assert.deepEqual(dropFunction.tableNames, []);
  `);

  assert.equal(child.status, 0, `child process failed: ${child.stderr || child.stdout}`);
});

test('PG_MCP_MODE=readwrite keeps schema execution disabled', () => {
  const child = runPolicyProbe({
    PG_MCP_MODE: 'readwrite',
    PG_MCP_ALLOW_TABLES: 'users',
    PG_MCP_DENY_TABLES: '',
  }, `
    const policy = await import(${JSON.stringify(sqlPolicyUrl)});
    assert.throws(
      () => policy.assertSchemaExecuteAllowed('ALTER TABLE users ADD COLUMN age int'),
      /requires PG_MCP_MODE=advanced/,
    );
    assert.throws(
      () => policy.assertExecuteAllowed('ALTER TABLE users ADD COLUMN age int'),
      /pg_execute only allows/,
    );
  `);

  assert.equal(child.status, 0, `child process failed: ${child.stderr || child.stdout}`);
});

test('PG_READ_ONLY=true overrides PG_MCP_MODE=advanced', () => {
  const child = runPolicyProbe({
    PG_MCP_MODE: 'advanced',
    PG_READ_ONLY: 'true',
    PG_MCP_ALLOW_TABLES: 'users',
    PG_MCP_DENY_TABLES: '',
  }, `
    const policy = await import(${JSON.stringify(sqlPolicyUrl)});
    assert.throws(
      () => policy.assertSchemaExecuteAllowed('ALTER TABLE users ADD COLUMN age int'),
      /schema execution is disabled/,
    );
  `);

  assert.equal(child.status, 0, `child process failed: ${child.stderr || child.stdout}`);
});

function runPolicyProbe(env, body) {
  return spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import assert from 'node:assert/strict';
        ${body}
      `,
    ],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        ...process.env,
        PG_READ_ONLY: '',
        PG_MCP_MODE: '',
        PG_MCP_ALLOW_TABLES: '',
        PG_MCP_DENY_TABLES: '',
        ...env,
      },
    },
  );
}
