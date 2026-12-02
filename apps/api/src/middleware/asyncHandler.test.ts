import assert from "node:assert/strict";
import test from "node:test";
import type { NextFunction, Request, Response } from "express";
import { asyncHandler } from "./asyncHandler";

test("asyncHandler forwards rejected route promises to Express", async () => {
  const failure = new Error("database unavailable");
  const nextError = await new Promise<unknown>((resolve) => {
    const handler = asyncHandler(async () => { throw failure; });
    handler({} as Request, {} as Response, resolve as NextFunction);
  });
  assert.equal(nextError, failure);
});
