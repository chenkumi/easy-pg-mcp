# easy-pg-mcp Manual

`easy-pg-mcp` 是一個用來操作 PostgreSQL 的 MCP server，提供查詢、寫入、批次執行、CSV 匯入，以及 schema / 權限檢查工具。

## Overview

適合用在：
- PostgreSQL 資料查詢
- 參數化寫入
- `RETURNING` 型流程
- 需要 CTE、複雜 join、聚合查詢的場景

不適合用在：
- 多語句 SQL
- 直接字串拼接參數
- 過度依賴隱式型別轉換

## When to Consult This Manual

如果你遇到以下情況，先看這份手冊：
- 不確定 `pg_query`、`pg_execute`、`pg_batch_execute` 要怎麼用
- SQL 被拒絕或回傳錯誤
- 不確定 `$1, $2, ...` 參數要怎麼綁定
- 不確定哪些 SQL 寫法是安全且允許的
- 不確定應該先查 schema 還是直接執行

## Modes

- `readonly`: 只提供讀取相關工具
- `readwrite`: 預設模式，允許一般讀寫，但不包含 DDL
- `advanced`: 允許 schema / DDL 類工具

## Tools

- `pg_query`: 讀取資料
- `pg_execute`: 執行單一寫入或變更 SQL
- `pg_batch_execute`: 以多組參數批次執行同一段 SQL
- `pg_import_csv`: 匯入 UTF-8 CSV
- `pg_export_csv`: 匯出表格為 UTF-8 CSV
- `pg_schema_execute`: 執行 schema / DDL 變更，僅 advanced 模式可用
- `pg_list_pending_approvals`: 列出待審核命令
- `pg_run_approved_command`: 執行已核准命令
- `pg_cancel_approval`: 取消審核
- `explain_query`: 檢查 query plan
- `list_tables`, `list_views`, `describe_table`, `describe_index`, `list_triggers`
- `get_current_privileges`

## Execute Usage

`pg_execute` 應使用 PostgreSQL placeholder：
- `"$1", "$2", "$3"...`

規則：
- SQL 只描述結構
- 值由 `params` 陣列提供
- `$n` 與參數順序必須完全對應
- 不要用 `?`
- 不要把使用者輸入直接插入 SQL 字串

`pg_batch_execute` 適合：
- 同一個 SQL 搭配多組參數重複執行
- 大量資料寫入

參數寫法補充：
- SQL 內使用 `$1`, `$2`, ... 代表參數位置
- `params` 陣列的第 1 個值會綁定到 `$1`
- `params` 陣列的第 2 個值會綁定到 `$2`
- 依此類推，順序必須完全一致

## SQL Algebra / Composition Rules

PostgreSQL 查詢組裝可視為一個由上而下的代數式：

1. 先定義中間結果：`WITH`
2. 選擇欄位：`SELECT`
3. 指定資料來源：`FROM`
4. 關聯資料：`JOIN ... ON`
5. 篩選資料：`WHERE`
6. 聚合：`GROUP BY`
7. 聚合後篩選：`HAVING`
8. 排序：`ORDER BY`
9. 限制筆數：`LIMIT` / `OFFSET`

PostgreSQL 常用特性：
- `RETURNING`：寫入後直接取回欄位
- `::type`：明確型別轉換
- CTE：提升複雜查詢可讀性
- 參數化日期區間查詢：搭配 `$1`, `$2`

值與型別的規則：
- 值優先用參數
- 型別轉換要明確
- 時區與日期欄位要一致處理

## Safety Rules

- 不支援 multi-statement
- 不要把使用者輸入直接嵌入 SQL
- schema execute 不支援參數化
- 某些 DDL 解析與授權限制需特別注意

## Examples

- 參數化查詢：
  - `SELECT * FROM users WHERE id = $1`
- 寫入後取回 id：
  - `INSERT INTO users (name) VALUES ($1) RETURNING id`
- CTE：
  - `WITH recent_orders AS (...) SELECT * FROM recent_orders`
- 聚合：
  - `SELECT status, COUNT(*) FROM orders GROUP BY status`
- 日期區間查詢：
  - `SELECT * FROM logs WHERE created_at >= $1 AND created_at < $2`

## Troubleshooting

- 如果參數沒生效，先檢查 `$n` 與 `params` 順序
- 如果欄位型別不對，補上 `::type`
- 如果查詢太複雜，先改寫成 `WITH`
- 如果執行失敗，先用 `describe_table` 確認 schema
