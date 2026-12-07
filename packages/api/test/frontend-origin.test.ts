import assert from 'node:assert/strict';
import test from 'node:test';
import { getMobilePublicOrigin, isOriginAllowed, resolveFrontendCorsOrigins } from '../src/config/frontend-origin.js';

test('mobile public origin admits only HTTPS or Tailscale CGNAT origins', () => {
  const env = { MOBILE_PUBLIC_ORIGIN: 'https://my-pc.tailnet.ts.net/' } as NodeJS.ProcessEnv;
  const origins = resolveFrontendCorsOrigins(env);
  assert.ok(isOriginAllowed('https://my-pc.tailnet.ts.net', origins));
  assert.equal(getMobilePublicOrigin(env), 'https://my-pc.tailnet.ts.net');
  assert.ok(!isOriginAllowed('https://evil.example.com', origins));
  assert.ok(!isOriginAllowed('http://example.com', origins));
});

test('mobile origin accepts a Tailscale CGNAT HTTP origin but rejects wildcard', () => {
  const tailscale = { MOBILE_PUBLIC_ORIGIN: 'http://100.64.0.8:3003' } as NodeJS.ProcessEnv;
  assert.ok(isOriginAllowed('http://100.64.0.8:3003', resolveFrontendCorsOrigins(tailscale)));
  assert.equal(getMobilePublicOrigin({ MOBILE_PUBLIC_ORIGIN: '*' } as NodeJS.ProcessEnv), null);
  assert.equal(
    getMobilePublicOrigin({ MOBILE_PUBLIC_ORIGIN: 'https://evil.example.com/path' } as NodeJS.ProcessEnv),
    null,
  );
});

test('EXTRA_FRONTEND_ORIGINS is comma-separated and validated', () => {
  const env = {
    EXTRA_FRONTEND_ORIGINS: 'https://one.tailnet.ts.net, http://public.example.com, http://100.64.0.2:3003',
  } as NodeJS.ProcessEnv;
  const origins = resolveFrontendCorsOrigins(env);
  assert.ok(isOriginAllowed('https://one.tailnet.ts.net', origins));
  assert.ok(isOriginAllowed('http://100.64.0.2:3003', origins));
  assert.ok(!isOriginAllowed('http://public.example.com', origins));
});
