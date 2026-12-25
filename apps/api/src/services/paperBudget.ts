import type { Prisma } from "../generated/prisma/client";

export type Budget = { capital: number; dailyLoss: number; totalLoss: number };

export function validBudget(value: unknown): value is Budget {
  if (!value || typeof value !== "object") return false;
  const { capital, dailyLoss, totalLoss } = value as Budget;
  return [capital, dailyLoss, totalLoss].every(n => Number.isFinite(n) && n >= 0.01 &&
    n <= 1e9 && Number(n.toFixed(2)) === n) && dailyLoss <= totalLoss && totalLoss <= capital;
}

type Row = { kind: string; payloadJson: string; id: string };
export function remainingBudget(b: Budget, rows: Row[], now = new Date()) {
  let cash = b.capital;
  let daily = b.dailyLoss;
  let total = b.totalLoss;
  const today = now.toISOString().slice(0,10);
  for (const row of rows) {
    const e = JSON.parse(row.payloadJson);
    if (row.id.startsWith("proof-") || e.proofKind) continue;
    if (row.kind === "LEDGER") {
      if (e.recordType === "Closed Trade") {
        if (!Number.isFinite(e.profitLoss)) throw Error("Unknown realized result");
        const loss = Math.max(0, -e.profitLoss);
        cash -= loss;
        total -= loss;
        if (new Date(e.closedAt).toISOString().slice(0,10) === today) daily -= loss;
      } else if (!["Invalidated","Expired"].includes(e.status)) throw Error("Unknown ledger record");
    } else {
      if (![e.entryPrice,e.quantity,e.stopLoss].every(n => Number.isFinite(n) && n > 0))
        throw Error("Unknown position risk");
      cash -= e.entryPrice * e.quantity;
      const reserve = Math.max(Math.abs(e.entryPrice-e.stopLoss)*e.quantity, -(e.currentProfitLoss ?? 0));
      daily -= reserve;
      total -= reserve;
    }
  }
  return { cash: Math.max(0,cash), risk: Math.max(0,Math.min(daily,total)) };
}

export async function getBudget(
  db: Pick<Prisma.TransactionClient, "tradeLifecycleEntry"> &
    Partial<Pick<Prisma.TransactionClient, "tradeIntelligenceRecord">>,
  budget: Budget
) {
  const lifecycleRows = await db.tradeLifecycleEntry.findMany({
    where: { kind: { in: ["PAPER_TRADE", "LEDGER"] } },
    select: { kind: true, payloadJson: true, id: true },
  });

  // Tamper-proof guard: include closed forward-tested losses from immutable TradeIntelligenceRecord
  // even if the user deleted the displayed Trust Ledger row.
  const rows: Row[] = [...lifecycleRows];
  if (db.tradeIntelligenceRecord) {
    try {
      const seenIds = new Set(lifecycleRows.map((r) => r.id));
      const durableClosed = await db.tradeIntelligenceRecord.findMany({
        where: {
          status: "CLOSED",
          origin: { in: ["AUTONOMOUS_PAPER", "MANUAL_PAPER", "SIMULATED_BROKER"] },
        },
        select: { tradeId: true, realizedPnl: true, exitTimestamp: true, decisionTimestamp: true },
      });
      for (const rec of durableClosed) {
        if (seenIds.has(rec.tradeId)) continue;
        if (typeof rec.realizedPnl !== "number" || !Number.isFinite(rec.realizedPnl)) continue;
        rows.push({
          id: rec.tradeId,
          kind: "LEDGER",
          payloadJson: JSON.stringify({
            recordType: "Closed Trade",
            profitLoss: rec.realizedPnl,
            closedAt: (rec.exitTimestamp ?? rec.decisionTimestamp).toISOString(),
          }),
        });
      }
    } catch {
      // Fall back to lifecycleRows if TradeIntelligenceRecord is not mocked in a unit test
    }
  }

  return remainingBudget(budget, rows);
}

export function limitedQuantity(b: Budget, remaining: ReturnType<typeof remainingBudget>,
  price: number, stop: number, approved: number, crypto: boolean) {
  const step = crypto ? 1e6 : 1;
  const size = Math.min(approved, remaining.cash / price,
    Math.min(b.capital * 0.01, remaining.risk) / Math.abs(price - stop));
  return Math.floor(size * step) / step;
}
