import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

setDefaultTimeout(20_000);

type SchemaName = "01-oauth-sessions" | "02-tasks" | "03-microsoft-auth";
type Row = Record<string, unknown>;

interface Snapshot {
  version: unknown;
  schema: Record<string, string | null>;
  tables: Record<string, Row[]>;
}

const HISTORIES: SchemaName[][] = [
  ["01-oauth-sessions"],
  ["02-tasks"],
  ["03-microsoft-auth"],
  ["01-oauth-sessions", "02-tasks"],
  ["01-oauth-sessions", "03-microsoft-auth"],
  ["02-tasks", "03-microsoft-auth"],
  ["01-oauth-sessions", "02-tasks", "03-microsoft-auth"],
];

const SEEDS: Record<string, string> = {
  servers: `INSERT OR IGNORE INTO servers VALUES
    ('server-1', 'Skyblock', 'FORGE', 101, 202, 12, 4, 'secret-1', '30m', 'one.example.com', 25570, 25580, 'running', '2025-01-02 03:04:05', '2025-02-03 04:05:06'),
    ('server-2', 'Vanilla', 'VANILLA', NULL, NULL, 6, 3, 'secret-2', '1h', 'two.example.com', 25571, 25581, 'created', '2025-03-04 05:06:07', '2025-04-05 06:07:08')`,
  users: `INSERT OR IGNORE INTO users VALUES
    ('user-1', 'admin@example.com', 'admin', 'https://example.com/a.png', 'admin', 'discord', 'd-1', '2025-01-01 00:00:01')`,
  backups: `INSERT OR IGNORE INTO backups VALUES
    ('backup-1', 'server-1', 'before update', '/backups/one.tar', 1234, 'manual', '2025-05-01 00:00:00'),
    ('backup-2', 'server-2', 'nightly', '/backups/two.tar', 5678, 'auto', '2025-05-02 00:00:00')`,
  ftb_cache: `INSERT OR IGNORE INTO ftb_cache VALUES (101, '{"name":"pack"}', '2025-06-01 00:00:00')`,
  sessions: `INSERT OR IGNORE INTO sessions VALUES
    ('session-1', 'user-1', 'hash-1', '2027-01-01 00:00:00', '2025-01-01 00:00:00')`,
  tasks: `INSERT OR IGNORE INTO tasks VALUES
    ('task-1', 'backup', 'server-1', 'failed', 'archive', 40, 'archiving', 'disk full', '2025-07-01 00:00:00', '2025-07-01 00:00:01', '2025-07-01 00:00:02')`,
  task_events: `INSERT OR IGNORE INTO task_events VALUES
    (7, 'task-1', 'progress', '{"pct":40}', '2025-07-01 00:00:01')`,
  auth_allowlist: `INSERT OR IGNORE INTO auth_allowlist VALUES ('allowed@example.com')`,
};

const root = mkdtempSync(join(process.env.TEST_TMPDIR ?? tmpdir(), "mc-schema-"));
const dbModule = join(import.meta.dir, "../src/db/index.ts");

afterAll(() => rmSync(root, { recursive: true, force: true }));

