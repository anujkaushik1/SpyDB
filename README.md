# SpyDB

A fast, lightweight desktop client for Postgres, DynamoDB, ClickHouse, MongoDB and Redis, and for data files (CSV, Excel, Parquet, JSON and DuckDB), on macOS, Ubuntu and Windows. It is built with Go ([Wails v3](https://v3.wails.io/)) and React. The Mac app is 99 MB; DuckDB, which runs the Files workspace, is most of that.

![SpyDB with a Postgres database open: the tables in the sidebar and the customers table in the grid](docs/images/spydb.png)

## Install or update

The same commands install SpyDB the first time and update it later; saved connections and queries are kept. Each [release](https://github.com/anujkaushik1/SpyDB/releases/latest) has the files for all three.

**Mac** (Apple silicon, macOS 12 or newer). Paste in Terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/anujkaushik1/SpyDB/main/install-mac.sh | sh
```

(Downloaded with a browser instead, the first open needs System Settings → Privacy & Security → Open Anyway.)

**Ubuntu** (22.04 or newer). Paste in Terminal:

```sh
wget -qO- https://raw.githubusercontent.com/anujkaushik1/SpyDB/main/install-ubuntu.sh | sh
```

Or download the `.deb` from the release page and double-click it.

**Windows** (10 or 11, 64-bit Intel/AMD). Paste in PowerShell:

```powershell
irm https://raw.githubusercontent.com/anujkaushik1/SpyDB/main/install-windows.ps1 | iex
```

It installs for your user only, no administrator needed. (Downloaded with a browser instead, the first open shows "Windows protected your PC": click More info → Run anyway.)

SpyDB checks for updates at launch, every five minutes while open, and when it reconnects or returns to the foreground at least a minute after the last check. The update dialog appears over any screen, including a full-screen diagram. **Later** dismisses an optional release for this session. A required update still appears if that release becomes mandatory. To require an update, raise the platform's minimum in [`updates.json`](updates.json).

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/images/privacy.png" alt="SpyDB connects your computer directly to your database. There is no SpyDB server, no account and no tracking."></td>
    <td width="50%"><img src="docs/images/nearby.png" alt="A query from a teammate on the same network, in a card with Open in new tab and Decline"></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/analytics.png" alt="The Analytics view of a table: reads, writes, dead rows and cache hits, and the index to add"></td>
    <td width="50%"><img src="docs/images/er-diagram.png" alt="The ER diagram of a schema: its tables, columns and foreign keys"></td>
  </tr>
</table>

## Features

- **Connect** from a form or a pasted `postgres://` URL. Test first. A connection that works is kept in the sidebar by itself (name it if you like); the same server, login and database is one entry. Errors are in plain language ("Nothing is accepting connections on localhost:5433").
- **SSL and SSH tunnel.** Pick the SSL mode (Prefer, Require, Verify CA, Verify full or Off) and, if your server needs them, a CA certificate and a client certificate and key; a pasted URL's `sslmode`, `sslrootcert`, `sslcert` and `sslkey` fill them in. Turn on **SSH tunnel** for a database that only a server you can SSH into can reach: a password, a key file, your `~/.ssh` keys or the SSH agent. Cancel and the Active connections list go through the tunnel too, and SpyDB signs in to the SSH server again by itself after a lost connection. SpyDB keeps a new SSH host key only after the sign-in works, shows it to you once, and refuses a changed key.
- **Switch** databases or saved connections from the top of the sidebar. Each connection keeps its own tabs.
- **New table** from the sidebar's + button: columns with types, NOT NULL, defaults, the key, uniques, checks and identities; foreign keys to other tables with on delete / on update; uniques over several columns; row checks; a comment. The form is on the left and the SQL on the right, in step both ways: change the form and the SQL follows; edit the SQL (with highlighting and autocomplete) and the form follows, or the footer says what is wrong and on which line. Create table runs it in one transaction.
- **Browse** every schema's tables and views with approximate row counts. Filter by name, or press ⌘P / Ctrl+P to jump to any table.
- **Table tabs:** 100 rows per page, sort by any column, filters (equals, contains, in, >, is null and 7 more; Apply reads the rows again every time), jump to a page, or write SQL right on the table with `</>`. Columns are as wide as their values (up to a point: drag or double-click an edge for more), never spread across the pane. **Columns** (in the filter bar, or a column header's right-click menu) draws only the columns you pick; the rows still carry every value, so edits and deletes check whole rows as before. An `in` or `not in` filter takes its values separated by commas (`3, 5, 7`; put a value in double quotes when it has a comma in it), and a column of values pasted from a spreadsheet becomes that list by itself.
- **Query tabs** (⌘T / Ctrl+T, or the + after the last tab):
  - Run everything, the selection, or the statement at the cursor (⌘⇧↵).
  - Several statements can run at once, each with its own result.
  - Autocomplete knows your tables and columns. You can cancel a running query, and errors point at the exact spot in your SQL.
  - All query tabs share one session, so `SET`, `BEGIN … COMMIT` and temp tables carry over.
- **Edit in place:**
  - Works on table rows, and on the results of any plain single-table `SELECT`, even when the primary key isn't selected or the table has none.
  - Saves are checked: one transaction, each row must still hold the values you saw, and the save runs with your session's role and settings.
  - Results that can't map a cell to exactly one row (joins, `GROUP BY`, views…) are read-only, with the reason shown.
- **JSON:** an editor for `json`/`jsonb` cells that keeps big numbers exact, and View as JSON to read or edit whole rows.
- **Copy** rows as JSON, CSV, tab-separated text or Markdown.
- **Export** query results, filtered rows or whole tables to CSV or Excel, streamed straight to the file.
- **Import** a CSV or Excel file into an existing table (columns matched by name) or as a new table (names, types and a primary key suggested from the file). It loads with `COPY` in one transaction: every row goes in, or none does, and a bad row is named ("Row 2, column balance: …").
- **UPDATE shows what it changed:** SpyDB adds `RETURNING *` when that's safe, and the returned rows are editable once committed.
- **Saved queries** in a left rail, shared by all connections.
- **Active connections:** everyone connected to the server, with their state and current or last query.
- **Few connections to your server.** At rest, SpyDB holds one connection to a Postgres database: the session that the query tabs share. While tabs and the sidebar load, SpyDB uses at most three more, and each closes after a minute without use. A tab that comes back at start reads its rows only when you first open it.
- **Monitor** (the chart button at the bottom of the sidebar): connections, transactions per second, cache hit rate, the longest query, lock waits and size, with graphs over 5 minutes to 1 hour; the queries that take the most time (from `pg_stat_statements`, with how to turn it on); the sessions now, with who blocks whom, Cancel query and End session; the tables with the most full reads and dead rows. It reads only while its tab is on screen, in a read-only transaction.
- **Analytics for each table** (Rows | Analytics at the top right of a table tab): how many reads (through an index or full) and rows written (inserted, updated, deleted), live and dead rows, size, cache hit and the last VACUUM and ANALYZE, with live graphs of rows and reads per second while the view is open; how often each index is used; and the queries that touch the table, as Most run, Heaviest and Slowest, split into reads and writes (from `pg_stat_statements`, with how to turn it on). Hints point at dead rows, full reads, unused indexes and old statistics. When most reads go through the whole table, the hint suggests an index, with a **Copy** button for its `CREATE INDEX CONCURRENTLY`: SpyDB reads the columns that the table's queries compare in `WHERE` and `JOIN … ON` (equality columns first, then one range column), and skips columns that an index already starts with. Without `pg_stat_statements`, it suggests an index for a foreign key that has none. A partitioned table adds up its partitions. It reads in a read-only transaction.
- **ER diagram** (the diagram button above the tables, or right-click a schema): the schema's tables and views with their columns and keys, and a line for each foreign key in crow's foot notation. It opens in full view, over the whole window; the arrows button at the top right (or Esc) brings the sidebar and the tabs back. Pinch on a trackpad or use ⌘/Ctrl + scroll to zoom around the pointer. The layout puts each table right of the tables it points at, with lanes between the tables for long lines. Point at a table to light up its links (the other tables stay as they are), search for a table (the others fade), choose the detail (every column, the keys, the names), drag a table to move it, and double-click a table to open it. Export saves a PNG or an SVG. Right-click a table in the sidebar for **Show in ER diagram**.

### DynamoDB

- **Sign in** with an AWS profile from `~/.aws` (keys, SSO or browser sign-in), or type an access key and secret key, which you can save on your computer for next time.
- **Tables:** 50 items at a time with Load more, or Load all to read on to the end with the counts climbing (Stop any time; it asks first before walking a big table without a key), sort the loaded items by any column, and filters that use a table or index key when they can (it says which) instead of reading every item.
- **Edit in place:** type in a cell, or edit an item as JSON, where adding a key adds the field (a new column) and deleting one removes it; ✕ in a cell removes a field. Fields keep their DynamoDB type (a number stays a number; sets stay sets). Saves are checked like Postgres's: every item must still hold what you saw, and several items save in one transaction, all or none.
- **Delete** items from the right-click menu, after a confirmation.
- **PartiQL** (DynamoDB's SQL): `</>` in a table tab, or ⌘T / Ctrl+T for a PartiQL tab. `SELECT` reads 50 items at a time (Load more, or Load all to the end) and says how many were read for the items shown; its results from one table are editable; `INSERT`, `UPDATE` and `DELETE` work too.

### ClickHouse

- **Connect** over ClickHouse's HTTP interface (port 8123, or 8443 with HTTPS for ClickHouse Cloud). Test first; a connection that works is kept in the sidebar by itself. Switch between databases on the server from the top of the sidebar.
- **HTTPS and SSH tunnel.** With HTTPS, choose a CA certificate, a client certificate and key, or **Don't check the certificate** for a self-signed one. Turn on **SSH tunnel** to reach the server through an SSH server, as for Postgres; a cancelled query's `KILL QUERY` goes through the tunnel too.
- **Browse** every database's tables, views, materialized views and dictionaries with their engines and row counts; Table details shows the engine, the sorting, primary and partition keys, each column's default and comment, and the full `SHOW CREATE TABLE`.
- **Table tabs** work as Postgres's: 100 rows a page, sort, the same filters (each value is read as the column's own type, strictly: `200` won't go into an `Int8`), rows loading on as you scroll, find, copy, export to CSV or Excel.
- **Edit in place:** cells save as `ALTER TABLE … UPDATE` mutations and deletes as lightweight `DELETE FROM`, each waited for. A row is found again by its sorting key, or by every one of its values when the table has none (`ORDER BY tuple()`, Memory); it must still hold what you saw and be the only row with that key, or nothing happens. Key columns, MATERIALIZED, ALIAS and JSON columns can't be changed (ClickHouse can't update them); views, Log tables and the like are read-only, with the reason shown.
- **Analytics for each table** (Rows | Analytics in a table tab), from `system.query_log` over the last hour, day, week or 30 days: read and write queries, failed queries, a timeline, and the queries that use the table as Most run, Heaviest and Slowest; with rows, size on disk, parts, mutations still to run and the columns by size.
- **Query tabs:** statements split on `;` and run one by one in one session, so `SET` and `USE` carry over; errors point at the spot; Cancel kills the query on the server; results page 1,000 rows at a time; a query with its own `FORMAT` shows its output as text.

### MongoDB

- **Connect** with a connection string (`mongodb://` or `mongodb+srv://`, as Atlas gives it) or host, port, user, password and auth database, with TLS for hosted servers. Test first; a connection that works is kept in the sidebar by itself (name it if you like), one entry per server, user and database.
- **Browse** a database's collections with about how many documents each holds (from the server's metadata: nothing is scanned). Switch to another database or saved connection from the top of the sidebar; each database keeps its own tabs. ⌘P / Ctrl+P jumps to a collection.
- **Collection tabs:** 50 documents at a time, the next ones loading as you scroll; `_id` first and then fields in the order they appear; sort by any field; filters (equals, contains, >, in / not in, exists and more) that type your value like the field (an ObjectId, a number, a date); Columns; find with ⌘F / Ctrl+F.
- **Edit in place:** type in a cell, paste into a range, Set to NULL, or edit one or several documents as JSON (adding a key adds the field, as a new column; deleting one removes it), ✕ in a cell to remove a field. Fields keep their type: a long stays a long, a decimal a decimal, a date a date, and the untouched parts of an object keep theirs. Only the fields you changed are written.
- **Delete** one document, several picked, or all of them (type the count to confirm), from the right-click menu.
- **Safe saves and deletes:** a document is found by its exact `_id` (the int 1 and the text "1" are two documents), in the database and collection it was read from, over the same connection. A save goes through only while each changed field is still exactly what you loaded, type included; a delete only while the whole document is. Each write must match exactly one document. On a replica set or cluster everything is checked and written in one transaction; a single server checks every document first, and if one changes in the moment before its write, the message names the documents already written.
- **Compare:** right-click a collection tab → Compare, the same collection on both sides (or another on either side), each with its own filters, edits and deletes; a side left stale by the other side's save is refused.
- **Queries:** `</>` in a collection tab, or ⌘T / Ctrl+T for a query tab, in mongosh's syntax: `db.orders.find({status: "PAID"}).sort({_id: -1})`, `aggregate`, `countDocuments`, `distinct`, `insertOne` / `insertMany`, `updateOne` / `updateMany`, `replaceOne`, `deleteOne` / `deleteMany`, with `ObjectId(…)`, `ISODate(…)`, `NumberLong(…)` and the like. Results come 50 at a time; `find` results are editable. Esc cancels.
- **Export** filtered documents or a whole collection to CSV or Excel.

### Redis

- **Connect** with host, port, user, password and database number, directly or through an SSH tunnel (a password, a key file, your `~/.ssh` keys or the SSH agent). SpyDB keeps a new SSH host key only after the sign-in works, and shows it to you once.
- **Browse** the keys as a tree split on `:`. SpyDB reads them with `SCAN`, never `KEYS`, so a big database does not stop. Search the keys, and pick the database at the top of the sidebar.
- **Edit every type:** strings (JSON shown indented; binary values read-only), hashes, lists, sets, sorted sets and streams. Add, change and delete fields, items and members. Each change is refused if the value changed after you read it. Set or remove an expiry, rename a key (`RENAMENX`, so it never overwrites a key), make a new key, delete one key or several.
- **Console:** type any Redis command. SpyDB asks first before `KEYS`, `FLUSHDB` and the like, and refuses commands that would hang or change its own connection.
- **Monitor:** memory, commands per second, hit rate, clients and keys; the commands that take the most time (without the Monitor's own reads); the slow log; the clients, with End client.

### Files (CSV, Excel, Parquet, JSON and DuckDB)

Open data files and work on them with SQL. [DuckDB](https://duckdb.org/) runs inside SpyDB: no server, nothing to install.

- **Open** files from the Files screen (the rail's **Fi**), from Add files in the sidebar, or with **Open with SpyDB**: right-click a file in Finder, the Ubuntu file manager or File Explorer. SpyDB is in the Open with list for CSV, TSV, Excel (`.xlsx`), Parquet, JSON, JSON Lines and DuckDB files. It never makes itself a file's default program.
- **Each file becomes a table** in one workspace, so you can join a CSV with an Excel sheet in one query. Each Excel sheet becomes a table of its own. A file up to 256 MB (32 MB compressed) is copied in, so you can edit it at once. A bigger file is read from disk, read-only; right-click it → Import as table to edit it.
- **Column names that need no quotes:** a header such as `CUSTOMER ID` becomes `customer_id`, and SpyDB tells you which names it changed. The file itself does not change. If you write a column in single quotes (`ORDER BY 'name'`), SpyDB tells you that single quotes make text, not a column.
- **Search this Mac / PC:** press ⌘P / Ctrl+P on the Files screen and type part of a file name. SpyDB finds data files anywhere on the computer and opens the one you pick. On a Mac, it uses Spotlight. On Ubuntu and Windows, it makes its own list of data files in the background (it skips system and hidden folders), so each search takes milliseconds.
- **Edit** in table tabs, and in the results of a plain `SELECT` from one table (`SELECT * FROM clients WHERE code > 1`), as with Postgres. Joins, `GROUP BY`, `DISTINCT` and calculated columns stay read-only, with the reason shown.
- **Save to disk:** in a workspace in memory, ⌘S / Ctrl+S saves a table tab's edits to the file the table came from, without asking (CSV, Parquet, or an Excel workbook with one sheet). Edits in a query result go into the table, and then SpyDB asks for a different file for the query's rows; the original file does not change. The Save button at the bottom of the sidebar saves the rows on screen (a query result or a table) as CSV or Excel, or the whole workspace as a DuckDB database.
- **DuckDB databases:** open a `.duckdb` file, or make a new one. Its tables keep every change. **Save as DuckDB database** puts a workspace in memory into a file. SpyDB does not let you open a database over a workspace with unsaved tables.
- **Recent files** are listed on the Files screen. A CSV that is not UTF-8 is read as Latin-1, with a note.

### Your data stays on your computer

SpyDB has no server and no account. It talks only to the databases you connect to. Saved connections (passwords included, for Postgres, ClickHouse, MongoDB and Redis), the connections to open again at the next start (`open.json`, with their passwords), saved queries, saved AWS access keys, each server's colour and Production mark (`marks.json`), Nearby's ID, certificate and receive switch (`share.json`), recent files and the app's log (`spydb.log`) live in one folder on your computer, readable only by your user: `~/Library/Application Support/SpyDB` on a Mac, `~/.config/SpyDB` on Ubuntu, `%AppData%\SpyDB` on Windows. Nothing is sent anywhere else, except a query you send with Nearby to someone on your own network, and SpyDB never writes to `~/.aws`. Files you open stay where they are: SpyDB writes a file only when you save to it.

### All of them together

- **One connect screen:** the left sidebar lists every saved connection under its database's heading (PostgreSQL, DynamoDB's AWS profiles, ClickHouse, MongoDB, Redis), each with its logo. Click one to see it in its form, double-click to connect.
- **The left rail** has a button per database, lit in its colour when that's the one on screen, with a dot on each that's connected (green, or the server's colour).
- **Colour and Production per server:** in the connect form, or with the dot button at the bottom of the sidebar while connected, give a server a colour and mark it Production. The colour shows on the rail's dot, as a line over the tabs and on the saved connection; Production adds a red badge on the title bar, the tabs and the sidebar. A mark belongs to the server (host and port, or the AWS profile), so it covers every database and saved connection on it. Marks are kept in `marks.json` in the settings folder.
- **A check before a dangerous query:** in Postgres, ClickHouse and Files, an `UPDATE` or `DELETE` with no `WHERE` (or `WHERE true`, `WHERE 1`), a `TRUNCATE` or a `DROP` asks before it runs, with the row count first: "This changes all 2,40,000 rows". SpyDB counts the table read-only and stops after 3 seconds; a bigger table gets the database's estimate ("~2,40,000"). Cancel has the focus, so Enter and Esc keep your data. On a server marked Production, you must type the table's name before **Run anyway** turns on.
- **Recent filters** work in PostgreSQL, ClickHouse, Files, DynamoDB and MongoDB. Focus the filter value or click the clock. Type part of a field name or value to narrow the list. Click a suggestion or use ↑ / ↓ and Enter to restore that row’s field, operator and value. Press Enter again or click **Apply** to run. SpyDB saves up to 20 conditions per table or collection locally, including the values, with up to 200 across connections. In-memory Files history lasts only for the current window. **Clear history** removes suggestions for the current table on this connection.
- **Nearby: send a query to someone on the same network.** Click **Send** in a query tab (Postgres, ClickHouse or Files) and pick the people with SpyDB open on the same Wi-Fi or office network; add a note if you like. They get a card in the corner with your name, the query and the note: **Open in new tab** puts it in a new query tab, and nothing runs by itself; **Decline** drops it. You see each answer as it comes. Names come from the computer (your full name and the computer's name). The Nearby button at the bottom of the rail lists the people found, shows your address, and has a switch to stop receiving queries (others then don't see you; you can still send). SpyDB finds others with mDNS (as printers are found) and talks to them over TLS on port 47800 (or the next free one), only with addresses of local networks. SpyDB checks which address answers and marks unreachable computers. When both copies support alternate addresses, SpyDB checks them before sending the query once. **Retry failed** retries only failed recipients still listed. On networks that block mDNS, add someone by their address. Windows may ask once to let SpyDB use the network.
- **Opens where you left off:** quit SpyDB (or restart, update or reinstall it) and it connects again to every database that was open, shows the one that was on screen, and brings back its tabs. A database you disconnected stays disconnected. When one can't connect (a server down, a VPN off), SpyDB says why and tries again at the next start. A second window (New window) and a window opened for a file start without them.
- **Switch without disconnecting:** each database stays connected, with its tabs as you left them, while you use another. Postgres, DynamoDB, ClickHouse, MongoDB, Redis and Files are separate parts of the app that share only the grid, tabs and dialogs: nothing one does reaches another.
- **Keyboard shortcuts:** the ⋯ menu → Keyboard shortcuts (⌘, / Ctrl+,) lists every action with its keys. Click a key and press a new one (for example ⌘P → ⌘K). SpyDB warns you when another action has that key, and refuses system keys such as ⌘C and ⌘Q. ⌘W / Ctrl+W closes the active tab and asks first when it has unsaved edits.
- **Themes:** the palette button at the bottom of the rail lists 81: SpyDB Dark and Light, VS Code's own (Dark+, Light+, Monokai, Solarized…), the most used VS Code themes (One Dark Pro, Dracula, GitHub, Catppuccin, Tokyo Night, Nord, Gruvbox, Material…) and Beekeeper Studio's. Type to search, ↑ ↓ to see each one at once, Enter to keep it. Every theme is checked to keep text and values readable.
- **Compare:** right-click a table (or collection) tab → Compare puts it on both sides of a new tab. Pick another table on either side; each side has its own filters, pages, edits, deletes and SQL, and touches only its own table. Drag the divider (or focus it and use ← →; double-click for half and half).
- **Zoom:** pinch on a Mac trackpad to magnify the window around your fingers, as in Safari; ⌘+ / ⌘- / ⌘0 (Ctrl on Linux and Windows) too.
- **Rows** are picked by clicking their numbers on the left (⌘ / Ctrl adds one, Shift a run of them); clicks on cells, with any key held, pick cells. The arrow keys, Tab and cell ranges follow the columns in the order shown (a filter's or a pinned column first).
- **Cell ranges:** drag down (or across) cells, Shift-click, or Shift+arrows to pick a block. ⌘C / Ctrl+C copies it as tab-separated lines, a paste fills it (one value into every cell, or several lines cell by cell), and Backspace sets every cell to NULL (one cell too, or right-click it → Set to NULL); all as unsaved edits you save with ⌘S / Ctrl+S, and only those cells change.
- **Scroll on** and the next rows load by themselves (↓ on the last row does it too); a filter's column moves to the front; a read that takes long has a Cancel button beside Apply.
- **Find** in the rows with ⌘F / Ctrl+F: it matches cell text and column names, Enter goes to the next match, and the grid scrolls there, sideways too.
- **Tabs** can be dragged into another order, and the bar scrolls to the tab you open or pick.
- **File actions:** the More button (⋯) above the palette button has them, and so does the File menu on a Mac.
  - **New window** (⇧⌘N / Ctrl+Shift+N) opens another SpyDB, with connections of its own (it starts with none open).
  - **Import SQL file…** (⌘O / Ctrl+O) opens a `.sql` file (UTF-8, up to 20 MB) in a new query tab, named after the file. In DynamoDB, it opens a PartiQL tab.
  - **Copy connection string** copies the URL of the connection on screen: `postgresql://user@host:5432/db?sslmode=prefer` for Postgres (paste it in Import from URL to get the same connection), `http://user@host:8123/?database=db` for ClickHouse. When the connection has a password, a second item copies the URL with the password in it. DynamoDB signs in with a profile or keys, so it has no connection string.

## Benchmarks vs Beekeeper Studio

Measured on 9 Nov 2026 against Beekeeper Studio 5.2.12 (Electron 31, Node 20). Setup: Apple M4 (10 cores, 16 GB), macOS 26.5.1, local Postgres 15.15, a 1M-row table among 257 tables.

**How:** each app's real database code ran the same jobs:
- SpyDB: its `DBService` methods.
- Beekeeper: its own bundled database process (`dist/utility.js`), run on its own Electron binary and sent the same requests its window sends.

Times are medians of 7 runs after a warm-up, and include handing the data to the window (JSON for SpyDB, Electron's structured clone for Beekeeper). Drawing the grid on screen isn't measured. App figures come from launching each app 3 times in the background.

### The apps

Lower is better in every row.

| | SpyDB | Beekeeper | Better |
|---|---:|---:|---|
| Install size | 21 MB* | 778 MB | SpyDB 36× smaller |
| Window on screen after launch | 0.46 s | 1.29 s | SpyDB 2.8× faster |
| CPU used while launching | 0.76 s | 2.55 s | SpyDB 3.3× less |
| Memory after launch, all processes | 112 MB | 532 MB | SpyDB 4.8× less |
| CPU while idle | 0.12 % | 3.47 % | SpyDB 29× less |

\* Since 0.4.0, SpyDB has DuckDB inside it for the Files workspace, and the Mac app is 99 MB: still about 8× smaller than Beekeeper. The other figures were measured before that.

### Speed

Time for each job. Lower is better.

| Job | SpyDB | Beekeeper | Better |
|---|---:|---:|---|
| Connect + load the sidebar (257 tables) | 11.5 ms | 57.3 ms | SpyDB 5.0× faster |
| Open a 1M-row table (first 100 rows) | 4.2 ms | 6.7 ms | SpyDB 1.6× faster |
| Jump to page 5,000 | 17.4 ms | 18.7 ms | even |
| Save one edited cell | 2.8 ms | 1.6 ms | Beekeeper 1.8× faster |
| Query returning 1,000 rows | 4.8 ms | 2.8 ms | Beekeeper 1.7× faster |
| Query returning 10,000 rows | 11.3 ms | 14.4 ms | SpyDB 1.3× faster |
| Query returning 100,000 rows | 45.7 ms | 146 ms | SpyDB 3.2× faster |
| Query returning 1,000,000 rows | 0.40 s | 1.95 s | SpyDB 4.9× faster |

### CPU time per job

Processor time the app spent on the job. Lower is better: less battery, more room for everything else.

| Job | SpyDB | Beekeeper | Better |
|---|---:|---:|---|
| Connect + sidebar | 3.6 ms | 19.5 ms | SpyDB, 5.5× less |
| Open a 1M-row table | 0.5 ms | 5.2 ms | SpyDB, 11× less |
| Jump to page 5,000 | 0.8 ms | 3.4 ms | SpyDB, 4.2× less |
| Save one cell | 0.5 ms | 1.3 ms | SpyDB, 2.5× less |
| Query, 1,000 rows | 2.1 ms | 3.5 ms | SpyDB, 1.6× less |
| Query, 10,000 rows | 11 ms | 20 ms | SpyDB, 1.8× less |
| Query, 100,000 rows | 50 ms | 188 ms | SpyDB, 3.8× less |
| Query, 1,000,000 rows | 0.20 s | 3.18 s | SpyDB, 16× less |

### Peak memory per job

Most memory the app's process used during the job. Lower is better. Before any work, that's about 20 MB for SpyDB's Go process and 254 MB for Beekeeper's database process.

| Job | SpyDB | Beekeeper | Better |
|---|---:|---:|---|
| Connect + sidebar | 28 MB | 258 MB | SpyDB, 9.1× less |
| Open a 1M-row table | 26 MB | 258 MB | SpyDB, 10× less |
| Jump to page 5,000 | 26 MB | 257 MB | SpyDB, 9.8× less |
| Save one cell | 26 MB | 257 MB | SpyDB, 9.9× less |
| Query, 1,000 rows | 28 MB | 260 MB | SpyDB, 9.4× less |
| Query, 10,000 rows | 35 MB | 299 MB | SpyDB, 8.5× less |
| Query, 100,000 rows | 94 MB | 719 MB | SpyDB, 7.7× less |
| Query, 1,000,000 rows | 95 MB | 2,210 MB | SpyDB, 23× less |

### Data sent to the window per job

How much data the app copied from its database part to its window. Lower is better: less to copy and draw.

| Job | SpyDB | Beekeeper | Better |
|---|---:|---:|---|
| Connect + sidebar | 52 KB | 35 KB | Beekeeper, 1.5× less (SpyDB also sends every column, for autocomplete) |
| Open a 1M-row table | 13 KB | 17 KB | SpyDB, 1.3× less |
| Jump to page 5,000 | 14 KB | 16 KB | about even |
| Save one cell | 53 B | 171 B | SpyDB, 3.2× less |
| Query, 1,000 rows | 129 KB | 136 KB | about even |
| Query, 10,000 rows | 129 KB | 1.3 MB | SpyDB, 11× less |
| Query, 100,000 rows | 129 KB | 13 MB | SpyDB, 106× less |
| Query, 1,000,000 rows | 129 KB | 135 MB | SpyDB, 1,068× less |

### Round trips to Postgres per job

How many times the app sent something to Postgres and waited for the answer. Lower is better, and it matters most on a remote database, where each round trip is a network delay (often 20–80 ms). Counted by a relay between each app and Postgres, in a separate pass.

| Job | SpyDB | Beekeeper | Better |
|---|---:|---:|---|
| Connect + sidebar | 9 | 10 | SpyDB, 1 fewer |
| Open a 1M-row table | 3 | 4 | SpyDB, 1 fewer |
| Jump to page 5,000 | 3 | 1 | Beekeeper, 2 fewer |
| Save one cell | 6 | 6 | even |
| Query, 1,000 rows | 5 | 2 | Beekeeper, 3 fewer |
| Query, 10,000 rows | 5 | 2 | Beekeeper, 3 fewer |
| Query, 100,000 rows | 5 | 2 | Beekeeper, 3 fewer |
| Query, 1,000,000 rows | 6 | 2 | Beekeeper, 4 fewer |

### Why

- **Big results:** SpyDB sends the window at most 1,000 rows and keeps at most 100,000. Beekeeper sends every row to its window, then keeps 50,000. That's the gap in time, memory and data at 100k and 1M rows.
- **Small queries and saves:** after each query SpyDB makes three small lookups so results can be edited (5 round trips against 2). Its saves also run safety checks. That costs 1–2 ms locally, and more on a remote database, where every round trip is a network delay.
- **Paging** in a table tab takes 3 round trips against Beekeeper's 1, because SpyDB re-reads the table's columns and key for each page.
- **The app itself:** SpyDB uses the system web view. Beekeeper bundles its own Chromium and Node and runs 5 processes.

## Requirements

- Go 1.26+, Node.js 22.12+
- Wails CLI: `go install github.com/wailsapp/wails/v3/cmd/wails3@latest`
- cgo (DuckDB is a C++ library). On macOS, cgo must use Apple clang: if your shell sets `CC` to GNU gcc, prefix commands with `CC=clang CXX=clang++`. On Windows, use MinGW-w64 gcc (DuckDB's Windows library is a MinGW build).

## Develop, test, build

```sh
wails3 dev                                # run with hot reload
cd frontend && npm test                   # window unit tests
SPYDB_TEST_DATABASE=mydb go test ./...    # Go tests against a local Postgres (they create and drop their own schemas)
SPYDB_DYNAMO_LOCAL=http://127.0.0.1:8000 go test ./dynamo/   # DynamoDB writes, against DynamoDB Local (docker run -p 8000:8000 amazon/dynamodb-local)
SPYDB_CLICKHOUSE=http://127.0.0.1:8123 go test ./clickhouse/   # against a local ClickHouse (docker run -p 8123:8123 clickhouse/clickhouse-server); it makes and uses the database spydb_test
SPYDB_MONGO_URL=mongodb://127.0.0.1:27017 go test ./mongodb/   # MongoDB, in databases named spydb_test_* it makes and drops (docker run -p 27017:27017 mongo:8.0)
SPYDB_REDIS=127.0.0.1:6379 go test ./redisdb/   # Redis, only keys named spydb_test:* (docker run -p 6379:6379 redis:7)
go test ./filesdb/                        # Files (DuckDB): needs nothing, it makes its own files
go build -tags server -o bin/spydb-server . && E2E_PG_USER=me E2E_PG_DB=mydb node e2e/run.mjs   # the app in headless Chrome: postgres, dynamo, clickhouse (E2E_CH), mongo (E2E_MONGO_URL), redis (E2E_REDIS), reopen (the app restarted: its connections open again) and duckdb (Files)
E2E_DDB=http://127.0.0.1:8000 node e2e/bench.mjs   # times the app against DynamoDB Local, checking every step
wails3 build                              # binary in bin/
wails3 task package                       # macOS app bundle in bin/spydb.app
```

The end-to-end tests click through the real app in headless Chrome against test databases with made-up data; GitHub runs them on Ubuntu 22.04 and 24.04, Windows and macOS on every push, with Postgres, DynamoDB Local, MongoDB, Redis and the Files tests on each and ClickHouse on Ubuntu and macOS (it has no Windows build, and its Linux build doesn't run under the WSL the runners have; its code is plain HTTP, the same on every OS). They also start the real app with a file, as Open with SpyDB does, on each OS.

## Building for Ubuntu and Windows

```sh
build/linux/build-docker.sh             # Ubuntu 22.04+ (GTK3), amd64; "gtk4" for 24.04+, "gtk3 arm64" for ARM
build/windows/package.sh 0.1.9          # bin/SpyDB.exe and its installer (needs makensis)
```

On Ubuntu, SpyDB needs `libgtk-3-0 libwebkit2gtk-4.1-0` (`libgtk-3-0t64` on 24.04). The release workflow builds and checks all three from the Actions tab.
