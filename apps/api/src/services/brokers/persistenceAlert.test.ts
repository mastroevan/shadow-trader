import assert from "node:assert/strict";
import test from "node:test";
import { alertBrokerOrderWithoutPersistence } from "./persistenceAlert";

test("broker persistence alert delivers the order ID to the configured webhook", async (t) => {
  const prior = process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
  process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = "https://example.com/alert";
  t.after(() => { if (prior === undefined) delete process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL; else process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = prior; });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response("ok", { status: 200 }));

  const delivered = await alertBrokerOrderWithoutPersistence({
    broker: "ALPACA", orderId: "order-123", symbol: "NVDA", side: "BUY", qty: 2,
    filledQty: 0, status: "SUBMITTED", fillPrice: null,
    submittedAt: new Date().toISOString(), filledAt: null, executionMode: "LIVE",
  });

  assert.equal(delivered, true);
  assert.equal(fetchMock.mock.calls[0].arguments[0], "https://example.com/alert");
  assert.match(String((fetchMock.mock.calls[0].arguments[1] as RequestInit).body), /order-123/);
});
