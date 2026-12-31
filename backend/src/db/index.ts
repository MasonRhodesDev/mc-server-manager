import { Database } from "bun:sqlite";
import { Kysely } from "kysely";
import { BunSqliteDialect } from "kysely-bun-sqlite";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { migrate } from "./migrate.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const DB_PATH = process.env.DB_PATH ?? join(__dirname, "../../data/mc-manager.db");

const dbDir = DB_PATH.substring(0, DB_PATH.lastIndexOf("/"));
if (dbDir) {
  await import("fs/promises").then(fs => fs.mkdir(dbDir, { recursive: true }));
}

export const sqlite = new Database(DB_PATH);

sqlite.run("PRAGMA busy_timeout=5000");
sqlite.run("PRAGMA journal_mode=WAL");
migrate(sqlite);

import type {
  ServerRow,
  UserRow,
  BackupRow,
  AuthProviderRow,
  AuthAllowlistRow,
  FtbCacheRow,
  TaskRow,
  TaskEventRow,
} from "../types/index.js";

interface Database_Tables {
  servers: ServerRow;
  users: UserRow;
  backups: BackupRow;
  auth_providers: AuthProviderRow;
  auth_allowlist: AuthAllowlistRow;
  ftb_cache: FtbCacheRow;
  tasks: TaskRow;
  task_events: TaskEventRow;
}

export const db = new Kysely<Database_Tables>({
  dialect: new BunSqliteDialect({ database: sqlite }),
});
