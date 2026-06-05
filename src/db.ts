import { Pool, type PoolClient, type QueryResult } from 'pg';

export type BatchTransactionMode = 'all' | 'batch' | 'each' | 'none';

export type BatchExecuteOptions = {
  batchSize: number;
  transaction: BatchTransactionMode;
};

export type BatchExecuteRowResult = {
  batch: number;
  row: number;
  success: boolean;
  params: any[];
  committed?: boolean;
  result?: any;
  error?: string;
};

export type BatchExecuteSummary = {
  totalRows: number;
  batchSize: number;
  batches: number;
  transaction: BatchTransactionMode;
  affectedRows: number;
  changedRows: number;
  results: BatchExecuteRowResult[];
};

export class BatchExecuteError extends Error {
  constructor(
    message: string,
    public readonly summary: BatchExecuteSummary,
  ) {
    super(message);
    this.name = 'BatchExecuteError';
  }
}

const {
  PG_HOST,
  PG_PORT,
  PG_USER,
  PG_PASSWORD,
  PG_DATABASE,
  PG_CONNECTION_LIMIT,
  PG_IDLE_TIMEOUT,
  PG_ENABLE_KEEP_ALIVE,
  PG_KEEP_ALIVE_INITIAL_DELAY,
  PG_SSL,
  PG_CONNECTION_STRING,
} = process.env;

if (!PG_CONNECTION_STRING && (!PG_HOST || !PG_USER || !PG_DATABASE)) {
  console.error('Missing required environment variables for PostgreSQL connection.');
  process.exit(1);
}

export const pool = new Pool({
  connectionString: PG_CONNECTION_STRING,
  host: PG_CONNECTION_STRING ? undefined : PG_HOST,
  port: PG_CONNECTION_STRING ? undefined : (PG_PORT ? parseInt(PG_PORT, 10) : 5432),
  user: PG_CONNECTION_STRING ? undefined : PG_USER,
  password: PG_CONNECTION_STRING ? undefined : PG_PASSWORD,
  database: PG_CONNECTION_STRING ? undefined : PG_DATABASE,
  max: PG_CONNECTION_LIMIT ? parseInt(PG_CONNECTION_LIMIT, 10) : 10,
  idleTimeoutMillis: PG_IDLE_TIMEOUT ? parseInt(PG_IDLE_TIMEOUT, 10) : 30000,
  keepAlive: PG_ENABLE_KEEP_ALIVE !== 'false',
  keepAliveInitialDelayMillis: PG_KEEP_ALIVE_INITIAL_DELAY ? parseInt(PG_KEEP_ALIVE_INITIAL_DELAY, 10) : 0,
  ssl: parseSslConfig(PG_SSL),
});

export async function query(sql: string, params?: any[]) {
  const result = await pool.query(sql, params);
  return result.rows;
}

export async function execute(sql: string, params?: any[]) {
  const result = await pool.query(sql, params);
  return toExecutionResult(result);
}

