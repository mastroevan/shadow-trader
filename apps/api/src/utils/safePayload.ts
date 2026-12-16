import { z } from "zod";

const nonempty = z.string().trim().min(1);
const identity = z.object({ id: nonempty, symbol: nonempty });
const setup = identity.extend({
  direction: nonempty,
  entryTrigger: z.string(),
  invalidation: z.string(),
  watchConditions: z.array(z.string()).optional(),
});
const schemas = {
  WATCHLIST: setup.extend({
    status: z.enum(["Watching", "Pending Confirmation", "Triggered Review"]),
  }),
  PAPER_TRADE: setup.extend({
    status: z.literal("Triggered"),
    quantity: z.number().nonnegative().nullable(),
  }),
  // Historical ledger entries need not contain the original setup fields.
  LEDGER: identity.extend({
    recordType: z.enum(["Closed Trade", "Invalidated Setup", "Expired Setup", "Canceled Order", "Rejected Order"]),
    outcome: z.enum(["Win", "Loss"]).optional(),
    closedAt: z.string().optional(),
    exitDate: z.string().optional(),
    updatedAt: z.string().optional(),
  }),
  THESIS: identity.extend({
    status: z.enum(["ACTIVE", "TRIGGERED", "INVALIDATED", "EXPIRED"]),
    generatedAt: nonempty,
    direction: nonempty,
    evidence: z.object({
      news: z.array(z.unknown()),
      signals: z.array(z.string()),
      signalDetails: z.array(z.unknown()),
    }),
  }),
};

type MalformedPayloadEvent = {
  table: string;
  rowId: string;
  reason: string;
  observedAt: string;
};

const MAX_RECENT_EVENTS = 10;
let malformedPayloadCount = 0;
let recentEvents: MalformedPayloadEvent[] = [];

export function safeParseJsonPayload<T extends Record<string, unknown>>(
  table: string,
  rowId: string,
  payloadJson: string,
  kind: keyof typeof schemas
): T | null {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    const validated = schemas[kind].safeParse(parsed);
    if (!validated.success || validated.data.id !== rowId) {
      recordMalformedPayload(table, rowId, `Invalid ${kind} payload or mismatched record ID.`);
      return null;
    }
    // Keep optional fields (especially broker reconciliation evidence) intact.
    return parsed as T;
  } catch {
    recordMalformedPayload(
      table,
      rowId,
      "Failed to parse payload JSON."
    );
    return null;
  }
}

function recordMalformedPayload(table: string, rowId: string, reason: string): void {
  malformedPayloadCount += 1;
  const event: MalformedPayloadEvent = {
    table,
    rowId,
    reason,
    observedAt: new Date().toISOString(),
  };
  recentEvents.push(event);
  if (recentEvents.length > MAX_RECENT_EVENTS) {
    recentEvents = recentEvents.slice(-MAX_RECENT_EVENTS);
  }
  console.warn("Skipped malformed database payload:", event);
}

export function getMalformedPayloadStats(): {
  count: number;
  recent: MalformedPayloadEvent[];
} {
  return {
    count: malformedPayloadCount,
    recent: [...recentEvents],
  };
}

export function resetMalformedPayloadStats(): void {
  malformedPayloadCount = 0;
  recentEvents = [];
}
