import { createRequire } from 'node:module';
import type { AST, TableColumnAst } from 'node-sql-parser';
import { config, isAdvancedMode, isReadOnlyMode, normalizeTableName } from './config.js';

const require = createRequire(import.meta.url);
const { Parser } = require('node-sql-parser/build/postgresql.js') as typeof import('node-sql-parser/build/postgresql.js');

const parser = new Parser();
const parserOptions = { database: 'Postgresql' };
const readQueryTypes = new Set(['select', 'show', 'explain']);
const executeTypes = new Set(['insert', 'update', 'delete']);
const advancedTypes = new Set([
  'alter_function',
  'alter_index',
  'alter_table',
  'alter_trigger',
  'alter_view',
  'create_function',
  'create_index',
  'create_table',
  'create_trigger',
  'create_view',
  'drop_function',
  'drop_index',
  'drop_table',
  'drop_trigger',
  'drop_view',
  'truncate',
]);

type ParsedSql = {
  ast: AST | AST[] | any;
  type: string;
  statementType: string;
  tables: string[];
};

export type SqlAnalysis = {
  statementType: string;
  tableNames: string[];
};

export class SqlPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqlPolicyError';
  }
}

export function assertReadQueryAllowed(sql: string): void {
  const parsed = parseSingleStatement(sql);

  if (!readQueryTypes.has(parsed.type)) {
    throw new SqlPolicyError(
      `SQL rejected: pg_query only allows SELECT, SHOW, and EXPLAIN statements. Received ${parsed.type.toUpperCase()}.`,
    );
  }

  assertNoUnsafeReadOptions(parsed.ast);
  assertTablePolicy(parsed.tables);
}

export function analyzeSql(sql: string): SqlAnalysis {
  const parsed = parseSingleStatement(sql);

  return {
    statementType: parsed.statementType,
    tableNames: parsed.tables,
  };
}

export function assertExplainQueryAllowed(sql: string): void {
  const parsed = parseSingleStatement(sql);

  if (parsed.type !== 'select') {
    throw new SqlPolicyError(`SQL rejected: explain_query only accepts a SELECT statement. Received ${parsed.type.toUpperCase()}.`);
  }

  assertNoUnsafeReadOptions(parsed.ast);
  assertTablePolicy(parsed.tables);
}

export function assertExecuteAllowed(sql: string): void {
  if (isReadOnlyMode()) {
    throw new SqlPolicyError('SQL rejected: write execution is disabled because PG_READ_ONLY=true or PG_MCP_MODE=readonly.');
  }

  const parsed = parseSingleStatement(sql);

  if (!executeTypes.has(parsed.type)) {
    throw new SqlPolicyError(
      `SQL rejected: pg_execute only allows INSERT, UPDATE, and DELETE statements. Received ${parsed.type.toUpperCase()}.`,
    );
  }

  assertTablePolicy(parsed.tables);
}

export function assertSchemaExecuteAllowed(sql: string): SqlAnalysis {
  if (isReadOnlyMode()) {
    throw new SqlPolicyError('SQL rejected: schema execution is disabled because PG_READ_ONLY=true or PG_MCP_MODE=readonly.');
  }

  if (!isAdvancedMode()) {
    throw new SqlPolicyError('SQL rejected: pg_schema_execute requires PG_MCP_MODE=advanced.');
  }

  const parsed = parseSingleStatement(sql, { allowAdvancedFallback: true });

  if (!advancedTypes.has(parsed.statementType)) {
    throw new SqlPolicyError(
      `SQL rejected: pg_schema_execute only allows advanced schema statements. Received ${parsed.statementType.toUpperCase()}.`,
    );
  }

  assertTablePolicy(parsed.tables);

  return {
    statementType: parsed.statementType,
    tableNames: parsed.tables,
  };
}

export function assertTablesAllowed(tables: string[]): void {
  assertTablePolicy(tables.map((table) => normalizeTableName(table)));
}

