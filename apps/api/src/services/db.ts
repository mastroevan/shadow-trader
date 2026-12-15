import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type Prisma } from "../generated/prisma/client";

let prisma: PrismaClient | null = null;
let initPromise: Promise<PrismaClient> | null = null;

export async function getDb() {
  if (prisma) return prisma;

  initPromise ??= initDb().catch((error) => {
    initPromise = null;
    throw error;
  });

  return initPromise;
}

async function initDb() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required");
  }

  const adapter = new PrismaPg({
    connectionString: process.env.DATABASE_URL,
  });

  const client = new PrismaClient({ adapter });
  try {
    // initPromise only coordinates callers in this process. Serialize first-time
    // DDL across API instances and release the lock on either commit or rollback.
    await client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('shadow-trader:schema', 0))`;
      await ensureSchema(tx);
    }, { isolationLevel: "ReadCommitted", timeout: 30_000 });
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
    WHERE "ledgerId" IS NOT NULL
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
}
