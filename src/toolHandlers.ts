import { config } from './config.js';
import { exportCsv, importCsv } from './csvTools.js';
import * as db from './db.js';
import { writeBatchExecuteLog } from './logs.js';
import { runWithPolicy } from './policyHook.js';
import {
  analyzeSql,
  assertExecuteAllowed,
  assertExplainQueryAllowed,
  assertReadQueryAllowed,
  assertSchemaExecuteAllowed,
  assertTablesAllowed,
  isTableAllowed,
} from './sqlPolicy.js';

export async function pgQuery(sql: string): Promise<unknown> {
  assertReadQueryAllowed(sql);
  const analysis = analyzeSql(sql);

  return runWithPolicy({
    functionName: 'pg_query',
    sql,
    statementType: analysis.statementType,
    tableNames: analysis.tableNames,
  }, () => db.query(sql));
}

export async function pgExecute(sql: string, params?: any[]): Promise<unknown> {
  assertExecuteAllowed(sql);
  const analysis = analyzeSql(sql);

  return runWithPolicy({
    functionName: 'pg_execute',
    sql,
    statementType: analysis.statementType,
    tableNames: analysis.tableNames,
    paramsPreview: params ?? null,
    summary: { sql, paramsPreview: params ?? null },
  }, () => db.execute(sql, params));
}

export async function pgSchemaExecute(sql: string): Promise<unknown> {
  const analysis = assertSchemaExecuteAllowed(sql);

  return runWithPolicy({
    functionName: 'pg_schema_execute',
    sql,
    statementType: analysis.statementType,
    tableNames: analysis.tableNames,
    summary: { sql },
  }, () => db.execute(sql));
}

export async function pgBatchExecute(
  sql: string,
  paramsList: any[][],
  transaction: db.BatchTransactionMode,
): Promise<Record<string, unknown>> {
  assertExecuteAllowed(sql);
  const analysis = analyzeSql(sql);

  return runWithPolicy({
    functionName: 'pg_batch_execute',
    sql,
    statementType: analysis.statementType,
    tableNames: analysis.tableNames,
    paramsPreview: { rows: paramsList.length, firstParams: paramsList[0] ?? null },
    summary: { sql, rows: paramsList.length, transaction },
  }, async () => {
    const summary = await db.batchExecute(sql, paramsList, {
      batchSize: config.batchMaxSize,
      transaction,
    });
    const logPath = await writeBatchExecuteLog({
      tool: 'pg_batch_execute',
      success: true,
      sql,
      summary,
    });

    return {
      totalRows: summary.totalRows,
      batches: summary.batches,
      batchSize: summary.batchSize,
      transaction: summary.transaction,
      affectedRows: summary.affectedRows,
      changedRows: summary.changedRows,
      logPath,
    };
  }).catch(async (error) => {
    if (!(error instanceof db.BatchExecuteError)) {
      throw error;
    }

    const logPath = await writeBatchExecuteLog({
      tool: 'pg_batch_execute',
      success: false,
      sql,
      summary: error.summary,
      error: error.message,
    });

    throw new Error(`Batch execution failed: ${error.message}. Detailed log: ${logPath}`);
  });
}

export async function pgImportCsv(
  tableName: string,
  filePath: string,
  transaction: db.BatchTransactionMode,
) {
  assertTablesAllowed([tableName]);

  return runWithPolicy({
    functionName: 'pg_import_csv',
    sql: null,
    statementType: 'insert',
    tableNames: [tableName],
    paramsPreview: { filePath, transaction },
    summary: { tableName, filePath, transaction },
  }, () => importCsv(tableName, filePath, transaction));
}

export async function pgExportCsv(tableName: string, filePath: string) {
  assertTablesAllowed([tableName]);

  return runWithPolicy({
    functionName: 'pg_export_csv',
    sql: null,
    statementType: 'export',
    tableNames: [tableName],
    paramsPreview: { filePath },
    summary: { tableName, filePath },
  }, () => exportCsv(tableName, filePath));
}

export async function explainQuery(sql: string): Promise<unknown> {
  assertExplainQueryAllowed(sql);
  const analysis = analyzeSql(sql);

  return runWithPolicy({
    functionName: 'explain_query',
    sql,
    statementType: 'explain',
    tableNames: analysis.tableNames,
  }, () => db.query(`EXPLAIN ${sql}`));
}