export function isTableAllowed(table: string): boolean {
  try {
    assertTablesAllowed([table]);
    return true;
  } catch (error) {
    if (error instanceof SqlPolicyError) {
      return false;
    }

    throw error;
  }
}

function parseSingleStatement(sql: string, options?: { allowAdvancedFallback?: boolean }): ParsedSql {
  let parsed: TableColumnAst;

  try {
    parsed = parser.parse(sql, parserOptions);
  } catch (error) {
    if (options?.allowAdvancedFallback) {
      const fallback = parseAdvancedFallback(sql);

      if (fallback) {
        return fallback;
      }
    }

    const message = error instanceof Error ? error.message : String(error);
    throw new SqlPolicyError(`SQL rejected: unable to parse statement as PostgreSQL SQL. ${message}`);
  }

  const ast = parsed.ast;

  if (Array.isArray(ast)) {
    if (ast.length !== 1) {
      throw new SqlPolicyError('SQL rejected: multiple statements are not allowed.');
    }

    return {
      ast: ast[0],
      type: getStatementType(ast[0]),
      statementType: getDetailedStatementType(ast[0]),
      tables: getVisitedTables(parsed, ast[0]),
    };
  }

  return {
    ast,
    type: getStatementType(ast),
    statementType: getDetailedStatementType(ast),
    tables: getVisitedTables(parsed, ast),
  };
}

function parseAdvancedFallback(sql: string): ParsedSql | null {
  const trimmed = sql.trim();
  const statement = trimmed.endsWith(';') ? trimmed.slice(0, -1).trim() : trimmed;

  if (statement.includes(';')) {
    throw new SqlPolicyError('SQL rejected: multiple statements are not allowed.');
  }

  const dropTriggerMatch = /^drop\s+trigger\s+(?:if\s+exists\s+)?(?<trigger>"[^"]+"|[a-zA-Z_][\w$]*)\s+on\s+(?:only\s+)?(?<table>"[^"]+"|[a-zA-Z_][\w$]*(?:\."[^"]+"|\.[a-zA-Z_][\w$]*)?)(?:\s+(?:cascade|restrict))?$/iu.exec(statement);

  if (dropTriggerMatch?.groups?.table) {
    return {
      ast: null,
      type: 'drop',
      statementType: 'drop_trigger',
      tables: [normalizeTableName(dropTriggerMatch.groups.table)],
    };
  }

  const dropFunctionMatch = /^drop\s+function\s+(?:if\s+exists\s+)?(?<function>"[^"]+"|[a-zA-Z_][\w$]*(?:\."[^"]+"|\.[a-zA-Z_][\w$]*)?)\s*\([^)]*\)(?:\s+(?:cascade|restrict))?$/iu.exec(statement);

  if (dropFunctionMatch) {
    return {
      ast: null,
      type: 'drop',
      statementType: 'drop_function',
      tables: [],
    };
  }

  return null;
}

function getStatementType(ast: any): string {
  const type = typeof ast?.type === 'string' ? ast.type.toLowerCase() : 'unknown';
  return type === 'desc' ? 'describe' : type;
}

function getDetailedStatementType(ast: any): string {
  const type = getStatementType(ast);

  if (type === 'truncate') {
    return 'truncate';
  }

  const keyword = typeof ast?.keyword === 'string' ? ast.keyword.toLowerCase() : undefined;
  const constraintType = typeof ast?.constraint_type === 'string' ? ast.constraint_type.toLowerCase() : undefined;

  if (type === 'create' && constraintType === 'trigger') {
    return 'create_trigger';
  }

  if ((type === 'create' || type === 'alter' || type === 'drop') && keyword) {
    return `${type}_${keyword.replace(/\s+/g, '_')}`;
  }

  return type;
}

