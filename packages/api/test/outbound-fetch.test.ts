import assert from 'node:assert/strict';
import test from 'node:test';
import { createOutboundFetch, resolveOutboundProxy } from '../src/infrastructure/outbound-fetch.js';

test('outbound proxy resolution honors env, Windows registry and loopback bypass', () => {
  assert.deepEqual(
    resolveOutboundProxy('https://ntfy.sh/v1/health', {
      env: { HTTPS_PROXY: 'http://127.0.0.1:10793' },
      platform: 'linux',
    }),
    { url: 'http://127.0.0.1:10793', source: 'env' },
  );
  assert.deepEqual(
    resolveOutboundProxy('https://ntfy.sh/v1/health', {
      env: {},
      platform: 'win32',
      readWindowsProxy: () => 'http://127.0.0.1:10793',
    }),
    { url: 'http://127.0.0.1:10793', source: 'windows-registry' },
  );
  assert.equal(
    resolveOutboundProxy('http://127.0.0.1:3014/api/health', {
      env: { HTTPS_PROXY: 'http://127.0.0.1:10793' },
      platform: 'win32',
      readWindowsProxy: () => 'http://127.0.0.1:10793',
    }),
    null,
  );
});

test('proxy-aware fetch attaches a dispatcher only for non-loopback targets', async () => {
  const calls: Array<{ url: string; dispatcher: unknown }> = [];
  const fetchImpl = createOutboundFetch({
    env: { HTTPS_PROXY: 'http://127.0.0.1:10793' },
    platform: 'linux',
    baseFetch: (async (input, init) => {
      calls.push({
        url: String(input),
        dispatcher: (init as (RequestInit & { dispatcher?: unknown }) | undefined)?.dispatcher,
      });
      return new Response('ok', { status: 200 });
    }) as typeof fetch,
  });
  await fetchImpl('https://ntfy.sh/v1/health');
  await fetchImpl('http://127.0.0.1:3014/api/health');
  assert.equal(calls[0]?.dispatcher !== undefined, true);
  assert.equal(calls[1]?.dispatcher, undefined);
});
