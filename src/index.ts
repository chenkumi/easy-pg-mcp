#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { isAdvancedMode, isPolicyHookEnabled, isReadOnlyMode } from './config.js';
import * as db from './db.js';
import { cleanupOldLogs } from './logs.js';
import { cancelApproval, listPendingApprovals, runApprovedCommand } from './approvalStore.js';
import {
  describeIndex,
  describeTable,
  explainQuery,
  getCurrentPrivileges,
  listTables,
  listTriggers,
  listViews,
  pgBatchExecute,
  pgExecute,
  pgExportCsv,
  pgImportCsv,
  pgSchemaExecute,
  pgQuery,
} from './toolHandlers.js';

const {
  PG_HOST,
  PG_PORT,
  PG_DATABASE,
} = process.env;

// Initialize MCP Server/mcp
const server = new McpServer({
  name: 'easy-pg-mcp',
  version: '1.0.1',
  description: `PostgreSQL Database: ${PG_HOST}:${PG_PORT ?? 5432}/${PG_DATABASE}`,
});

const manualText = readFileSync(fileURLToPath(new URL('../MANUAL.md', import.meta.url)), 'utf8');

// --- Register Tools ---

const transactionModeSchema = z.enum(['all', 'batch', 'each', 'none']);

server.registerTool(
  'pg_manual',
  {
    description: 'Return the PostgreSQL MCP manual. Use this first when you are unsure how to use pg_query, pg_execute, pg_batch_execute, or when an operation fails and you need the safe usage rules, placeholder rules, or SQL composition guidance.',
    inputSchema: z.object({}),
  },
  async () => ({
    content: [{ type: 'text', text: manualText }],
  })
);

server.registerTool(
  'pg_query',
  {
    description: 'Execute a read-only SQL query (e.g., SELECT). Use this for data retrieval.',
    inputSchema: z.object({
      sql: z.string().describe('The PostgreSQL query to execute.'),
    }),
  },
  async ({ sql }) => {
    const results = await pgQuery(sql);
    return {
      content: [{ type: 'text', text: JSON.stringify(results, null, 2) }],
    };
  }
);