function assertNoUnsafeReadOptions(ast: any): void {
  if (Array.isArray(ast)) {
    for (const statement of ast) {
      assertNoUnsafeReadOptions(statement);
    }
    return;
  }

  if (ast?.type === 'select' && ast.into?.keyword) {
    throw new SqlPolicyError('SQL rejected: SELECT ... INTO is not allowed.');
  }

  if (ast?.locking_read) {
    throw new SqlPolicyError('SQL rejected: locking reads are not allowed in pg_query.');
  }

  if (Array.isArray(ast?.with)) {
    for (const cte of ast.with) {
      assertNoUnsafeReadOptions(cte?.stmt?.ast);
    }
  }

  if (ast?.type === 'explain') {
    assertNoUnsafeReadOptions(ast.expr);
  }
}

function assertTablePolicy(tables: string[]): void {
  for (const table of tables) {
    if (matchesTableList(table, config.denyTables)) {
      throw new SqlPolicyError(`SQL rejected: table "${table}" is denied by PG_MCP_DENY_TABLES.`);
    }

    if (config.allowTables.length > 0 && !matchesTableList(table, config.allowTables)) {
      throw new SqlPolicyError(`SQL rejected: table "${table}" is not included in PG_MCP_ALLOW_TABLES.`);
    }
  }
}

function matchesTableList(table: string, configuredTables: string[]): boolean {
  if (configuredTables.includes(table)) {
    return true;
  }

  const tableOnly = table.split('.').at(-1);
  return tableOnly ? configuredTables.includes(tableOnly) : false;
}

function getVisitedTables(parsed: TableColumnAst, ast: any): string[] {
  const cteNames = collectCteNames(ast);
  const tables = new Set<string>();

  for (const tableRef of parsed.tableList) {
    const table = normalizeTableRef(tableRef);

    if (table && !cteNames.has(table)) {
      tables.add(table);
    }
  }

  for (const table of collectTablesFromAst(ast)) {
    const normalized = normalizeTableName(table);

    if (normalized && !cteNames.has(normalized)) {
      tables.add(normalized);
    }
  }

  return [...tables];
}

function normalizeTableRef(tableRef: string): string | null {
  const [, dbName, tableName] = tableRef.split('::');

  if (!tableName || tableName === 'null') {
    return null;
  }

  const normalizedTable = normalizeTableName(tableName);

  if (dbName && dbName !== 'null') {
    return `${normalizeTableName(dbName)}.${normalizedTable}`;
  }

  return normalizedTable;
}

function collectCteNames(ast: any): Set<string> {
  const names = new Set<string>();

  if (!Array.isArray(ast?.with)) {
    return names;
  }

  for (const cte of ast.with) {
    const value = cte?.name?.value;

    if (typeof value === 'string') {
      names.add(normalizeTableName(value));
    }
  }

  return names;
}

function collectTablesFromAst(ast: any): string[] {
  if (!ast) {
    return [];
  }

  switch (ast.type) {
    case 'alter':
      return normalizeAstTableList(ast.table);
    case 'create':
      return collectCreateTables(ast);
    case 'desc':
    case 'describe':
      return typeof ast.table === 'string' ? [ast.table] : [];
    case 'drop':
      return normalizeAstTableList(ast.name);
    case 'explain':
      return collectTablesFromAst(ast.expr);
    case 'truncate':
      return normalizeAstTableList(ast.name);
    default:
      return [];
  }
}

function collectCreateTables(ast: any): string[] {
  const tables = normalizeAstTableList(ast.table);

  if (ast.keyword === 'view') {
    tables.push(...normalizeAstTableList(ast.view));
  }

  return tables;
}

function normalizeAstTableList(value: any): string[] {
  if (!value) {
    return [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => normalizeAstTableList(item));
  }

  if (typeof value === 'string') {
    return [value];
  }

  if (typeof value.table === 'string') {
    return [value.db ? `${value.db}.${value.table}` : value.table];
  }

  if (typeof value.view === 'string') {
    return [value.db ? `${value.db}.${value.view}` : value.view];
  }

  return [];
}
