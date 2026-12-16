import { randomUUID } from "node:crypto";
import { getDb } from "./db";
import { safeParseJsonPayload } from "../utils/safePayload";

export type ThesisStatus = "ACTIVE" | "TRIGGERED" | "INVALIDATED" | "EXPIRED";

export type ThesisEvidence = {
  quote: unknown;
  candles?: unknown[];
  signals: string[];
  signalDetails: unknown[];
  news: unknown[];
  technicals: unknown;
};

export type ThesisOutcome = {
  status: ThesisStatus;
  resolvedAt: string;
  finalPrice: number | null;
  notes: string;
};

export type ThesisRecord = {
  id: string;
  symbol: string;
  direction: string;
  suggestedAction: string;
  confidenceScore: number | null;
  thesis: unknown;
  evidence: ThesisEvidence;
  traceId: string;
  status: ThesisStatus;
  generatedAt: string;
  updatedAt?: string;
  expiresAt: string;
  initialPrice: number | null;
  outcome: ThesisOutcome | null;
};

export type ListThesisRecordsOptions = {
  symbol?: string;
  status?: ThesisStatus;
  limit?: number;
  offset?: number;
};

export type PaginatedThesisRecords = {
  records: ThesisRecord[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
};

export class ThesisConflictError extends Error {
  readonly code = "THESIS_CONFLICT";
  readonly statusCode = 409;

  constructor(message = "Thesis record was modified concurrently. Refresh and retry.") {
    super(message);
    this.name = "ThesisConflictError";
  }
}

type CreateThesisRecordInput = Omit<
  ThesisRecord,
  "id" | "status" | "generatedAt" | "updatedAt" | "expiresAt" | "outcome"
> & {
  timeHorizon?: string;
};

export async function listThesisRecordsPaginated(
  options: ListThesisRecordsOptions = {}
): Promise<PaginatedThesisRecords> {
  const db = await getDb();
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 250);
  const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
  const where: { symbol?: string; status?: string } = {};
  if (options.symbol && options.symbol.trim()) {
    where.symbol = options.symbol.trim().toUpperCase();
  }
  if (options.status) {
    where.status = options.status;
  }

  const [rows, total] = await Promise.all([
    db.thesisRecord.findMany({
      where,
      orderBy: {
        generatedAt: "desc",
      },
      take: limit,
      skip: offset,
    }),
    db.thesisRecord.count({ where }),
  ]);

  const records: ThesisRecord[] = [];
  for (const row of rows) {
    const parsed = safeParseJsonPayload<ThesisRecord>("ThesisRecord", row.id, row.payloadJson, "THESIS");
    if (!parsed) continue;
    records.push({
      ...parsed,
      updatedAt: row.updatedAt.toISOString(),
    });
  }

  return {
    records,
    total,
    limit,
    offset,
    hasMore: offset + rows.length < total,
  };
}

export async function listThesisRecords(
  options?: ListThesisRecordsOptions
): Promise<ThesisRecord[]> {
  const result = await listThesisRecordsPaginated({
    limit: 250,
    ...options,
  });
  return result.records;
}

export async function getThesisRecord(id: string): Promise<ThesisRecord | null> {
  const db = await getDb();
  const row = await db.thesisRecord.findUnique({
    where: { id },
  });

  if (!row) return null;
  const parsed = safeParseJsonPayload<ThesisRecord>("ThesisRecord", row.id, row.payloadJson, "THESIS");
  if (!parsed) return null;

  return {
    ...parsed,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function createThesisRecord(
  input: CreateThesisRecordInput
): Promise<ThesisRecord> {
  const db = await getDb();
  const generatedAt = new Date();
  const record: ThesisRecord = {
    ...input,
    id: randomUUID(),
    status: "ACTIVE",
    generatedAt: generatedAt.toISOString(),
    updatedAt: generatedAt.toISOString(),
    expiresAt: getExpiryDate(generatedAt, input.timeHorizon).toISOString(),
    outcome: null,
  };

  await db.thesisRecord.create({
    data: {
      id: record.id,
      symbol: record.symbol.toUpperCase(),
      status: record.status,
      payloadJson: JSON.stringify(record),
      generatedAt,
      updatedAt: generatedAt,
    },
  });

  return record;
}

export async function updateThesisOutcome(
  id: string,
  outcome: Omit<ThesisOutcome, "resolvedAt">,
  options?: { expectedUpdatedAt?: string }
): Promise<ThesisRecord | null> {
  const db = await getDb();
  const row = await db.thesisRecord.findUnique({
    where: { id },
  });

  if (!row) return null;

  if (options?.expectedUpdatedAt !== undefined) {
    const expectedMs = new Date(options.expectedUpdatedAt).getTime();
    if (!Number.isFinite(expectedMs) || row.updatedAt.getTime() !== expectedMs) {
      throw new ThesisConflictError(
        "Thesis record was modified by another request. Refresh and retry."
      );
    }
  }

  const current = safeParseJsonPayload<ThesisRecord>("ThesisRecord", row.id, row.payloadJson, "THESIS");
  if (!current) {
    throw new Error("Thesis record payload is corrupted and cannot be updated.");
  }

  const nextUpdatedAt = new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1));
  const updatedRecord: ThesisRecord = {
    ...current,
    status: outcome.status,
    updatedAt: nextUpdatedAt.toISOString(),
    outcome: {
      ...outcome,
      resolvedAt: nextUpdatedAt.toISOString(),
    },
  };

  const updated = await db.thesisRecord.updateMany({
    where: {
      id,
      updatedAt: row.updatedAt,
    },
    data: {
      status: updatedRecord.status,
      payloadJson: JSON.stringify(updatedRecord),
      updatedAt: nextUpdatedAt,
    },
  });

  if (updated.count !== 1) {
    throw new ThesisConflictError(
      "Thesis record was modified concurrently. Refresh and retry."
    );
  }

  return updatedRecord;
}

function getExpiryDate(generatedAt: Date, timeHorizon?: string): Date {
  const expiresAt = new Date(generatedAt);
  const normalized = String(timeHorizon ?? "").toUpperCase();

  if (normalized === "1D" || normalized === "SHORT") {
    expiresAt.setDate(expiresAt.getDate() + 1);
  } else if (normalized === "1M" || normalized === "LONG") {
    expiresAt.setDate(expiresAt.getDate() + 30);
  } else {
    expiresAt.setDate(expiresAt.getDate() + 7);
  }

  return expiresAt;
}
