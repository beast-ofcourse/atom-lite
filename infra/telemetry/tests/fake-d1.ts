import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../src/index.ts";

type Db = InstanceType<typeof DatabaseSync>;

class FakeStatement {
  db: Db;
  sql: string;
  params: unknown[];

  constructor(db: Db, sql: string, params: unknown[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...params: unknown[]): FakeStatement {
    return new FakeStatement(this.db, this.sql, params);
  }

  async run(): Promise<{ success: true; meta: { changes: number } }> {
    const result = this.db.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(result.changes) } };
  }

  async all(): Promise<{ success: true; results: unknown[] }> {
    const results = this.db.prepare(this.sql).all(...this.params);
    return { success: true, results };
  }

  async first(): Promise<unknown> {
    return this.db.prepare(this.sql).get(...this.params) ?? null;
  }
}

export interface Harness {
  db: Db;
  env: Env;
}

export function createHarness(): Harness {
  const db = new DatabaseSync(":memory:");
  db.exec(
    readFileSync(
      new URL("../migrations/0001_init.sql", import.meta.url),
      "utf8",
    ),
  );
  const d1 = {
    prepare: (sql: string) => new FakeStatement(db, sql),
  };
  return {
    db,
    env: {
      DB: d1,
      TELEMETRY_HASH_KEY: "test-hash-key",
      TELEMETRY_STATS_TOKEN: "test-stats-token",
    },
  };
}

export function storedText(db: Db): string {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all() as { name: string }[];
  return tables
    .map((table) => db.prepare(`SELECT * FROM ${table.name}`).all())
    .map((rows) => JSON.stringify(rows))
    .join("\n");
}

export function countRows(db: Db, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
    n: number | bigint;
  };
  return Number(row.n);
}
