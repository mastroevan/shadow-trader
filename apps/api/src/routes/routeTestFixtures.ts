import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Client } from "pg";
import { createApp } from "../app";
import { disconnectDb } from "../services/db";
import { clearEmergencyStopLatchSync } from "../services/intelligence/emergencyStopLatch";

export const dbTest = { skip: !process.env.TEST_DATABASE_URL };

export async function isolatedDatabase(t: test.TestContext) {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  const name = `shadow_p3_routes_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
  url.pathname = "/postgres";
  const admin = new Client({ connectionString: url.href });
  await admin.connect();
  const prevDbUrl = process.env.DATABASE_URL;
  t.after(async () => {
    await disconnectDb();
    clearEmergencyStopLatchSync(url.href);
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE DATABASE "${name}"`);
  url.pathname = `/${name}`;
  await disconnectDb();
  process.env.DATABASE_URL = url.href;
  return url;
}

export async function startApi(
  t: test.TestContext,
  apiKey = "p3-route-test-key",
  intercept?: (req: IncomingMessage, res: ServerResponse) => boolean
) {
  const prevKey = process.env.INTERNAL_API_KEY;
  const prevRate = process.env.RATE_LIMIT_ENABLED;
  process.env.INTERNAL_API_KEY = apiKey;
  process.env.RATE_LIMIT_ENABLED = "false";

  const app = createApp();
  const server = createServer((req, res) => {
    if (!intercept?.(req, res)) app(req, res);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevKey === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = prevKey;
    if (prevRate === undefined) delete process.env.RATE_LIMIT_ENABLED;
    else process.env.RATE_LIMIT_ENABLED = prevRate;
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
    },
  };
}
