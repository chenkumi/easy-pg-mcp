# easy-pg-mcp

A lightweight [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that lets AI assistants inspect and query a PostgreSQL database through a safe, structured tool interface.

This project uses Node.js, TypeScript, the official MCP SDK, and [`pg`](https://www.npmjs.com/package/pg) / node-postgres. It runs over stdio, so it can be used directly by MCP clients such as Claude Desktop, Codex, and OpenCode.

## Features

- PostgreSQL connection pooling powered by node-postgres
- Read-only query tool for data retrieval
- Execute tools for data modification and optional advanced schema changes
- Batch execution and CSV import/export helpers
- Schema discovery tools for tables, views, indexes, and triggers
- Query plan inspection with `EXPLAIN`
- Current user and table grant inspection
- Optional policy hook and approval workflow

## Requirements

- Node.js 20 or newer
- npm
- A reachable PostgreSQL database

## Installation

Run the server directly with `npx`:

```bash
npx -y easy-pg-mcp
```

For local development after cloning the repository:

```bash
cd easy-pg-mcp
npm install
npm run build
```

## Configuration

Configure the server with environment variables. You can provide them through your MCP client configuration or by creating a local `.env` file.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PG_CONNECTION_STRING` | No | - | PostgreSQL connection string. When set, host/user/password/database fields are optional |
| `PG_HOST` | Yes* | - | PostgreSQL host name or IP address |
| `PG_PORT` | No | `5432` | PostgreSQL port |
| `PG_USER` | Yes* | - | PostgreSQL user name |
| `PG_PASSWORD` | Yes* | - | PostgreSQL password |
| `PG_DATABASE` | Yes* | - | Database name |
| `PG_CONNECTION_LIMIT` | No | `10` | Maximum number of active pool connections |
| `PG_IDLE_TIMEOUT` | No | `30000` | Idle connection timeout in milliseconds |
| `PG_ENABLE_KEEP_ALIVE` | No | `true` | Whether TCP keep-alive is enabled |
| `PG_KEEP_ALIVE_INITIAL_DELAY` | No | `0` | Initial TCP keep-alive delay in milliseconds |
| `PG_SSL` | No | - | Set `true` to enable SSL, or `no-verify` to disable certificate verification |
| `PG_READ_ONLY` | No | `false` | When `true`, write tools are not registered |
| `PG_MCP_MODE` | No | `readwrite` | Use `readonly` to disable write execution, or `advanced` to enable schema execution |
| `PG_MCP_ALLOW_TABLES` | No | - | Comma-separated table allowlist, such as `users,orders` |
| `PG_MCP_DENY_TABLES` | No | - | Comma-separated table denylist, such as `payments,secrets` |
| `PG_BATCH_MAX_SIZE` | No | `100` | Maximum number of parameter sets per internal batch for `pg_batch_execute` |
| `PG_LOG_PATH` | No | `logs` | Directory used for batch execution and CSV import log files |
| `PG_POLICY_HOOK` | No | - | HTTP POST URL for external accept/reject/approval policy decisions |
| `PG_APPROVAL_TTL_SECONDS` | No | `300` | Number of seconds a pending approval remains valid |

`*` Required unless `PG_CONNECTION_STRING` is set.

Example `.env`:

```env
PG_HOST=localhost
PG_PORT=5432
PG_USER=postgres
PG_PASSWORD=your_password
PG_DATABASE=your_database
```

## Usage

Configure your MCP client to launch the package through `npx`.

For local development, build the TypeScript source first:

```bash
npm run build
```

Start the MCP server:

```bash
npm start
```

The server communicates over stdio and is normally launched by an MCP client rather than run manually.

If you are unsure how a tool should be used, or an operation fails, call `pg_manual` first. It returns the built-in manual with safe usage rules, placeholder guidance, and SQL composition notes.

## Claude Desktop Example

```json
{
  "mcpServers": {
    "easy-pg-mcp": {
      "command": "npx",
      "args": ["-y", "easy-pg-mcp"],
      "env": {
        "PG_HOST": "localhost",
        "PG_PORT": "5432",
        "PG_USER": "YOUR USERNAME",
        "PG_PASSWORD": "YOUR PASSWORD",
        "PG_DATABASE": "YOUR DB NAME"
      }
    }
  }
}
```

Restart Claude Desktop after updating the configuration.

## Codex config.toml Example

```toml
[mcp_servers.easy-pg-mcp]
args = ["-y", "easy-pg-mcp"]
command = "npx"
enabled = true

[mcp_servers.easy-pg-mcp.env]
PG_HOST = "localhost"
PG_PORT = "5432"
PG_USER = "YOUR USERNAME"
PG_PASSWORD = "YOUR PASSWORD"
PG_DATABASE = "YOUR DB NAME"
```

## OpenCode opencode.jsonc Example

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "easy-pg-mcp": {
      "type": "local",
      "command": ["npx", "-y", "easy-pg-mcp"],
      "enabled": true,
      "environment": {
        "PG_HOST": "localhost",
        "PG_PORT": "5432",
        "PG_USER": "YOUR USERNAME",
        "PG_PASSWORD": "YOUR PASSWORD",
        "PG_DATABASE": "YOUR DB NAME"
      }
    }
  }
}
```

## Available Tools

| Tool | Description |
| --- | --- |
| `pg_manual` | Return the built-in manual. Use this first when you are unsure how to use PostgreSQL tools or need help diagnosing an operation error |
| `pg_query` | Execute a read-only SQL query, such as `SELECT` |
| `pg_execute` | Execute a data modification statement, such as `INSERT`, `UPDATE`, or `DELETE` |
| `pg_schema_execute` | Execute advanced schema statements, such as table, view, index, trigger, or function DDL. Only registered when `PG_MCP_MODE=advanced` |
| `pg_batch_execute` | Execute one data modification statement repeatedly with multiple parameter sets |
| `pg_import_csv` | Import a UTF-8 CSV file into a table using the header row as column names |
| `pg_export_csv` | Export all rows from a table to a UTF-8 CSV file |
| `explain_query` | Run `EXPLAIN` for a `SELECT` query |
| `list_tables` | List base tables in the current schema, including approximate row counts and comments |
| `list_views` | List views in the current schema |
| `describe_table` | Show column information for one or more tables |
| `describe_index` | Show indexes for a table |
| `list_triggers` | List triggers in the current schema |
| `get_current_privileges` | Show the current PostgreSQL user and table grants |
| `pg_run_approved_command` | Run a pending command after approval, only registered when `PG_POLICY_HOOK` is set |
| `pg_list_pending_approvals` | List pending approval requests, only registered when `PG_POLICY_HOOK` is set |
| `pg_cancel_approval` | Cancel a pending approval request, only registered when `PG_POLICY_HOOK` is set |

When `PG_READ_ONLY=true` or `PG_MCP_MODE=readonly`, `pg_execute`, `pg_schema_execute`, `pg_batch_execute`, and `pg_import_csv` are not registered.

When `PG_MCP_MODE=advanced`, `pg_schema_execute` is registered and can run approved single-statement DDL for tables, views, indexes, triggers, and functions.

## Parameter Syntax

node-postgres uses positional placeholders: `$1`, `$2`, `$3`, and so on. Do not use MySQL-style `?` placeholders.

Example `pg_execute` input:

```json
{
  "sql": "UPDATE users SET email = $1 WHERE id = $2",
  "params": ["new@example.com", 123]
}
```

Example `pg_batch_execute` input:

```json
{
  "sql": "INSERT INTO users (name, email) VALUES ($1, $2)",
  "paramsList": [
    ["Alice", "alice@example.com"],
    ["Bob", "bob@example.com"]
  ],
  "transaction": "all"
}
```

## Batch Execute

`pg_batch_execute` runs the same parameterized write statement with multiple parameter arrays. The `transaction` option controls transaction scope:

| Value | Behavior |
| --- | --- |
| `all` | Default. Wrap all rows in one transaction |
| `batch` | Wrap each internal batch in its own transaction |
| `each` | Wrap each parameter set in its own transaction |
| `none` | Do not start explicit transactions |

Detailed per-row execution results are written to a timestamped `.log` file under `PG_LOG_PATH`, which defaults to `logs/`. Log files older than seven days are cleaned up automatically when the server starts.

## SQL Policy

- `pg_query` allows only single-statement `SELECT`, `SHOW`, and `EXPLAIN` queries.
- `explain_query` accepts only a single `SELECT` statement and runs `EXPLAIN` for it.
- `pg_execute` allows only single-statement `INSERT`, `UPDATE`, and `DELETE` statements when write mode is enabled.
- `pg_schema_execute` is only available when `PG_MCP_MODE=advanced`. It allows single-statement DDL for `CREATE` / `ALTER` / `DROP` table, view, index, trigger, and function operations, plus `TRUNCATE`.
- `pg_batch_execute` and `pg_import_csv` use the same write policy as `pg_execute`.
- `pg_export_csv` checks table policy before exporting table data.
- Multi-statement SQL is rejected.
- `SELECT ... INTO` and locking reads are rejected for read-query tools.
- `PG_MCP_DENY_TABLES` rejects matching tables before `PG_MCP_ALLOW_TABLES` is evaluated.
- If `PG_MCP_ALLOW_TABLES` is set, every detected table must be included in the allowlist.

Table policy matching is best-effort and based on SQL parsing. PostgreSQL grants remain the final security boundary.

Some PostgreSQL DDL cannot always be mapped back to a table by static parsing, such as `DROP INDEX` or `DROP FUNCTION`. Use PostgreSQL grants and `PG_POLICY_HOOK` for stricter control in advanced mode.

## Policy Hook and Approvals

When `PG_POLICY_HOOK` is configured, the server posts each tool action to the hook after built-in policy checks pass and before the command runs. The hook must return one of:

```json
{ "status": "accept" }
```

```json
{ "status": "reject", "message": "Writes are blocked outside maintenance windows." }
```

```json
{ "status": "approval_required", "message": "User approval is required before updating users." }
```

For `approval_required`, the server stores the pending command in memory and returns an `approvalId`. The MCP host can later call `pg_run_approved_command` with that approval id. Pending approvals are one-time use and expire after `PG_APPROVAL_TTL_SECONDS`.

## Development

```bash
npm run build
npm run test
```

To run the integration tests against a real PostgreSQL database, create `.env`:

```env
TEST_HOST=localhost
TEST_PORT=5432
TEST_USERNAME=test_user
TEST_PASSWORD=test_password
TEST_DB=test_database
```

The tests create and drop temporary tables, a view, a function, and a trigger in `TEST_DB`. If the `TEST_*` variables are missing, integration tests are skipped.

## License

MIT. See [LICENSE.md](LICENSE.md).
