// Loads the repo-root .env regardless of process.cwd(). Must be the first
// import in index.ts: several modules (tradeRiskConfig, automation) read
// process.env when they are loaded, so .env has to be applied before any of
// them are imported.
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

export function resolveApiEnvPath(baseDir = __dirname): string {
  const candidates = [
    // apps/api/src -> repo root .env (or apps/api/dist -> repo root .env)
    path.resolve(baseDir, "../../..", ".env"),
    // Standalone apps/api deployment fallback
    path.resolve(baseDir, "../..", ".env"),
    // Last-resort current working directory fallback
    path.resolve(process.cwd(), ".env"),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return candidates[0];
}

dotenv.config({
  path: resolveApiEnvPath(),
});
