import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import fastifyCookie from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  resetBrowserSessionsForTests,
  SESSION_COOKIE_NAME,
  sessionAuthPlugin,
  sessionRoute,
  sessionStore,
} from '../src/infrastructure/session-auth.js';
import { unpairedGatekeeperPlugin } from '../src/infrastructure/unpaired-gatekeeper.js';
import { SocketManager } from '../src/infrastructure/websocket/SocketManager.js';
import { mobileTunnelRoutes } from '../src/routes/mobile-tunnel.js';
import { isDirectLoopbackRequest } from '../src/utils/loopback-request.js';

const OWNER = 'owner-1';
const REMOTE = {
  remoteAddress: '100.64.0.2',
  headers: {
    'x-forwarded-for': '100.64.0.2',
    'x-forwarded-proto': 'https',
  },
} as const;

let app: FastifyInstance | undefined;
let socketManager: SocketManager | undefined;

async function buildApp(): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  await instance.register(fastifyCookie);
  await instance.register(sessionAuthPlugin);
  await instance.register(unpairedGatekeeperPlugin);
  await instance.register(sessionRoute, { ownerUserId: OWNER });
  await instance.register(mobileTunnelRoutes, { ownerUserId: OWNER });
  instance.get('/api/threads', async () => ({ ok: true, resource: 'threads' }));
  instance.get('/api/cats', async () => ({ ok: true, resource: 'cats' }));
  instance.get('/api/concierge/thread', async () => ({ ok: true, resource: 'concierge' }));
  instance.get('/api/health', async () => ({ status: 'ok' }));
  instance.post('/api/mobile-pairing/redeem', async (_request, reply) => reply.code(204).send());
  instance.get('/uploads/:file', async () => ({ ok: true, resource: 'upload' }));
  instance.get('/api/local-only', async (request, reply) => {
    if (!isDirectLoopbackRequest(request)) return reply.code(403).send({ error: 'loopback required' });
    return { ok: true };
  });
  await instance.ready();
  return instance;
}

function cookieHeader(token: string): string {
  return `${SESSION_COOKIE_NAME}=${token}`;
}

function mobileToken(): string {
  return sessionStore.create(OWNER, {
    localOwner: false,
    device: { kind: 'mobile-paired', deviceId: 'dev-gate-test', deviceLabel: 'Gate test phone' },
  });
}

beforeEach(() => {
  resetBrowserSessionsForTests();
});

afterEach(async () => {
  socketManager?.close();
  socketManager = undefined;
  await app?.close();
  app = undefined;
});

test('remote unpaired requests are 401 on all data APIs, uploads and unknown API paths', async () => {
  app = await buildApp();
  const unpaired = sessionStore.create('unpaired-user', {
    localOwner: false,
    device: { kind: 'remote-default' },
  });
  for (const path of ['/api/threads', '/api/cats', '/api/concierge/thread', '/api/not-found']) {
    const noCookie = await app.inject({ method: 'GET', url: path, ...REMOTE });
    assert.equal(noCookie.statusCode, 401, `${path} without session`);
    assert.deepEqual(noCookie.json(), { error: 'Device pairing required' });
    const unpairedCookie = await app.inject({
      method: 'GET',
      url: path,
      ...REMOTE,
      headers: { ...REMOTE.headers, cookie: cookieHeader(unpaired) },
    });
    assert.equal(unpairedCookie.statusCode, 401, `${path} with unpaired cookie`);
  }
  const upload = await app.inject({
    method: 'GET',
    url: '/uploads/secret.png',
    ...REMOTE,
    headers: { ...REMOTE.headers, cookie: cookieHeader(unpaired) },
  });
  assert.equal(upload.statusCode, 401);
});

test('protocol endpoints, health, loopback and paired mobile preserve legitimate access', async () => {
  app = await buildApp();
  const unpaired = sessionStore.create('unpaired-user', {
    localOwner: false,
    device: { kind: 'remote-default' },
  });
  const paired = mobileToken();

  const bootstrap = await app.inject({ method: 'GET', url: '/api/session', ...REMOTE });
  assert.equal(bootstrap.statusCode, 200);
  assert.equal(bootstrap.json().userId, 'unpaired-user');
  assert.equal(bootstrap.json().paired, false);

  const health = await app.inject({ method: 'GET', url: '/api/health', ...REMOTE });
  assert.equal(health.statusCode, 200);

  const redeem = await app.inject({ method: 'POST', url: '/api/mobile-pairing/redeem', ...REMOTE });
  assert.equal(redeem.statusCode, 204);

  const local = await app.inject({ method: 'GET', url: '/api/threads' });
  assert.equal(local.statusCode, 200);

  const mobileData = await app.inject({
    method: 'GET',
    url: '/api/concierge/thread',
    ...REMOTE,
    headers: { ...REMOTE.headers, cookie: cookieHeader(paired) },
  });
  assert.equal(mobileData.statusCode, 200);

  const mobileUpload = await app.inject({
    method: 'GET',
    url: '/uploads/photo.png',
    ...REMOTE,
    headers: { ...REMOTE.headers, cookie: cookieHeader(paired) },
  });
  assert.equal(mobileUpload.statusCode, 200);

  const mobileLocalOnly = await app.inject({
    method: 'GET',
    url: '/api/local-only',
    ...REMOTE,
    headers: { ...REMOTE.headers, cookie: cookieHeader(paired) },
  });
  assert.equal(mobileLocalOnly.statusCode, 403);

  const unpairedLocalOnly = await app.inject({
    method: 'GET',
    url: '/api/local-only',
    ...REMOTE,
    headers: { ...REMOTE.headers, cookie: cookieHeader(unpaired) },
  });
  assert.equal(unpairedLocalOnly.statusCode, 401);
});

test('tunnel status is local-owner only and reports the gate as enabled', async () => {
  app = await buildApp();
  const local = await app.inject({ method: 'GET', url: '/api/session' });
  assert.equal(local.statusCode, 200);
  const token = local.headers['set-cookie']?.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`))?.[1];
  assert.ok(token, 'local session cookie');
  const localStatus = await app.inject({
    method: 'GET',
    url: '/api/mobile-tunnel/status',
    headers: { cookie: cookieHeader(token) },
  });
  assert.equal(localStatus.statusCode, 200);
  assert.equal(localStatus.json().gateEnabled, true);
  const mobile = mobileToken();
  const remoteStatus = await app.inject({
    method: 'GET',
    url: '/api/mobile-tunnel/status',
    ...REMOTE,
    headers: { ...REMOTE.headers, cookie: cookieHeader(mobile) },
  });
  assert.equal(remoteStatus.statusCode, 403);
});

test('Socket.IO handshake rejects remote unpaired sessions but accepts a paired mobile cookie', async () => {
  app = await buildApp();
  socketManager = new SocketManager(app.server);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const unpaired = sessionStore.create('unpaired-user', {
    localOwner: false,
    device: { kind: 'remote-default' },
  });
  const paired = mobileToken();

  const rejected = await fetch(`${base}/socket.io/?EIO=4&transport=polling`, {
    headers: { 'x-forwarded-for': '100.64.0.2', cookie: cookieHeader(unpaired) },
  });
  assert.notEqual(rejected.status, 200);
  assert.match(await rejected.text(), /Device pairing required/);

  const accepted = await fetch(`${base}/socket.io/?EIO=4&transport=polling`, {
    headers: { 'x-forwarded-for': '100.64.0.2', cookie: cookieHeader(paired) },
  });
  assert.equal(accepted.status, 200);
  assert.match(await accepted.text(), /sid/);
});