function start(path: string): void {
  const result = Bun.spawnSync([process.execPath, "-e", `await import(${JSON.stringify(dbModule)})`], {
    cwd: root,
    env: { ...process.env, DB_PATH: path },
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
}

function withDatabase<T>(path: string, use: (database: Database) => T): T {
  const database = new Database(path);
  try {
    return use(database);
  } finally {
    database.close();
  }
}

function tableNames(database: Database): string[] {
  return database
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map(({ name }) => name);
}

function runAsOldVersion(database: Database, name: SchemaName): void {
  if (name === "03-microsoft-auth") {
    const providers = database
      .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = 'auth_providers'")
      .get();
    if (providers && !providers.sql.includes("'microsoft'")) database.run("DROP TABLE auth_providers");
  }
  database.run(readFileSync(join(import.meta.dir, "schemas", `${name}.sql`), "utf8"));
  for (const table of tableNames(database)) {
    const seed = SEEDS[table];
    if (seed) database.run(seed);
  }
  database.run(`UPDATE auth_providers SET
    id = 'id-' || provider, client_id = 'client-' || provider, client_secret = 'secret-' || provider,
    enabled = 1, redirect_uri = 'https://example.com/' || provider`);
}

function snapshot(path: string): Snapshot {
  return withDatabase(path, (database) => ({
    version: database.query("PRAGMA user_version").get(),
    schema: Object.fromEntries(
      database
        .query<{ type: string; name: string; sql: string | null }, []>("SELECT type, name, sql FROM sqlite_master")
        .all()
        .map(({ type, name, sql }) => [`${type} ${name}`, sql]),
    ),
    tables: Object.fromEntries(
      tableNames(database).map((table) => [
        table,
        database
          .query<Row, []>(`SELECT * FROM ${table}`)
          .all()
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      ]),
    ),
  }));
}

function normalized(schema: Snapshot["schema"]): Snapshot["schema"] {
  return Object.fromEntries(
    Object.entries(schema).map(([key, sql]) => [
      key,
      sql && sql.replace(/--.*$/gm, "").replace(/["`[\]]/g, "").replace(/\s+/g, " ").trim(),
    ]),
  );
}

function freshDatabase(): Snapshot {
  const path = join(root, "fresh", "test.db");
  start(path);
  return snapshot(path);
}

const SEEDED_MICROSOFT = {
  id: expect.stringMatching(/^[0-9a-f]{16}$/),
  provider: "microsoft",
  client_id: "",
  client_secret: "",
  enabled: 0,
  redirect_uri: "",
};

describe("database startup", () => {
  test("a fresh database has the microsoft provider and no sessions", () => {
    const fresh = freshDatabase();
    expect(fresh.tables.auth_providers).toEqual([SEEDED_MICROSOFT]);
    expect(fresh.tables.retired_auth_providers).toEqual([]);
    expect(Object.keys(fresh.schema).filter((key) => key.includes("sessions"))).toEqual([]);
  });

  test.each(HISTORIES.map((history) => [history.join(" then "), history] as const))(
    "upgrades %s",
    (label, history) => {
      const path = join(root, `${label.replaceAll(" ", "-")}.db`);
      withDatabase(path, (database) => history.forEach((name) => runAsOldVersion(database, name)));
      const before = snapshot(path);

      start(path);
      const after = snapshot(path);

      const { sessions, auth_providers: providers = [], ...kept } = before.tables;
      expect(sessions).toHaveLength(1);
      for (const [table, rows] of Object.entries(kept)) {
        expect([table, rows.length > 0]).toEqual([table, true]);
      }
      const microsoft = providers.filter((row) => row.provider === "microsoft");
      const retired = providers.filter((row) => row.provider !== "microsoft");
      const fresh = freshDatabase();
      expect(after.tables).toEqual({
        ...fresh.tables,
        ...kept,
        auth_providers: microsoft.length > 0 ? microsoft : [SEEDED_MICROSOFT],
        retired_auth_providers: retired,
      });
      expect(normalized(after.schema)).toEqual(normalized(fresh.schema));
      expect(after.version).toEqual(fresh.version);

      start(path);
      expect(snapshot(path)).toEqual(after);
    },
  );

  test("waits while another connection holds the write lock", async () => {
    const path = join(root, "locked.db");
    start(path);
    const other = new Database(path);
    other.run("BEGIN IMMEDIATE");
    const waiting = Bun.spawn([process.execPath, "-e", `await import(${JSON.stringify(dbModule)})`], {
      cwd: root,
      env: { ...process.env, DB_PATH: path },
      stderr: "pipe",
    });
    await Promise.race([waiting.exited, Bun.sleep(1_000)]);
    other.run("COMMIT");
    other.close();
    expect(await new Response(waiting.stderr).text()).toBe("");
    expect(await waiting.exited).toBe(0);
  });
});
