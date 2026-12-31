import type { Database } from "bun:sqlite";
import { readFileSync } from "fs";
import { join } from "path";

export interface Migration {
  name: string;
  sql: string;
}

export const migrations: Migration[] = [
  "0001_baseline",
  "0002_microsoft_auth_providers",
  "0003_drop_sessions",
].map((name) => ({
  name,
  sql: readFileSync(join(import.meta.dir, "migrations", `${name}.sql`), "utf8"),
}));

function userVersion(sqlite: Database): number {
  return sqlite.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
}

function foreignKeyViolations(sqlite: Database): number {
  return sqlite.query("PRAGMA foreign_key_check").all().length;
}

export function migrate(sqlite: Database, list: Migration[] = migrations): void {
  const current = userVersion(sqlite);
  if (current > list.length) {
    throw new Error(
      `Database schema version ${current} is newer than the latest version ${list.length} this build knows`
    );
  }

  sqlite.run("PRAGMA foreign_keys=OFF");
  try {
    for (const [index, { name, sql }] of list.entries()) {
      const version = index + 1;
      try {
        sqlite.transaction(() => {
          if (userVersion(sqlite) >= version) return;
          const violationsBefore = foreignKeyViolations(sqlite);
          sqlite.run(sql);
          if (foreignKeyViolations(sqlite) > violationsBefore) {
            throw new Error("it leaves new foreign key violations");
          }
          sqlite.run(`PRAGMA user_version = ${version}`);
        }).immediate();
      } catch (cause) {
        throw new Error(`Migration ${name} failed: ${cause instanceof Error ? cause.message : cause}`, { cause });
      }
    }
  } finally {
    sqlite.run("PRAGMA foreign_keys=ON");
  }
}
