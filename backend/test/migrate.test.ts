import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate, migrations, type Migration } from "../src/db/migrate";

const ITEMS: Migration = { name: "items", sql: "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)" };
const SEED: Migration = { name: "seed", sql: "INSERT INTO items (label) VALUES ('first')" };
const BROKEN: Migration = {
  name: "add-notes",
  sql: "CREATE TABLE notes (body TEXT); INSERT INTO missing VALUES (1); DELETE FROM items",
};
const FIXED: Migration = { name: "add-notes", sql: "CREATE TABLE notes (body TEXT)" };

let sqlite: Database;

beforeEach(() => {
  sqlite = new Database(":memory:");
});

afterEach(() => sqlite.close());

function state() {
  return {
    version: sqlite.query("PRAGMA user_version").get(),
    schema: sqlite.query("SELECT type, name, sql FROM sqlite_master ORDER BY name").all(),
    rows: sqlite
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => [name, sqlite.query(`SELECT * FROM ${name}`).all()]),
  };
}

function foreignKeys() {
  return sqlite.query("PRAGMA foreign_keys").get();
}

function thrownBy(run: () => void): Error {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("expected an Error to be thrown");
}

function seedServerWithBackup(): void {
  migrate(sqlite);
  sqlite.run(`INSERT INTO servers (id, name, rcon_password, server_hostname, server_port, router_api_port)
    VALUES ('server-1', 'one', 'secret', 'one.example.com', 25565, 25575)`);
  sqlite.run("INSERT INTO backups (server_id, label, file_path) VALUES ('server-1', 'keep', '/backups/keep.tar')");
}

describe("migrate", () => {
  test("a failed migration changes nothing, keeps earlier ones and applies once corrected", () => {
    migrate(sqlite, [ITEMS, SEED]);
    const before = state();

    const error = thrownBy(() => migrate(sqlite, [ITEMS, SEED, BROKEN]));

    expect(error.message).toContain("add-notes");
    expect(error.cause).toBeInstanceOf(Error);
    expect(state()).toEqual(before);
    expect(foreignKeys()).toEqual({ foreign_keys: 1 });

    migrate(sqlite, [ITEMS, SEED, FIXED]);
    expect(sqlite.query("PRAGMA user_version").get()).toEqual({ user_version: 3 });
    expect(sqlite.query("SELECT * FROM notes").all()).toEqual([]);
  });

  test("a failure keeps the migrations applied earlier in the same run", () => {
    thrownBy(() => migrate(sqlite, [ITEMS, SEED, BROKEN]));

    expect(sqlite.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
    expect(sqlite.query("SELECT label FROM items").all()).toEqual([{ label: "first" }]);
    expect(sqlite.query("SELECT name FROM sqlite_master WHERE name = 'notes'").all()).toEqual([]);
  });

  test("runs migrations in order and each only once", () => {
    migrate(sqlite, [ITEMS, SEED]);
    migrate(sqlite, [ITEMS, SEED]);
    migrate(sqlite, [ITEMS, SEED, { name: "again", sql: "INSERT INTO items (label) VALUES ('second')" }]);

    expect(sqlite.query("SELECT label FROM items ORDER BY id").all()).toEqual([
      { label: "first" },
      { label: "second" },
    ]);
    expect(foreignKeys()).toEqual({ foreign_keys: 1 });
  });

  test("rebuilding servers keeps its backups", () => {
    seedServerWithBackup();
    sqlite.run("PRAGMA foreign_keys=ON");
    const backups = sqlite.query("SELECT * FROM backups").all();

    migrate(sqlite, [
      ...migrations,
      {
        name: "rebuild-servers",
        sql: `CREATE TABLE rebuilt_servers AS SELECT * FROM servers;
          DROP TABLE servers;
          CREATE TABLE servers (
            id TEXT PRIMARY KEY, name TEXT, server_type TEXT, modpack_id INTEGER, modpack_version_id INTEGER,
            memory_gb INTEGER, init_memory_gb INTEGER, rcon_password TEXT, auto_scale_down_after TEXT,
            server_hostname TEXT, server_port INTEGER, router_api_port INTEGER, state TEXT,
            created_at DATETIME, updated_at DATETIME
          );
          INSERT INTO servers SELECT * FROM rebuilt_servers;
          DROP TABLE rebuilt_servers;`,
      },
    ]);

    expect(backups).toHaveLength(1);
    expect(sqlite.query("SELECT * FROM backups").all()).toEqual(backups);
  });

  test("rolls back a migration that creates orphans", () => {
    seedServerWithBackup();
    const before = state();

    const error = thrownBy(() =>
      migrate(sqlite, [...migrations, { name: "drop-servers", sql: "DELETE FROM servers" }]),
    );

    expect(error.message).toContain("drop-servers");
    expect(state()).toEqual(before);
    expect(foreignKeys()).toEqual({ foreign_keys: 1 });
  });

  test("an orphan that was already there does not block", () => {
    seedServerWithBackup();
    sqlite.run("PRAGMA foreign_keys=OFF");
    sqlite.run("DELETE FROM servers");

    migrate(sqlite, [...migrations, ITEMS]);

    expect(sqlite.query("SELECT * FROM items").all()).toEqual([]);
    expect(sqlite.query("SELECT label FROM backups").all()).toEqual([{ label: "keep" }]);
    expect(foreignKeys()).toEqual({ foreign_keys: 1 });
  });

  test("refuses a newer database and leaves it unchanged", () => {
    migrate(sqlite, [ITEMS, SEED]);
    const before = state();

    expect(() => migrate(sqlite, [ITEMS])).toThrow(/version 2 is newer/);
    expect(state()).toEqual(before);
    expect(foreignKeys()).toEqual({ foreign_keys: 1 });
  });
});
