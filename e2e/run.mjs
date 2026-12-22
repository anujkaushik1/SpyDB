// SpyDB's end-to-end tests: the real app (its server build, which serves the
// same screens and Go code over HTTP) in headless Chrome, driven like a
// person would: clicks, typing, keys. The same on macOS, Ubuntu and Windows
// (.github/workflows/e2e.yml runs it on each).
//
//   node e2e/run.mjs [postgres] [diagram] [analytics] [marks] [share] [dynamo] [clickhouse] [mongo] [redis] [tunnel] [reopen] [pgconns] [duckdb] …   (default: all)
//
// Needs, already running: Postgres (E2E_PG_USER, E2E_PG_DB, E2E_PG_PASSWORD;
// psql on the PATH or E2E_PSQL), DynamoDB Local (E2E_DDB, default
// http://127.0.0.1:8000), ClickHouse (E2E_CH, default http://127.0.0.1:8123) and
// MongoDB (E2E_MONGO_URL, default mongodb://127.0.0.1:27017; only spydb_test_*
// databases are written) and Redis (E2E_REDIS, default 127.0.0.1:6379; only
// spydb_test:* keys are written). Files (duckdb): files of every kind the
// test makes in its own folder (e2e/filesseed, built with cgo for DuckDB).
// The server build: E2E_SERVER (default
// bin/spydb-server), built with `go build -tags server`. Chrome: E2E_CHROME.
// Screenshots go to E2E_SHOTS (default a temporary folder). Each test gets a
// fresh app with its own empty settings folder, and a fake AWS CLI (fakeaws)
// that signs in to DynamoDB Local with a made-up account: nothing here
// touches your saved connections, AWS, or any database but the test ones.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { failures, open, sleep } from './cdp.mjs'
import { seed } from './dynamo-local.mjs'
import { CH, drop as dropClickHouse, seed as seedClickHouse } from './clickhouse-local.mjs'
import { checkServerBuild, debugPort, exe, port, root, startChrome, startServer, waitForServer, work } from './harness.mjs'

const env = process.env
const shots = env.E2E_SHOTS ? resolve(env.E2E_SHOTS) : join(work, 'shots')
mkdirSync(shots, { recursive: true })
const pg = { user: env.E2E_PG_USER ?? env.USER ?? 'postgres', db: env.E2E_PG_DB ?? 'postgres', password: env.E2E_PG_PASSWORD ?? '' }
// psql on Windows ends its lines with \r\n: made \n, else each line but the
// last keeps a \r, and a row stops being last when rows are added after it.
const sql = (q) => execFileSync(env.E2E_PSQL ?? 'psql', ['-h', 'localhost', '-U', pg.user, '-d', pg.db, '-v', 'ON_ERROR_STOP=1', '-Atc', q],
  { encoding: 'utf8', env: { ...env, PGPASSWORD: pg.password } }).replace(/\r\n/g, '\n').trim()

// The ER diagram's and Analytics' schema: a key of each kind, a view, a table with no key.
const erSchema = () => sql(`DROP SCHEMA IF EXISTS spydb_ui_er CASCADE; CREATE SCHEMA spydb_ui_er;
      CREATE TABLE spydb_ui_er.customers (id bigint PRIMARY KEY, email text UNIQUE, full_name text);
      INSERT INTO spydb_ui_er.customers SELECT i, 'c' || i || '@example.com', 'Customer ' || i FROM generate_series(1, 500) i;
      CREATE TABLE spydb_ui_er.profiles (customer_id bigint PRIMARY KEY REFERENCES spydb_ui_er.customers (id), bio text);
      CREATE TABLE spydb_ui_er.products (id bigint PRIMARY KEY, name text NOT NULL, price numeric(10,2));
      CREATE TABLE spydb_ui_er.orders (id bigint PRIMARY KEY, customer_id bigint NOT NULL REFERENCES spydb_ui_er.customers (id) ON DELETE CASCADE, placed_at timestamptz);
      CREATE TABLE spydb_ui_er.order_lines (order_id bigint REFERENCES spydb_ui_er.orders (id), n int, product_id bigint REFERENCES spydb_ui_er.products (id),
        customer_id bigint REFERENCES spydb_ui_er.customers (id), qty int, PRIMARY KEY (order_id, n));
      CREATE TABLE spydb_ui_er.lone (id int PRIMARY KEY, note text);
      CREATE VIEW spydb_ui_er.v_orders AS SELECT o.id, o.customer_id FROM spydb_ui_er.orders o;
      ANALYZE spydb_ui_er.customers`)

