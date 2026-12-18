import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";

test("the documented web template loads in Next.js without backend-only settings", (t) => {
  const dir = mkdtempSync(resolve(tmpdir(), "web-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const example = readFileSync(resolve(__dirname, "../.env.example"), "utf8");
  const keys = Array.from(example.matchAll(/^([A-Z_]+)=/gm), match => match[1]);
  assert.deepEqual(keys.sort(), [
    "API_INTERNAL_BASE_URL", "API_INTERNAL_HOSTPORT", "AUTH_ALLOWED_EMAILS", "AUTH_GITHUB_ID",
    "AUTH_GITHUB_SECRET", "AUTH_GOOGLE_ID", "AUTH_GOOGLE_SECRET", "AUTH_SECRET",
    "AUTH_TRUST_HOST", "AUTH_URL", "INTERNAL_API_KEY",
  ]);
  writeFileSync(resolve(dir, ".env.local"), example.replace(/^([A-Z_]+)=$/gm, "$1=test-value"));
  // A fresh process avoids Next's env cache and the developer's own .env files.
  execFileSync(process.execPath, ["-e", `
    require("@next/env").loadEnvConfig(process.argv[1], true);
    for (const key of process.argv.slice(2)) {
      if (!process.env[key]) throw Error("Missing " + key);
    }
  `, dir, ...keys], { cwd: resolve(__dirname, ".."), env: { NODE_ENV: "development" } });
  for (const file of ["README.md", "docs/using-shadow-trader.md"]) {
    const instructions = readFileSync(resolve(__dirname, "../../..", file), "utf8");
    assert.ok(instructions.includes("apps/web/.env.example apps/web/.env.local"));
  }
});
