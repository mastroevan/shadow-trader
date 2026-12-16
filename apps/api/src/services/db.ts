import { PrismaPg } from "@prisma/adapter-pg";
import type { PoolConfig } from "pg";
import { PrismaClient, type Prisma } from "../generated/prisma/client";

let prisma: PrismaClient | null = null;
let initPromise: Promise<PrismaClient> | null = null;

function readPositiveIntEnv(name: string, fallback: number, min = 1, max = 600_000): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(parsed, max);
}

export function getDbPoolConfig(connectionString: string): PoolConfig {
  const statementTimeoutMs = readPositiveIntEnv("DB_STATEMENT_TIMEOUT_MS", 15_000, 100);
  return {
    connectionString,
    max: readPositiveIntEnv("DB_POOL_MAX", 10, 1, 100),
    idleTimeoutMillis: readPositiveIntEnv("DB_IDLE_TIMEOUT_MS", 30_000, 1_000),
    connectionTimeoutMillis: readPositiveIntEnv("DB_CONNECT_TIMEOUT_MS", 5_000, 500),
    statement_timeout: statementTimeoutMs,
    query_timeout: statementTimeoutMs,
  };
}

export function shouldAutoInitSchema(): boolean {
  // Never execute runtime DDL in production; rely on `prisma migrate deploy`.
  if (process.env.NODE_ENV === "production") {
    return false;
  }
  const explicit = process.env.DB_AUTO_INIT_SCHEMA?.trim().toLowerCase();
  if (explicit === "true") return true;
  if (explicit === "false") return false;
  return process.env.NODE_ENV === "test";
}

export async function getDb() {
  if (prisma) return prisma;

  initPromise ??= initDb().catch((error) => {
    initPromise = null;
    throw error;
  });

  return initPromise;
}

export async function disconnectDb(): Promise<void> {
  const client = prisma;
  prisma = null;
  initPromise = null;
  if (client) {
    await client.$disconnect().catch(() => undefined);
  }
}

async function initDb() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required");
  }

  const adapter = new PrismaPg(getDbPoolConfig(process.env.DATABASE_URL), {
    onPoolError: (error) => {
      console.error("PostgreSQL pool error:", error.message);
    },
  });

  const client = new PrismaClient({ adapter });
  try {
    if (shouldAutoInitSchema()) {
      // initPromise only coordinates callers in this process. Serialize first-time
      // test DDL across API instances and release the lock on either commit or rollback.
      await client.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('shadow-trader:schema', 0))`;
        await ensureSchema(tx);
      }, { isolationLevel: "ReadCommitted", timeout: 30_000 });
    } else {
      await client.$queryRaw`SELECT 1`;
    }
    prisma = client;
    return client;
  } catch (error) {
    await client.$disconnect().catch(() => undefined);
    throw error;
  }
}

async function ensureSchema(client: Prisma.TransactionClient) {
  await client.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "TradeLifecycleEntry" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "kind" TEXT NOT NULL,
      "symbol" TEXT NOT NULL,
      "status" TEXT NOT NULL,
      "ledgerId" TEXT,
      "payloadJson" TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL,
      "updatedAt" TIMESTAMP(3) NOT NULL
    )
  `);
  await client.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS "TradeLifecycleEntry_ledgerId_key"
    ON "TradeLifecycleEntry"("ledgerId")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeLifecycleEntry_kind_status_idx"
    ON "TradeLifecycleEntry"("kind", "status")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeLifecycleEntry_kind_symbol_idx"
    ON "TradeLifecycleEntry"("kind", "symbol")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeLifecycleEntry_kind_symbol_updatedAt_idx"
    ON "TradeLifecycleEntry"("kind", "symbol", "updatedAt")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeLifecycleEntry_kind_updatedAt_idx"
    ON "TradeLifecycleEntry"("kind", "updatedAt")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeLifecycleEntry_updatedAt_idx"
    ON "TradeLifecycleEntry"("updatedAt")
  `);
  await client.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "ThesisRecord" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "symbol" TEXT NOT NULL,
      "status" TEXT NOT NULL,
      "payloadJson" TEXT NOT NULL,
      "generatedAt" TIMESTAMP(3) NOT NULL,
      "updatedAt" TIMESTAMP(3) NOT NULL
    )
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "ThesisRecord_symbol_idx"
    ON "ThesisRecord"("symbol")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "ThesisRecord_status_idx"
    ON "ThesisRecord"("status")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "ThesisRecord_generatedAt_idx"
    ON "ThesisRecord"("generatedAt")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "ThesisRecord_symbol_generatedAt_idx"
    ON "ThesisRecord"("symbol", "generatedAt")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "ThesisRecord_status_generatedAt_idx"
    ON "ThesisRecord"("status", "generatedAt")
  `);
}
