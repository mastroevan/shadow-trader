import assert from "node:assert/strict";
import test from "node:test";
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
