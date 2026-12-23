import { readFile } from "node:fs/promises";
import dotenv from "dotenv";
import pg from "pg";

dotenv.config({ path: ["../../.env", ".env"], quiet: true });

async function audit() {
  if (!process.env.DATABASE_URL) throw new Error("Missing database URL");
  const sql = await readFile(new URL("./check-legacy-reconciliation.sql", import.meta.url), "utf8");
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const [migrations, tables] = await client.query(sql);
    await client.query("ROLLBACK");
    console.log(JSON.stringify({ migrations: migrations.rows, tables: tables.rows }, null, 2));
  } finally {
    await client.end();
  }
}

audit().catch(() => {
  console.error("Migration audit failed. Check DATABASE_URL, database access and public._prisma_migrations.");
  process.exitCode = 1;
});
