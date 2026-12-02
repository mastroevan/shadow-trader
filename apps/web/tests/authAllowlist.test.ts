import assert from "node:assert/strict";
import test from "node:test";
import { isAllowedEmail } from "../authAllowlist";

test("shared records require an explicitly allowed email", () => {
  assert.equal(isAllowedEmail("owner@example.com", ""), false);
  assert.equal(isAllowedEmail(undefined, "owner@example.com"), false);
  assert.equal(isAllowedEmail(" OWNER@example.com ", "other@example.com,owner@example.com"), true);
  assert.equal(isAllowedEmail("visitor@example.com", "owner@example.com"), false);
});