export async function listTables(): Promise<unknown> {
  return runWithPolicy({
    functionName: 'list_tables',
    sql: null,
    statementType: 'schema',
    tableNames: [],
  }, async () => {
    const results = await db.query(`
      SELECT
        table_name,
        COALESCE(pg_class.reltuples::bigint, 0) AS table_rows,
        obj_description(pg_class.oid, 'pg_class') AS table_comment
      FROM information_schema.tables
      LEFT JOIN pg_namespace
        ON pg_namespace.nspname = information_schema.tables.table_schema
      LEFT JOIN pg_class
        ON pg_class.relname = information_schema.tables.table_name
        AND pg_class.relnamespace = pg_namespace.oid
      WHERE table_schema = current_schema()
        AND table_type = 'BASE TABLE'
      ORDER BY table_name
    `);

    return Array.isArray(results)
      ? results.filter((row: any) => typeof row.table_name === 'string' && isTableAllowed(row.table_name))
      : results;
  });
}

export async function listViews(): Promise<unknown> {
  return runWithPolicy({
    functionName: 'list_views',
    sql: null,
    statementType: 'schema',
    tableNames: [],
  }, async () => {
    const results = await db.query(`
      SELECT table_name, view_definition
      FROM information_schema.views
      WHERE table_schema = current_schema()
      ORDER BY table_name
    `);

    return Array.isArray(results)
      ? results.filter((row: any) => typeof row.table_name === 'string' && isTableAllowed(row.table_name))
      : results;
  });
}

export async function describeTable(tables: string[]): Promise<Record<string, unknown>> {
  assertTablesAllowed(tables);

  return runWithPolicy({
    functionName: 'describe_table',
    sql: null,
    statementType: 'schema',
    tableNames: tables,
    summary: { tables },
  }, async () => {
    const results: Record<string, unknown> = {};
    for (const table of tables) {
      const { schema, name } = splitTableName(table);
      results[table] = await db.query(`
        SELECT
          column_name,
          data_type,
          is_nullable,
          column_default,
          character_maximum_length,
          numeric_precision,
          numeric_scale
        FROM information_schema.columns
        WHERE table_schema = COALESCE($1, current_schema())
          AND table_name = $2
        ORDER BY ordinal_position
      `, [schema, name]);
    }

    return results;
  });
}

export async function describeIndex(table: string): Promise<unknown> {
  assertTablesAllowed([table]);

  return runWithPolicy({
    functionName: 'describe_index',
    sql: null,
    statementType: 'schema',
    tableNames: [table],
    summary: { table },
  }, () => {
    const { schema, name } = splitTableName(table);
    return db.query(`
      SELECT
        schemaname AS schema_name,
        tablename AS table_name,
        indexname AS index_name,
        indexdef AS index_definition
      FROM pg_indexes
      WHERE schemaname = COALESCE($1, current_schema())
        AND tablename = $2
      ORDER BY indexname
    `, [schema, name]);
  });
}

export async function listTriggers(): Promise<unknown> {
  return runWithPolicy({
    functionName: 'list_triggers',
    sql: null,
    statementType: 'schema',
    tableNames: [],
  }, async () => {
    const results = await db.query(`
      SELECT
        trigger_name,
        event_object_table AS table_name,
        event_manipulation,
        action_timing,
        action_statement
      FROM information_schema.triggers
      WHERE trigger_schema = current_schema()
      ORDER BY trigger_name, event_manipulation
    `);

    return Array.isArray(results)
      ? results.filter((row: any) => typeof row.table_name === 'string' && isTableAllowed(row.table_name))
      : results;
  });
}

export async function getCurrentPrivileges(): Promise<Record<string, unknown>> {
  return runWithPolicy({
    functionName: 'get_current_privileges',
    sql: null,
    statementType: 'privileges',
    tableNames: [],
  }, async () => {
    const user = await db.query('SELECT current_user AS user');
    const grants = await db.query(`
      SELECT grantee, table_schema, table_name, privilege_type, is_grantable
      FROM information_schema.role_table_grants
      WHERE grantee = current_user
      ORDER BY table_schema, table_name, privilege_type
    `);
    return { currentUser: user, grants };
  }) as Promise<Record<string, unknown>>;
}

function splitTableName(table: string): { schema: string | null; name: string } {
  const parts = table.replace(/"/g, '').split('.');
  if (parts.length > 1) {
    return { schema: parts[0], name: parts.at(-1) ?? table };
  }

  return { schema: null, name: table.replace(/"/g, '') };
}
