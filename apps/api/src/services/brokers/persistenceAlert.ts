import { fetchStatusWithTimeout } from "../../utils/fetchWithTimeout";
import type { BrokerOrderResponse } from "./types";

export function hasBrokerPersistenceAlertDestination(): boolean {
  return Boolean(
    process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL ||
    process.env.DISCORD_WEBHOOK_URL ||
    (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN &&
      process.env.TWILIO_FROM_NUMBER && process.env.TWILIO_TO_NUMBER)
  );
}

export async function alertBrokerOrderWithoutPersistence(order: BrokerOrderResponse): Promise<boolean> {
  const message = [
    "CRITICAL: Broker order placed but not saved to Shadow Trader database.",
    `Broker: ${order.broker} | Mode: ${order.executionMode} | Symbol: ${order.symbol}`,
    `Order ID: ${order.orderId} | Status: ${order.status} | Quantity: ${order.qty}`,
    "Check the broker dashboard and reconcile the position before retrying.",
  ].join("\n");

  const sends: Array<ReturnType<typeof fetchStatusWithTimeout>> = [];
  const webhook = process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL || process.env.DISCORD_WEBHOOK_URL;
  if (webhook) {
    sends.push(fetchStatusWithTimeout(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: message }),
    }, 5000));
  }

  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;
  const to = process.env.TWILIO_TO_NUMBER;
  if (sid && token && from && to) {
    sends.push(fetchStatusWithTimeout(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ From: from, To: to, Body: message }),
    }, 5000));
  }

  if (sends.length === 0) {
    console.error("Broker persistence alert has no configured webhook or SMS destination.");
    return false;
  }

  const results = await Promise.allSettled(sends);
  const delivered = results.some((result) => result.status === "fulfilled" && result.value.ok);
  if (!delivered) console.error("Broker persistence alert delivery failed for order", order.orderId);
  return delivered;
}

export async function alertBrokerReconciliationRequired(params: {
  tradeId: string;
  broker: string;
  executionMode?: string;
  symbol: string;
  reason: string;
  orderIds?: string[];
}): Promise<boolean> {
  const message = [
    "CRITICAL: Broker trade requires manual reconciliation.",
    `Trade ID: ${params.tradeId} | Broker: ${params.broker} | Mode: ${params.executionMode ?? "UNKNOWN"} | Symbol: ${params.symbol}`,
    `Reason: ${params.reason}`,
    ...(params.orderIds && params.orderIds.length > 0
      ? [`Order IDs: ${params.orderIds.join(", ")}`]
      : []),
    "Automated and manual exits are paused until reconciled.",
  ].join("\n");

  const sends: Array<ReturnType<typeof fetchStatusWithTimeout>> = [];
  const webhook = process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL || process.env.DISCORD_WEBHOOK_URL;
  if (webhook) {
    sends.push(
      fetchStatusWithTimeout(
        webhook,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: message }),
        },
        5000
      )
    );
  }

  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;
  const to = process.env.TWILIO_TO_NUMBER;
  if (sid && token && from && to) {
    sends.push(
      fetchStatusWithTimeout(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`,
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ From: from, To: to, Body: message }),
        },
        5000
      )
    );
  }

  if (sends.length === 0) {
    console.error("Broker reconciliation alert has no configured webhook or SMS destination:", message);
    return false;
  }

  const results = await Promise.allSettled(sends);
  const delivered = results.some((result) => result.status === "fulfilled" && result.value.ok);
  if (!delivered) {
    console.error("Broker reconciliation alert delivery failed for trade", params.tradeId);
  }
  return delivered;
}