// What each test needs ready before the app opens, and puts back after.
const suites = {
  postgres: {
    before: () => sql(`DROP TABLE IF EXISTS spydb_ui_gone; DROP TABLE IF EXISTS spydb_ui_test; DROP TABLE IF EXISTS spydb_ui_parent;
      DROP TABLE IF EXISTS spydb_ui_trig; DROP TABLE IF EXISTS spydb_ui_trig_log; DROP FUNCTION IF EXISTS spydb_ui_trig_notify() CASCADE; DROP FUNCTION IF EXISTS spydb_ui_trig_after_update() CASCADE;
      CREATE TABLE spydb_ui_trig (id int PRIMARY KEY, status text, n int); INSERT INTO spydb_ui_trig VALUES (1, 'NEW', 1), (2, 'PAID', 2);
      CREATE TABLE spydb_ui_trig_log (id serial PRIMARY KEY, what text);
      CREATE FUNCTION spydb_ui_trig_notify() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  PERFORM pg_notify('spydb_status', NEW.id::text);
  INSERT INTO spydb_ui_trig_log (what) VALUES ('status ' || NEW.id);
  RETURN NEW;
END $fn$;
      CREATE TRIGGER status_changed AFTER UPDATE OF status ON spydb_ui_trig FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION spydb_ui_trig_notify();
      CREATE TRIGGER inserted AFTER INSERT ON spydb_ui_trig FOR EACH ROW EXECUTE FUNCTION spydb_ui_trig_notify();
      CREATE TABLE spydb_ui_parent (id int PRIMARY KEY, label text); INSERT INTO spydb_ui_parent SELECT i, 'parent ' || i FROM generate_series(1, 20) i;
      CREATE TABLE spydb_ui_test (id int PRIMARY KEY, name text, n int, flag boolean, j jsonb, parent_id int REFERENCES spydb_ui_parent(id), wide1 text, wide2 text, wide3 text, wide4 text);
      INSERT INTO spydb_ui_test SELECT i, 'name ' || i, i * 10, i % 2 = 0, jsonb_build_object('k', i), i, repeat('w', 40), repeat('x', 40), repeat('y', 40), repeat('z', 40) FROM generate_series(1, 20) i;
      DROP TABLE IF EXISTS spydb_ui_explain; CREATE TABLE spydb_ui_explain (id int PRIMARY KEY, user_id text, n int);
      INSERT INTO spydb_ui_explain SELECT i, 'u' || (i % 2000), i % 1000 FROM generate_series(1, 50000) i;
      CREATE INDEX spydb_ui_explain_user ON spydb_ui_explain (user_id); ANALYZE spydb_ui_explain;
      DROP TABLE IF EXISTS spydb_ui_big; CREATE TABLE spydb_ui_big (id int PRIMARY KEY, grp text, val int);
      INSERT INTO spydb_ui_big SELECT i, chr(65 + i % 3), i * 2 FROM generate_series(1, 250) i;
      DROP TABLE IF EXISTS spydb_ui_nokey; CREATE TABLE spydb_ui_nokey (status text, n int);
      INSERT INTO spydb_ui_nokey VALUES ('a', 1), ('a', 1), ('a', 1), ('b', 2), ('b', 2), ('c', 3);
      DROP TABLE IF EXISTS spydb_ui_pair; CREATE TABLE spydb_ui_pair (a int, b int, note text, PRIMARY KEY (a, b));
      INSERT INTO spydb_ui_pair SELECT a, b, 'n' || a || b FROM generate_series(1, 3) a, generate_series(1, 3) b;
      DROP TABLE IF EXISTS spydb_ui_huge; CREATE TABLE spydb_ui_huge (id int PRIMARY KEY, name text, blob text);
      INSERT INTO spydb_ui_huge SELECT i, 'big ' || i, repeat(md5(i::text), 32768) FROM generate_series(1, 12) i;
      DROP TABLE IF EXISTS spydb_ui_auto; CREATE TABLE spydb_ui_auto (id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, code varchar(5) UNIQUE, name text NOT NULL,
        amount numeric(10,2), made timestamptz DEFAULT '2020-01-01 00:00:00+00', name_len int GENERATED ALWAYS AS (length(name)) STORED);
      INSERT INTO spydb_ui_auto (code, name, amount, made) VALUES ('A', 'alpha', 1.50, '2024-05-01 10:00:00+00'), ('B', 'beta', 2.00, '2024-05-02 10:00:00+00'), ('C', 'gamma', NULL, '2024-05-03 10:00:00+00')`),
    after: () => sql('DROP TABLE IF EXISTS spydb_ui_trig; DROP TABLE IF EXISTS spydb_ui_trig_log; DROP FUNCTION IF EXISTS spydb_ui_trig_notify() CASCADE; DROP FUNCTION IF EXISTS spydb_ui_trig_after_update() CASCADE; DROP TABLE IF EXISTS spydb_ui_gone; DROP TABLE IF EXISTS spydb_ui_made; DROP TABLE IF EXISTS spydb_ui_test; DROP TABLE IF EXISTS spydb_ui_parent; DROP TABLE IF EXISTS spydb_ui_big; DROP TABLE IF EXISTS spydb_ui_nokey; DROP TABLE IF EXISTS spydb_ui_pair; DROP TABLE IF EXISTS spydb_ui_huge; DROP TABLE IF EXISTS spydb_ui_auto'),
  },
  // The ER diagram: a schema of its own, with a key of each kind.
  diagram: {
    before: () => erSchema(),
    after: () => sql('DROP SCHEMA IF EXISTS spydb_ui_er CASCADE'),
  },
  // A table's Analytics: the same schema in Postgres; ClickHouse's tables too (not on Windows: no ClickHouse there).
  analytics: {
    // visits: big enough for the index hint (10,000+ rows), its foreign key with no index.
    before: async () => {
      erSchema()
      // The key is added after the rows: one check, not 20,000 reads of customers (its Reads tile is checked).
      sql(`CREATE TABLE spydb_ui_er.visits (id int PRIMARY KEY, customer_id bigint, day int);
      INSERT INTO spydb_ui_er.visits SELECT i, 1 + i % 500, i % 30 FROM generate_series(1, 20000) i;
      ALTER TABLE spydb_ui_er.visits ADD FOREIGN KEY (customer_id) REFERENCES spydb_ui_er.customers (id); ANALYZE spydb_ui_er.visits`)
      if (process.platform !== 'win32' && !env.E2E_SKIP_CH) await seedClickHouse()
    },
    after: async () => { sql('DROP SCHEMA IF EXISTS spydb_ui_er CASCADE'); if (process.platform !== 'win32' && !env.E2E_SKIP_CH) await dropClickHouse() },
  },
  // A server's mark: colour and Production, on the same schema.
  marks: {
    before: () => erSchema(),
    after: () => sql('DROP SCHEMA IF EXISTS spydb_ui_er CASCADE'),
  },
  // Nearby: a second SpyDB (its own settings folder and port) to send to. No
  // mDNS in the tests: each is told the other's address.
  share: {
    before: () => erSchema(),
    env: () => shareEnv(47870, 47880, 'Anuj Kaushik'),
    peer: () => startServer('share-peer', [], { WAILS_SERVER_PORT: String(peerPort), ...shareEnv(47880, 47870, 'Vishal Sharma') }),
    after: () => sql('DROP SCHEMA IF EXISTS spydb_ui_er CASCADE'),
  },
  dynamo: { before: seed, after: () => {} },
  clickhouse: { before: seedClickHouse, after: dropClickHouse },
  mongo: {
    before: () => mongoseed('reset', 'spydb_test_e2e', 'spydb_test_e2e_other'),
    after: () => mongoseed('drop', 'spydb_test_e2e', 'spydb_test_e2e_other'),
  },
  redis: {
    before: () => redisseed('reset'),
    after: () => redisseed('drop'),
  },
  // SSL and the SSH tunnel (Postgres, ClickHouse), through a small SSH server (redisseed sshd).
  tunnel: {
    before: async () => {
      sql(`DROP TABLE IF EXISTS spydb_ui_tunnel; CREATE TABLE spydb_ui_tunnel (id int PRIMARY KEY, name text); INSERT INTO spydb_ui_tunnel SELECT i, 'row ' || i FROM generate_series(1, 3) i`)
      if (process.platform !== 'win32') await seedClickHouse() // no ClickHouse on Windows: tunnel.mjs leaves it out there
    },
    after: async () => {
      sql('DROP TABLE IF EXISTS spydb_ui_tunnel')
      if (process.platform !== 'win32') await dropClickHouse()
    },
  },
  // The connections open at a quit open again at the next start (a real restart of the app).
  reopen: {
    before: async () => {
      sql(`DROP TABLE IF EXISTS spydb_reopen_t; CREATE TABLE spydb_reopen_t (id int PRIMARY KEY, name text); INSERT INTO spydb_reopen_t SELECT i, 'row ' || i FROM generate_series(1, 5) i`)
      if (process.platform !== 'win32') await seedClickHouse() // no ClickHouse on Windows: reopen.mjs leaves it out there
    },
    after: async () => { sql('DROP TABLE IF EXISTS spydb_reopen_t'); if (process.platform !== 'win32') await dropClickHouse() },
  },
  // How many connections SpyDB holds to Postgres: six throwaway tables to open as tabs.
  pgconns: {
    before: () => sql([1, 2, 3, 4, 5, 6].map((i) => `DROP TABLE IF EXISTS spydb_ui_conn_${i}; CREATE TABLE spydb_ui_conn_${i} (id int PRIMARY KEY, name text); INSERT INTO spydb_ui_conn_${i} SELECT g, 'row ' || g FROM generate_series(1, 20) g;`).join(' ')),
    after: () => sql([1, 2, 3, 4, 5, 6].map((i) => `DROP TABLE IF EXISTS spydb_ui_conn_${i};`).join(' ')),
  },
  // Files (DuckDB): the app starts with sales.csv, as the system starts it for
  // Open with SpyDB (a file's path as the argument).
  duckdb: {
    before: () => {
      const cgo = { ...env, CGO_ENABLED: '1', ...(process.platform === 'darwin' ? { CC: 'clang' } : {}) }
      execFileSync('go', ['build', '-o', filesseedBin, './e2e/filesseed'], { cwd: root, stdio: 'inherit', env: cgo })
      rmSync(filesDir, { recursive: true, force: true })
      filesseed('make', filesDir)
    },
    args: () => [join(filesDir, 'sales.csv')],
    // ⌘P's file search: this folder only (and on in the browser build). Files open as views, read from
    // disk, as a file over 256 MB does (a small one is copied in as a table: the Go tests check that).
    env: () => ({ SPYDB_SEARCH_ROOTS: filesDir, SPYDB_FILES_COPY_LIMIT: '0' }),
    after: () => rmSync(filesDir, { recursive: true, force: true, maxRetries: 5 }),
  },
}
const peerPort = port + 2 // port + 1 is Chrome's
function shareEnv(own, other, name) {
  return { SPYDB_SHARE_PORT: String(own), SPYDB_SHARE_PEERS: `127.0.0.1:${other}`, SPYDB_SHARE_MDNS: '0', SPYDB_SHARE_NAME: name }
}
// Files (duckdb): the files to open, in a folder of the test's own; filesseed
// makes them and reads the DuckDB databases the app saves.
const filesDir = join(work, 'files-data')
const filesseedBin = join(work, 'tools', `filesseed${exe}`)
function filesseed(...args) {
  return execFileSync(filesseedBin, args, { encoding: 'utf8' }).replace(/\r\n/g, '\n').trim()
}
// MongoDB (E2E_MONGO_URL): mongoseed only ever touches spydb_test_* databases.
const mongoUrl = env.E2E_MONGO_URL ?? 'mongodb://127.0.0.1:27017'
function mongoseed(...args) {
  execFileSync('go', ['run', './e2e/mongoseed', mongoUrl, ...args], { cwd: root, stdio: 'inherit' })
}
// Redis (E2E_REDIS, host:port): redisseed only ever writes spydb_test:* keys (db 0 and 3).
const redisAddr = env.E2E_REDIS ?? '127.0.0.1:6379'
function redisseed(...args) {
  execFileSync('go', ['run', './e2e/redisseed', redisAddr, ...args], { cwd: root, stdio: 'inherit' })
}
const picked = process.argv.slice(2).length > 0 ? process.argv.slice(2) : Object.keys(suites)

