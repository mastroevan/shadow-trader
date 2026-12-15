import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Client } from "pg";
import { getDb } from "./db";

test("database initialization recovers after a failed first connection", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const goodUrl = process.env.TEST_DATABASE_URL!;
  const previous = process.env.DATABASE_URL;
  try {
    process.env.DATABASE_URL = "postgresql://127.0.0.1:1/unavailable?connect_timeout=1";
    await assert.rejects(getDb());
    process.env.DATABASE_URL = goodUrl;
    const db = await getDb();
    assert.equal(typeof await db.tradeLifecycleEntry.count(), "number");
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});

function startWorker(databaseUrl: string) {
  return promisify(execFile)(process.execPath, ["--require", "tsx/cjs", "-e", `
    const { getDb } = require("./db.ts");
    getDb().then(db => db.$disconnect()).catch(err => { console.error(err); process.exitCode = 1; });
  `], {
    cwd: __dirname,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    timeout: 30_000,
  });
}

test("independent API processes serialize startup on an empty schema", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  const schema = `boot_${randomUUID().replace(/-/g, "")}`;
  const admin = new Client({ connectionString: url.href });
  await admin.connect();
  t.after(() => admin.end());
  await admin.query(`CREATE SCHEMA "${schema}"`);
  try {
    url.searchParams.set("options", `-c search_path=${schema}`);
    url.searchParams.set("application_name", schema);

    // Hold the same lock as startup so all three workers contend before any DDL runs.
    await admin.query("SELECT pg_advisory_lock(hashtextextended('shadow-trader:schema', 0))");
    const workers = Promise.allSettled(Array.from({ length: 3 }, () => startWorker(url.href)));
    try {
      const deadline = Date.now() + 15_000;
      while (true) {
        const { rows } = await admin.query(
          `SELECT count(*)::int AS waiting FROM pg_locks l JOIN pg_stat_activity a USING (pid)
           WHERE a.application_name = $1 AND l.locktype = 'advisory' AND NOT l.granted`, [schema],
        );
        if (rows[0].waiting === 3) break;
        if (Date.now() >= deadline) assert.fail(`Only ${rows[0].waiting} of 3 workers waited for schema initialization`);
        await delay(25);
      }
      const tables = await admin.query("SELECT tablename FROM pg_tables WHERE schemaname = $1", [schema]);
      assert.equal(tables.rowCount, 0, "workers must acquire the lock before creating tables");
    } finally {
      await admin.query("SELECT pg_advisory_unlock(hashtextextended('shadow-trader:schema', 0))");
      for (const result of await workers) {
        if (result.status === "rejected") throw result.reason;
      }
    }
    const { rows } = await admin.query("SELECT indexname FROM pg_indexes WHERE schemaname = $1", [schema]);
    const indexes = new Set(rows.map(row => row.indexname));
    assert.ok(indexes.has("TradeLifecycleEntry_ledgerId_key"));
    assert.ok(indexes.has("ThesisRecord_generatedAt_idx"));
  } finally {
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  }
});
