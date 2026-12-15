import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { apiFetch, apiHeaders, parseJsonSafe, UnauthorizedError } from '../app/utils/api';

describe('web api utility', () => {
  it('apiHeaders sets Content-Type application/json and merges extra headers', () => {
    assert.deepEqual(apiHeaders({ 'X-Test': '1' }), {
      'Content-Type': 'application/json',
      'X-Test': '1',
    });
  });

  it('apiFetch throws UnauthorizedError on HTTP 401 and returns response on HTTP 200', async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response('unauthorized', { status: 401 })) as typeof fetch;
      await assert.rejects(() => apiFetch('/api/backend/watchlist'), UnauthorizedError);

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch;
      const res = await apiFetch('/api/backend/watchlist');
      assert.equal(res.status, 200);
      assert.deepEqual(await parseJsonSafe(res), { ok: true });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('parseJsonSafe handles 204, empty body, and invalid JSON gracefully', async () => {
    assert.equal(await parseJsonSafe(new Response(null, { status: 204 })), null);
    assert.equal(await parseJsonSafe(new Response('', { status: 200 })), null);
    assert.equal(await parseJsonSafe(new Response('<html>502</html>', { status: 502 })), null);
    assert.deepEqual(
      await parseJsonSafe<{ id: string }>(new Response(JSON.stringify({ id: 'abc' }), { status: 200 })),
      { id: 'abc' }
    );
  });
});
