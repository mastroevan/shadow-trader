import test from "node:test";
import assert from "node:assert/strict";
import { limitedQuantity, remainingBudget, validBudget } from "./paperBudget";

const limits = { capital: 10000, dailyLoss: 100, totalLoss: 300 };
const now = new Date("2026-01-02T00:01Z");
function loss(profitLoss: number, closedAt = now) {
  return { kind: "LEDGER", id: "trade", payloadJson: JSON.stringify({ recordType: "Closed Trade", profitLoss, closedAt }) };
}
test("paper limits require positive ordered USD amounts", () => {
  assert.ok(validBudget(limits));
  for (const dailyLoss of [NaN, 0, -2, Infinity, 400, "1", 2.001])
    assert.ok(!validBudget({ ...limits, dailyLoss }));
  assert.ok(!validBudget({ ...limits, capital: 299 }));
});
test("daily budget resets at UTC midnight, cumulative losses persist and wins do not refill limits", () => {
  const rows = [loss(-250, new Date("2026-01-01T23:59Z")), loss(500), loss(-40)];
  assert.deepEqual(remainingBudget(limits, rows, now), { cash: 9710, risk: 10 });
  assert.equal(remainingBudget(limits, [...rows, loss(-10)],now).risk, 0);
  assert.equal(remainingBudget(limits, [loss(-100)],now).risk, 0);
});
test("reserve open notional and stop risk, exclude demo records and fail closed on missing risk", () => {
  const open = { kind:"PAPER_TRADE", id:"real", payloadJson:JSON.stringify({entryPrice:100,stopLoss:96,quantity:20}) };
  assert.deepEqual(remainingBudget(limits,[open,{...open,id:"proof-demo"}]),{cash:8000,risk:20});
  assert.throws(()=>remainingBudget(limits,[{...open,payloadJson:"{}"}]));
});
test("entry sizing respects cash, gate size, risk and share precision", () => {
  assert.equal(limitedQuantity(limits,{cash:150,risk:99},100,90,20,false),1);
  assert.equal(limitedQuantity(limits,{cash:150,risk:3},100,90,20,true),0.3);
  assert.equal(limitedQuantity(limits,{cash:2000,risk:99},100,90,2,false),2);
});
