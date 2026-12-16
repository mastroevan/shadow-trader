import type { Request, Response } from "express";
import type { Instrument, MarketSnapshot } from "../types/market";

export type ActiveMarketStream = {
  id: number;
  symbol: string;
  close: () => void;
};

const activeStreams = new Set<ActiveMarketStream>();
let nextStreamId = 1;

export function getMaxSseStreams(): number {
  const configured = Number(process.env.MAX_SSE_STREAMS);
  return Number.isFinite(configured) && configured >= 1
    ? Math.floor(configured)
    : 50;
}

export function getActiveMarketStreamCount(): number {
  return activeStreams.size;
}

export function closeAllMarketStreams(): void {
  for (const stream of Array.from(activeStreams)) {
    stream.close();
  }
  activeStreams.clear();
}

export async function startMarketSnapshotStream(params: {
  req: Request;
  res: Response;
  originalInput: string;
  instrument: Instrument;
  intervalMs: number;
  heartbeatMs?: number;
  fetchSnapshot: (instrument: Instrument, signal: AbortSignal) => Promise<MarketSnapshot>;
  isValidQuote: (quote: MarketSnapshot["quote"]) => boolean;
  getCandleSource: (instrument: Instrument) => string;
}): Promise<void> {
  const {
    req,
    res,
    originalInput,
    instrument,
    intervalMs,
    heartbeatMs = 15_000,
    fetchSnapshot,
    isValidQuote,
    getCandleSource,
  } = params;

  if (activeStreams.size >= getMaxSseStreams()) {
    res.status(429).json({
      error: "TOO_MANY_STREAMS",
      message: `Maximum concurrent market stream limit (${getMaxSseStreams()}) reached. Close an existing stream and retry.`,
    });
    return;
  }

  let closed = false;
  let pollTimer: NodeJS.Timeout | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  const abortController = new AbortController();

  const cleanup = () => {
    if (closed) return;
    closed = true;
    abortController.abort();
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    activeStreams.delete(streamHandle);
    req.off("close", cleanup);
    res.off("close", cleanup);
    res.off("error", cleanup);
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
        // Stream already torn down
      }
    }
  };

  const streamHandle: ActiveMarketStream = {
    id: nextStreamId++,
    symbol: instrument.displaySymbol || instrument.symbol,
    close: cleanup,
  };

  // Register disconnect handlers BEFORE flushing headers or awaiting any async work.
  activeStreams.add(streamHandle);
  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);

  if (req.destroyed || res.destroyed || res.writableEnded) {
    cleanup();
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();

  const safeWrite = (chunk: string): boolean => {
    if (closed || req.destroyed || res.destroyed || res.writableEnded) {
      cleanup();
      return false;
    }
    try {
      res.write(chunk);
      return true;
    } catch {
      cleanup();
      return false;
    }
  };

  const sendEvent = (event: string, data: unknown): boolean =>
    safeWrite(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  if (
    !sendEvent("connected", {
      status: "connected",
      symbol: originalInput,
      timestamp: new Date().toISOString(),
    })
  ) {
    return;
  }

  heartbeatTimer = setInterval(() => {
    safeWrite(": heartbeat\n\n");
  }, heartbeatMs);
  heartbeatTimer.unref?.();

  // Sequential polling loop: never schedule the next tick until the current fetch completes.
  const pollOnce = async (): Promise<void> => {
    if (closed || abortController.signal.aborted) return;

    try {
      const snapshot = await fetchSnapshot(instrument, abortController.signal);
      if (closed || abortController.signal.aborted) return;

      if (isValidQuote(snapshot.quote)) {
        sendEvent("snapshot", {
          quote: snapshot.quote,
          candles: snapshot.candles,
          technicals: snapshot.technicals,
          meta: {
            symbol: instrument.displaySymbol || instrument.symbol,
            instrument,
            originalInput,
            refreshedAt: new Date().toISOString(),
            quoteSource: snapshot.quote.source,
            candleSource: getCandleSource(instrument),
            candleCount: snapshot.candles.length,
          },
        });
      }
    } catch (err) {
      if (closed || abortController.signal.aborted) return;
      sendEvent("error", {
        message: err instanceof Error ? err.message : "Failed to fetch market snapshot",
      });
    } finally {
      if (!closed && !abortController.signal.aborted) {
        pollTimer = setTimeout(() => {
          pollTimer = null;
          void pollOnce();
        }, intervalMs);
        pollTimer.unref?.();
      }
    }
  };

  await pollOnce();
}