checkServerBuild()
const results = []
for (const name of picked) {
  const suite = suites[name]
  if (!suite) throw new Error(`no test named ${name}; there are: ${Object.keys(suites).join(', ')}`)
  console.log(`\n=== ${name} (${process.platform})`)
  await suite.before()
  let app = startServer(name, suite.args?.() ?? [], suite.env?.() ?? {})
  const peer = suite.peer?.()
  // SpyDB quits and starts again, with the same settings folder (reopen.mjs).
  const restart = async () => {
    const exited = new Promise((done) => app.once('exit', done))
    app.kill()
    await exited
    app = startServer(name, suite.args?.() ?? [], suite.env?.() ?? {})
    await waitForServer()
  }
  const browser = startChrome(name)
  const before = failures()
  let stopped = false
  mkdirSync(join(shots, name), { recursive: true })
  try {
    await waitForServer()
    const page = await open(debugPort, `http://localhost:${port}/`)
    try {
      const test = (await import(`./${name}.mjs`)).default
      const openPeer = async () => { await waitForServer(peerPort); return open(debugPort, `http://localhost:${peerPort}/`, { fresh: true }) }
      await test(page, { shots: join(shots, name), pg, sql, root, ch: CH, mongoUrl, redisAddr, filesDir, filesseed, restart, openPeer })
    } finally {
      page.close()
    }
  } catch (err) {
    console.log(`FAIL  ${name} stopped: ${err.stack ?? err}`)
    stopped = true
    process.exitCode = 1
  } finally {
    app.kill()
    peer?.kill()
    browser.kill()
    await sleep(800)
    try { await suite.after() } catch (err) { console.log(`(couldn't clean up after ${name}: ${err.message})`) }
  }
  const failed = failures() - before
  if (stopped || failed > 0) {
    const log = readFileSync(join(work, name, 'app.log'), 'utf8').split('\n').filter((l) => !l.includes('AssetFileServerFS'))
    console.log(`--- the app's log (last 40 lines)\n${log.slice(-40).join('\n')}`)
    if (peer) console.log(`--- the second app's log (last 40 lines)\n${readFileSync(join(work, 'share-peer', 'app.log'), 'utf8').split('\n').filter((l) => !l.includes('AssetFileServerFS')).slice(-40).join('\n')}`)
  }
  results.push(`${name}: ${stopped ? 'stopped' : failed === 0 ? 'passed' : `${failed} failed`}`)
}
console.log(`\n${results.join(' · ')}\nScreenshots: ${shots}`)
if (failures() > 0) process.exitCode = 1
