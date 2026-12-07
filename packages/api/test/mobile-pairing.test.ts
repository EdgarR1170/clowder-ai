import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import fastifyCookie from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  browserSessionForCookies,
  resetBrowserSessionsForTests,
  SESSION_COOKIE_NAME,
  sessionAuthPlugin,
  sessionRoute,
} from '../src/infrastructure/session-auth.js';
import { mobilePairingRoutes, resetMobilePairingStateForTests } from '../src/routes/mobile-pairing.js';

const OWNER = 'owner-1';
const LOCAL = { remoteAddress: '127.0.0.1' } as const;
const REMOTE = { remoteAddress: '100.64.0.2' } as const;

function cookieValue(response: { headers: Record<string, string | string[] | undefined> }): string {
  const raw = response.headers['set-cookie'];
  const text = Array.isArray(raw) ? raw.join('\n') : String(raw ?? '');
  const match = new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`).exec(text);
  assert.ok(match?.[1], `expected ${SESSION_COOKIE_NAME} cookie`);
  return match[1];
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: OWNER });
  await app.register(mobilePairingRoutes, { ownerUserId: OWNER, publicOrigin: 'https://pc.tailnet.ts.net' });
  await app.ready();
  return app;
}

async function localSession(app: FastifyInstance): Promise<{ cookie: string; csrf: string }> {
  const response = await app.inject({ method: 'GET', url: '/api/session', ...LOCAL });
  assert.equal(response.statusCode, 200);
  const body = response.json() as { csrfToken: string; paired: boolean; isLocalOwner: boolean };
  assert.equal(body.paired, true);
  assert.equal(body.isLocalOwner, true);
  return { cookie: cookieValue(response), csrf: body.csrfToken };
}

async function remoteSession(app: FastifyInstance): Promise<{ cookie: string; csrf: string }> {
  const response = await app.inject({
    method: 'GET',
    url: '/api/session',
    ...REMOTE,
    headers: { 'x-forwarded-for': '100.64.0.2', 'x-forwarded-proto': 'https' },
  });
  assert.equal(response.statusCode, 200);
  const body = response.json() as { csrfToken: string; paired: boolean; deviceKind: string };
  assert.equal(body.paired, false);
  assert.equal(body.deviceKind, 'remote-default');
  return { cookie: cookieValue(response), csrf: body.csrfToken };
}

beforeEach(() => {
  resetBrowserSessionsForTests();
  resetMobilePairingStateForTests();
});

test('offers are loopback-owner only; redeem rotates the cookie and preserves minimum privilege', async () => {
  const app = await buildApp();
  try {
    const pc = await localSession(app);
    const offer = await app.inject({
      method: 'POST',
      url: '/api/mobile-pairing/offers',
      ...LOCAL,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${pc.cookie}`, 'x-csrf-token': pc.csrf },
    });
    assert.equal(offer.statusCode, 200);
    const offerBody = offer.json() as { pairUrl: string; publicOriginConfigured: boolean };
    assert.equal(offerBody.publicOriginConfigured, true);
    const code = new URL(offerBody.pairUrl.replace('/pair#', '/pair?')).searchParams.get('code');
    assert.ok(code);

    const phone = await remoteSession(app);
    const remoteOffer = await app.inject({
      method: 'POST',
      url: '/api/mobile-pairing/offers',
      ...REMOTE,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${phone.cookie}`, 'x-csrf-token': phone.csrf },
    });
    assert.equal(remoteOffer.statusCode, 403);

    const redeem = await app.inject({
      method: 'POST',
      url: '/api/mobile-pairing/redeem',
      ...REMOTE,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${phone.cookie}`,
        'x-csrf-token': phone.csrf,
        'x-forwarded-proto': 'https',
      },
      payload: { code, deviceLabel: 'Android Chrome (Pixel)' },
    });
    assert.equal(redeem.statusCode, 200);
    const nextCookie = cookieValue(redeem);
    assert.notEqual(nextCookie, phone.cookie);
    const paired = browserSessionForCookies({ [SESSION_COOKIE_NAME]: nextCookie });
    assert.equal(paired?.userId, OWNER);
    assert.equal(paired?.isLocalOwner, false);
    assert.equal(paired?.device?.kind, 'mobile-paired');
    assert.equal(browserSessionForCookies({ [SESSION_COOKIE_NAME]: phone.cookie }), null);

    const highRisk = await app.inject({
      method: 'POST',
      url: '/api/mobile-pairing/offers',
      ...REMOTE,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${nextCookie}`,
        'x-csrf-token': (
          await app.inject({
            method: 'GET',
            url: '/api/session',
            ...REMOTE,
            headers: { cookie: `${SESSION_COOKIE_NAME}=${nextCookie}` },
          })
        ).json().csrfToken,
      },
    });
    assert.equal(highRisk.statusCode, 403);

    const replaySession = await remoteSession(app);
    const replay = await app.inject({
      method: 'POST',
      url: '/api/mobile-pairing/redeem',
      ...REMOTE,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${replaySession.cookie}`, 'x-csrf-token': replaySession.csrf },
      payload: { code },
    });
    assert.equal(replay.statusCode, 400);

    const devices = await app.inject({
      method: 'GET',
      url: '/api/mobile-pairing/devices',
      ...LOCAL,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${pc.cookie}` },
    });
    assert.equal(devices.statusCode, 200);
    const deviceList = devices.json() as { devices: Array<{ deviceId: string; deviceLabel: string }> };
    assert.equal(deviceList.devices.length, 1);
    assert.match(deviceList.devices[0].deviceLabel, /Android/);

    const revoked = await app.inject({
      method: 'DELETE',
      url: `/api/mobile-pairing/devices/${encodeURIComponent(deviceList.devices[0].deviceId)}`,
      ...LOCAL,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${pc.cookie}`, 'x-csrf-token': pc.csrf },
    });
    assert.equal(revoked.statusCode, 200);
    assert.equal(browserSessionForCookies({ [SESSION_COOKIE_NAME]: nextCookie }), null);

    const afterRevoke = await app.inject({
      method: 'GET',
      url: '/api/mobile-pairing/devices',
      ...LOCAL,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${pc.cookie}` },
    });
    assert.deepEqual(afterRevoke.json(), { devices: [] });
  } finally {
    await app.close();
  }
});

test('five wrong codes lock out even a subsequent correct code', async () => {
  const app = await buildApp();
  try {
    const pc = await localSession(app);
    const offer = await app.inject({
      method: 'POST',
      url: '/api/mobile-pairing/offers',
      ...LOCAL,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${pc.cookie}`, 'x-csrf-token': pc.csrf },
    });
    const pairUrl = (offer.json() as { pairUrl: string }).pairUrl;
    const code = new URL(pairUrl.replace('/pair#', '/pair?')).searchParams.get('code');
    assert.ok(code);

    const phone = await remoteSession(app);
    for (let i = 0; i < 5; i++) {
      const wrong = await app.inject({
        method: 'POST',
        url: '/api/mobile-pairing/redeem',
        ...REMOTE,
        headers: { cookie: `${SESSION_COOKIE_NAME}=${phone.cookie}`, 'x-csrf-token': phone.csrf },
        payload: { code: `wrong-${i}` },
      });
      assert.equal(wrong.statusCode, 400);
    }
    const correct = await app.inject({
      method: 'POST',
      url: '/api/mobile-pairing/redeem',
      ...REMOTE,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${phone.cookie}`, 'x-csrf-token': phone.csrf },
      payload: { code },
    });
    assert.equal(correct.statusCode, 400);
  } finally {
    await app.close();
  }
});
