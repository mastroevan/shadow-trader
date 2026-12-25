import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Budget } from "../paperBudget";

export type EmergencyStopLatchRecord = {
  version: 1;
  active: true;
  revision: string;
  activatedAt: string;
  reason: string;
  dbScopeHash: string;
  budget: Budget | null;
};

export type EmergencyStopLatchReadResult =
  | { status: "ABSENT" }
  | { status: "ACTIVE"; latch: EmergencyStopLatchRecord }
  | { status: "ERROR"; message: string };

function normalizeDbScope(rawUrl: string | undefined): string {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return "no-database";
  try {
    const parsed = new URL(trimmed);
    // Exclude credentials from hash input while uniquely identifying host, port, db name, and schema.
    const schema = parsed.searchParams.get("schema") ?? "public";
    return `${parsed.hostname.toLowerCase()}:${parsed.port || "5432"}${parsed.pathname}?schema=${schema}`;
  } catch {
    return trimmed;
  }
}

export function getEmergencyStopLatchScopeHash(dbUrl = process.env.DATABASE_URL): string {
  return createHash("sha256").update(normalizeDbScope(dbUrl)).digest("hex").slice(0, 16);
}

export function resolveEmergencyStopLatchPath(dbUrl = process.env.DATABASE_URL): string {
  const explicit = process.env.EMERGENCY_STOP_LATCH_PATH?.trim();
  if (explicit) return explicit;
  const baseDir =
    process.env.SHADOW_TRADER_STATE_DIR?.trim() || path.join(os.tmpdir(), "shadow-trader-safety");
  const scopeHash = getEmergencyStopLatchScopeHash(dbUrl);
  return path.join(baseDir, `emergency-stop-${scopeHash}.json`);
}

function isValidBudgetSnapshot(value: unknown): value is Budget {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const b = value as Record<string, unknown>;
  return (
    typeof b.capital === "number" &&
    Number.isFinite(b.capital) &&
    b.capital >= 0.01 &&
    typeof b.dailyLoss === "number" &&
    Number.isFinite(b.dailyLoss) &&
    b.dailyLoss >= 0.01 &&
    typeof b.totalLoss === "number" &&
    Number.isFinite(b.totalLoss) &&
    b.totalLoss >= 0.01 &&
    b.dailyLoss <= b.totalLoss &&
    b.totalLoss <= b.capital
  );
}

/**
 * Atomically writes and fsyncs a durable local Emergency Stop latch file with
 * restrictive permissions (0700 directory, 0600 file) outside source control.
 * Synchronous execution ensures durability even if the process receives SIGKILL
 * immediately after Emergency Stop returns during a PostgreSQL outage.
 */
export function writeEmergencyStopLatchSync(input: {
  revision: string;
  reason?: string;
  budget?: Budget | null;
  dbUrl?: string;
}): { ok: true; path: string; record: EmergencyStopLatchRecord } | { ok: false; message: string } {
  const latchPath = resolveEmergencyStopLatchPath(input.dbUrl);
  const dir = path.dirname(latchPath);
  const scopeHash = getEmergencyStopLatchScopeHash(input.dbUrl);
  const record: EmergencyStopLatchRecord = {
    version: 1,
    active: true,
    revision: input.revision,
    activatedAt: new Date().toISOString(),
    reason: input.reason ?? "Emergency Stop activated.",
    dbScopeHash: scopeHash,
    budget: input.budget && isValidBudgetSnapshot(input.budget) ? { ...input.budget } : null,
  };

  const tmpPath = `${latchPath}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | null = null;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod errors on shared parent directories owned by another user
    }
    const serialized = `${JSON.stringify(record)}\n`;
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, serialized, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, latchPath);
    try {
      fs.chmodSync(latchPath, 0o600);
    } catch {
      // File already created with 0o600
    }
    return { ok: true, path: latchPath, record };
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    const msg = error instanceof Error ? error.message : "Could not write local Emergency Stop latch.";
    return { ok: false, message: msg.slice(0, 200) };
  }
}

export function readEmergencyStopLatch(dbUrl = process.env.DATABASE_URL): EmergencyStopLatchReadResult {
  const latchPath = resolveEmergencyStopLatchPath(dbUrl);
  try {
    const raw = fs.readFileSync(latchPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      parsed.version !== 1 ||
      parsed.active !== true ||
      typeof parsed.revision !== "string" ||
      !parsed.revision.trim() ||
      typeof parsed.activatedAt !== "string"
    ) {
      return {
        status: "ERROR",
        message: "Local Emergency Stop latch file is malformed; enforcing Emergency Stop fail-closed.",
      };
    }
    return {
      status: "ACTIVE",
      latch: {
        version: 1,
        active: true,
        revision: parsed.revision,
        activatedAt: parsed.activatedAt,
        reason: typeof parsed.reason === "string" ? parsed.reason : "Emergency Stop active.",
        dbScopeHash: typeof parsed.dbScopeHash === "string" ? parsed.dbScopeHash : getEmergencyStopLatchScopeHash(dbUrl),
        budget: isValidBudgetSnapshot(parsed.budget) ? parsed.budget : null,
      },
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { status: "ABSENT" };
    }
    const msg = error instanceof Error ? error.message : "Could not read local Emergency Stop latch.";
    return {
      status: "ERROR",
      message: `Local Emergency Stop latch unreadable (${msg.slice(0, 140)}); enforcing Emergency Stop fail-closed.`,
    };
  }
}

/**
 * Removes the local Emergency Stop latch file.
 * MUST ONLY be invoked after an explicit, authenticated user resume succeeds in PostgreSQL,
 * or during disposable test cleanup.
 */
export function clearEmergencyStopLatchSync(dbUrl = process.env.DATABASE_URL): { ok: boolean; message?: string } {
  const latchPath = resolveEmergencyStopLatchPath(dbUrl);
  try {
    fs.unlinkSync(latchPath);
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return { ok: true };
    const msg = error instanceof Error ? error.message : "Could not clear local Emergency Stop latch.";
    return { ok: false, message: msg.slice(0, 200) };
  }
}
