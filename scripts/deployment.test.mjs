import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("Docker uses one dependency stage per Node service with bounded retries and separate CI audits", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "install-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "npm"), `#!/bin/sh
echo attempt
if [ -f tried ] && [ "$RECOVER" = yes ]; then exit 0; fi
: >tried
exit 1
`, { mode: 0o755 });
  for (const service of ["api", "web"]) {
    const dockerfile = read(`apps/${service}/Dockerfile`).replace(/\\\n/g, " ");
    const installs = dockerfile.split("\n").filter(line => line.includes("npm ci"));
    assert.equal(installs.length, 1);
    assert.match(installs[0], /--no-audit\b/);
    assert.match(installs[0], /--fetch-retries=[1-3]\b/);
    assert.match(installs[0], /--fetch-timeout=[1-9]\d{3,4}\b/);
    if (service === "api") assert.match(dockerfile, /npm prune --omit=dev --offline/);
    // Exercise the Docker RUN command with a temporary npm stand-in and no network.
    const command = installs[0].replace(/^RUN --mount=\S+\s+/, "");
    for (const recover of ["yes", "no"]) {
      rmSync(join(dir, "tried"), { force: true });
      const result = spawnSync("/bin/sh", ["-c", command], {
        cwd: dir, env: { PATH: dir, RECOVER: recover }, encoding: "utf8", timeout: 5000,
      });
      assert.equal(result.status, recover === "yes" ? 0 : 1, result.stderr);
      assert.equal(result.stdout, "attempt\nattempt\n");
    }
  }
  const audits = read(".github/workflows/ci.yml").match(/npm audit --omit=dev --audit-level=high/g);
  assert.equal(audits?.length, 2);
});

test("an interrupted smoke run removes its anonymous volume, network and temporary directory", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "smoke test "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Stop after the database has started. No Docker daemon is needed for this test.
  writeFileSync(join(dir, "docker"), `#!/bin/sh
echo "$*" >> "$TMPDIR/calls"
case "$1 $2" in
  "inspect --format") echo test-volume ;;
  "run --rm") exit 42 ;;
  "volume inspect") exit 1 ;;
esac
`, { mode: 0o755 });
  const result = spawnSync("bash", ["scripts/docker_smoke.sh"], {
    cwd: new URL("../", import.meta.url),
    env: { PATH: dir + ":" + process.env.PATH, TMPDIR: dir },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(result.status, 42, result.stderr);
  const calls = readFileSync(join(dir, "calls"), "utf8");
  const suffix = calls.match(/network create shadow-trader-smoke-([\d-]+)/)?.[1];
  assert.ok(suffix);
  assert.match(calls, new RegExp(`rm -fv .*st-smoke-pg-${suffix}`));
  assert.ok(calls.includes("network rm shadow-trader-smoke-" + suffix));
  assert.ok(calls.includes("volume inspect test-volume"));
  assert.deepEqual(readdirSync(dir).sort(), ["calls", "docker"]);
  assert.doesNotMatch(read("scripts/docker_smoke.sh"), /\/tmp\/st_degraded\.json/);
});
