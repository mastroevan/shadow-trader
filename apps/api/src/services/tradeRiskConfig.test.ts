import assert from "node:assert/strict";
import test from "node:test";
import { readBoundedNumber } from "./tradeRiskConfig";

test("readBoundedNumber accepts inclusive bounds and falls back for invalid settings", () => {
  const name = "TEST_RISK_BOUND";
  const previous = process.env[name];
  try {
    for (const [raw, expected] of [["0", 0], ["1", 1], ["", 0.5], ["-1", 0.5], ["2", 0.5], ["Infinity", 0.5], ["abc", 0.5]] as const) {
      process.env[name] = raw;
      assert.equal(readBoundedNumber(name, 0.5, 0, 1), expected);
    }
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
});