if (!isReadOnlyMode()) {
  server.registerTool(
    'pg_execute',
    {
      description: 'Execute a data modification SQL statement (e.g., INSERT, UPDATE, DELETE). Use node-postgres placeholders: $1, $2, ... for params.',
      inputSchema: z.object({
        sql: z.string().describe('The PostgreSQL statement to execute. Use $1, $2, ... placeholders instead of ?.'),
        params: z.array(z.any()).optional().describe('Optional parameters for the statement, bound to $1, $2, ... in order.'),
      }),
    },
    async ({ sql, params }) => {
      const result = await pgExecute(sql, params);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.registerTool(
    'pg_batch_execute',
    {
      description: 'Execute one data modification SQL statement repeatedly with multiple parameter sets. Use node-postgres placeholders: $1, $2, ... for params.',
      inputSchema: z.object({
        sql: z.string().describe('The parameterized PostgreSQL statement to execute for each params entry. Use $1, $2, ... placeholders instead of ?.'),
        paramsList: z.array(z.array(z.any())).min(1).describe('A list of parameter arrays. Each item is bound to $1, $2, ... for the same SQL statement.'),
        transaction: transactionModeSchema.optional().default('all').describe('Transaction scope: all, batch, each, or none.'),
      }),
    },
    async ({ sql, paramsList, transaction }) => {
      const result = await pgBatchExecute(sql, paramsList, transaction);

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.registerTool(
    'pg_import_csv',
    {
      description: 'Import a UTF-8 CSV file into a table using the header row as column names.',
      inputSchema: z.object({
        tableName: z.string().min(1).describe('The target table name.'),
        filePath: z.string().min(1).describe('Path to a UTF-8 CSV file. The first row must contain column names.'),
        transaction: transactionModeSchema.optional().default('all').describe('Transaction scope: all, batch, each, or none.'),
      }),
    },
    async ({ tableName, filePath, transaction }) => {
      const result = await pgImportCsv(tableName, filePath, transaction);

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );
}

if (isAdvancedMode()) {
  server.registerTool(
    'pg_schema_execute',
    {
      description: 'Execute an advanced PostgreSQL schema statement such as CREATE/ALTER/DROP table, view, index, trigger, or function. Requires PG_MCP_MODE=advanced.',
      inputSchema: z.object({
        sql: z.string().describe('The single PostgreSQL schema statement to execute. Parameters are not supported for schema execution.'),
      }),
    },
    async ({ sql }) => {
      const result = await pgSchemaExecute(sql);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );
}

if (isPolicyHookEnabled()) {
  server.registerTool(
    'pg_run_approved_command',
    {
      description: 'Run a pending command after the host has obtained user approval.',
      inputSchema: z.object({
        approvalId: z.string().min(1).describe('The approval id returned by an approval_required response.'),
      }),
    },
    async ({ approvalId }) => {
      const result = await runApprovedCommand(approvalId);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.registerTool(
    'pg_list_pending_approvals',
    {
      description: 'List pending commands waiting for approval.',
      inputSchema: z.object({}),
    },
    async () => {
      const result = listPendingApprovals();
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.registerTool(
    'pg_cancel_approval',
    {
      description: 'Cancel a pending approval request.',
      inputSchema: z.object({
        approvalId: z.string().min(1).describe('The approval id to cancel.'),
      }),
    },
    async ({ approvalId }) => {
      const result = cancelApproval(approvalId);
      return {
        content: [{ type: 'text', text: JSON.stringify({ cancelled: true, approval: result }, null, 2) }],
      };
    }
  );
}

server.registerTool(
  'pg_export_csv',
  {
    description: 'Export all rows from a table to a UTF-8 CSV file.',
    inputSchema: z.object({
      tableName: z.string().min(1).describe('The source table name.'),
      filePath: z.string().min(1).describe('Path where the UTF-8 CSV file should be written.'),
    }),
  },
  async ({ tableName, filePath }) => {
    const result = await pgExportCsv(tableName, filePath);

    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  }
);

server.registerTool(
  'explain_query',
  {
    description: 'Run EXPLAIN on a SQL query to analyze its execution plan and performance.',
    inputSchema: z.object({
      sql: z.string().describe('The SQL query to explain.'),
    }),
  },
  async ({ sql }) => {
    const results = await explainQuery(sql);
    return {
      content: [{ type: 'text', text: JSON.stringify(results, null, 2) }],
    };
  }
);

server.registerTool(
  'list_tables',
  {
    description: 'List all base tables in the current database with row counts and comments.',
    inputSchema: z.object({}),
  },
  async () => {
    const filteredResults = await listTables();
    return {
      content: [{ type: 'text', text: JSON.stringify(filteredResults, null, 2) }],
    };
  }
);

server.registerTool(
  'list_views',
  {
    description: 'List all views in the current database.',
    inputSchema: z.object({}),
  },
  async () => {
    const filteredResults = await listViews();
    return {
      content: [{ type: 'text', text: JSON.stringify(filteredResults, null, 2) }],
    };
  }
);

server.registerTool(
  'describe_table',
  {
    description: 'Show the schema/structure of one or more specific tables.',
    inputSchema: z.object({
      tables: z.array(z.string()).describe('The names of the tables to describe.'),
    }),
  },
  async ({ tables }) => {
    const results = await describeTable(tables);
    return {
      content: [{ type: 'text', text: JSON.stringify(results, null, 2) }],
    };
  }
);

server.registerTool(
  'describe_index',
  {
    description: 'Show indexes for a specific table.',
    inputSchema: z.object({
      table: z.string().describe('The name of the table to show indexes for.'),
    }),
  },
  async ({ table }) => {
    const results = await describeIndex(table);
    return {
      content: [{ type: 'text', text: JSON.stringify(results, null, 2) }],
    };
  }
);

server.registerTool(
  'list_triggers',
  {
    description: 'List all triggers in the current database.',
    inputSchema: z.object({}),
  },
  async () => {
    const filteredResults = await listTriggers();
    return {
      content: [{ type: 'text', text: JSON.stringify(filteredResults, null, 2) }],
    };
  }
);

server.registerTool(
  'get_current_privileges',
  {
    description: 'Check the permissions and grants of the current database user. Useful for debugging access issues.',
    inputSchema: z.object({}),
  },
  async () => {
    const result = await getCurrentPrivileges();
    return {
      content: [{
        type: 'text',
        text: JSON.stringify(result, null, 2)
      }],
    };
  }
);

// Start server
async function main() {
  await cleanupOldLogs();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('PostgreSQL MCP Server running on stdio');
}

main().catch((error) => {
  console.error('Fatal error in main():', error);
  process.exit(1);
});