export async function batchExecute(sql: string, paramsList: any[][], options: BatchExecuteOptions): Promise<BatchExecuteSummary> {
  const batches = chunk(paramsList, options.batchSize);
  const summary: BatchExecuteSummary = {
    totalRows: paramsList.length,
    batchSize: options.batchSize,
    batches: batches.length,
    transaction: options.transaction,
    affectedRows: 0,
    changedRows: 0,
    results: [],
  };

  const client = await pool.connect();
  let currentScope = createBatchScope();
  let failedRow: BatchExecuteRowResult | null = null;

  try {
    if (options.transaction === 'all') {
      await client.query('BEGIN');
    }

    for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
      const batch = batches[batchIndex];

      if (options.transaction === 'batch') {
        await client.query('BEGIN');
        currentScope = createBatchScope();
      }

      for (let rowIndex = 0; rowIndex < batch.length; rowIndex += 1) {
        if (options.transaction === 'each') {
          await client.query('BEGIN');
          currentScope = createBatchScope();
        }

        const globalRow = batchIndex * options.batchSize + rowIndex;
        const rowResult = await executeBatchRow(client, sql, batch[rowIndex], batchIndex, globalRow);

        if (options.transaction === 'none') {
          pushCommittedResults(summary, {
            results: [{ ...rowResult.rowResult, committed: true }],
            affectedRows: rowResult.executionResult.affectedRows,
            changedRows: rowResult.executionResult.changedRows,
          });
          continue;
        }

        currentScope.results.push(rowResult.rowResult);
        currentScope.affectedRows += rowResult.executionResult.affectedRows;
        currentScope.changedRows += rowResult.executionResult.changedRows;

        if (options.transaction === 'each') {
          await client.query('COMMIT');
          pushCommittedResults(summary, currentScope);
          currentScope = createBatchScope();
        }
      }

      if (options.transaction === 'batch') {
        await client.query('COMMIT');
        pushCommittedResults(summary, currentScope);
        currentScope = createBatchScope();
      }
    }

    if (options.transaction === 'all') {
      await client.query('COMMIT');
      pushCommittedResults(summary, currentScope);
    }

    return summary;
  } catch (error) {
    if (error instanceof BatchRowError) {
      failedRow = error.rowResult;
      error = error.cause;
    }

    if (options.transaction !== 'none') {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original batch execution error.
      }
    }

    if (currentScope.results.length > 0) {
      pushRolledBackResults(summary, currentScope);
    }

    if (failedRow) {
      summary.results.push(failedRow);
    }

    const message = error instanceof Error ? error.message : String(error);
    throw new BatchExecuteError(message, summary);
  } finally {
    client.release();
  }
}

export function escapeIdentifier(identifier: string) {
  return identifier
    .split('.')
    .map((part) => `"${part.replace(/"/g, '""')}"`)
    .join('.');
}

function parseSslConfig(value: string | undefined) {
  if (!value || value.toLowerCase() === 'false') {
    return undefined;
  }

  if (value.toLowerCase() === 'true') {
    return true;
  }

  if (value.toLowerCase() === 'no-verify') {
    return { rejectUnauthorized: false };
  }

  return undefined;
}

class BatchRowError extends Error {
  constructor(
    public readonly rowResult: BatchExecuteRowResult,
    cause: unknown,
  ) {
    super(rowResult.error ?? 'Batch row execution failed.');
    this.name = 'BatchRowError';
    this.cause = cause;
  }
}

type BatchScope = {
  results: BatchExecuteRowResult[];
  affectedRows: number;
  changedRows: number;
};

type BatchRowExecution = {
  rowResult: BatchExecuteRowResult;
  executionResult: ReturnType<typeof toExecutionResult>;
};

async function executeBatchRow(
  client: PoolClient,
  sql: string,
  params: any[],
  batchIndex: number,
  globalRow: number,
): Promise<BatchRowExecution> {
  try {
    const result = await client.query(sql, params);
    const executionResult = toExecutionResult(result);
    return {
      rowResult: {
        batch: batchIndex + 1,
        row: globalRow + 1,
        success: true,
        params,
        result: executionResult,
      },
      executionResult,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BatchRowError({
      batch: batchIndex + 1,
      row: globalRow + 1,
      success: false,
      params,
      committed: false,
      error: message,
    }, error);
  }
}

function toExecutionResult(result: QueryResult) {
  return {
    command: result.command,
    affectedRows: result.rowCount ?? 0,
    changedRows: result.command === 'UPDATE' ? result.rowCount ?? 0 : 0,
    rowCount: result.rowCount ?? 0,
    rows: result.rows,
  };
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];

  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }

  return chunks;
}

function createBatchScope(): BatchScope {
  return {
    results: [],
    affectedRows: 0,
    changedRows: 0,
  };
}

function pushCommittedResults(summary: BatchExecuteSummary, scope: BatchScope): void {
  summary.results.push(...scope.results.map((row) => ({ ...row, committed: true })));
  summary.affectedRows += scope.affectedRows;
  summary.changedRows += scope.changedRows;
}

function pushRolledBackResults(summary: BatchExecuteSummary, scope: BatchScope): void {
  summary.results.push(...scope.results.map((row) => ({ ...row, committed: false })));
}
