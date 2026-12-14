import { auth } from "@/auth";
import { NextRequest } from "next/server";
import { executeProxyRequest } from "./proxyHelpers";

type RouteContext = {
  params: Promise<{
    path: string[];
  }>;
};

export async function GET(request: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  return proxyRequest(request, path);
}

export async function POST(request: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  return proxyRequest(request, path);
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  return proxyRequest(request, path);
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  return proxyRequest(request, path);
}

async function proxyRequest(request: NextRequest, path: string[]) {
  return executeProxyRequest(request, path, {
    getSession: () => auth(),
    apiBaseUrl: process.env.API_INTERNAL_BASE_URL ?? "http://localhost:3001",
    internalApiKey: process.env.INTERNAL_API_KEY,
  });
}
