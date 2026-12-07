import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { createMobileRelayRpc, selectFallbackCat } from '../src/services/mobile-relay/mobile-relay-rpc.js';

test('selectFallbackCat prefers an available duty cat, then the first available cat', () => {
  const cats = [
    { id: 'offline', available: false },
    { id: 'duty', available: true },
    { id: 'second', available: true },
  ];
  assert.equal(selectFallbackCat(cats, [], 'duty', '你好'), 'duty');
  assert.equal(selectFallbackCat(cats, ['second'], 'duty', '你好'), 'second');
  assert.equal(selectFallbackCat(cats, [], null, '你好'), 'duty');
  assert.equal(selectFallbackCat(cats, [], null, '@second 帮我看下'), null);
  assert.equal(selectFallbackCat([{ id: 'x', available: false }], [], null, '你好'), null);
  assert.equal(
    selectFallbackCat(
      [
        { id: 'momo', roster: { available: false }, accountRef: 'kimi-code' },
        { id: 'jinge', roster: { available: true } },
      ],
      [],
      null,
      '你好',
    ),
    'jinge',
  );
});

test('concierge.send injects an available cat mention when the owner did not @ anyone', async () => {
  const app = Fastify({ logger: false });
  const posted: Array<Record<string, unknown>> = [];
  app.post('/api/concierge/thread', async () => ({ threadId: 'concierge-1' }));
  app.get('/api/messages', async () => ({ messages: [] }));
  app.get('/api/cats', async () => ({
    cats: [
      { id: 'momo', roster: { available: false }, accountRef: 'kimi-code' },
      { id: 'jinge', roster: { available: true } },
      { id: 'siamese', roster: { available: true } },
    ],
  }));
  app.get('/api/concierge/config', async () => ({ config: { dutyCatProfileId: 'siamese' } }));
  app.get('/api/threads/:id', async () => ({ preferredCats: [] }));
  app.post('/api/messages', async (request) => {
    posted.push(request.body as Record<string, unknown>);
    return { id: 'msg-1' };
  });
  await app.ready();
  try {
    const rpc = createMobileRelayRpc(app, 'owner-1');
    const clientMsgId = '11111111-1111-4111-8111-111111111111';
    const result = await rpc['concierge.send']({ text: '帮我看看这个', clientMsgId });
    assert.deepEqual(result, { type: 'ack', threadId: 'concierge-1', clientMsgId });
    assert.equal(posted.length, 1);
    assert.deepEqual(posted[0]?.mentions, ['siamese']);
    assert.equal(posted[0]?.threadId, 'concierge-1');
    assert.equal(posted[0]?.idempotencyKey, clientMsgId);

    await rpc['concierge.send']({ text: '@maine 帮我看下', clientMsgId: 'client-2' });
    assert.equal(posted[1]?.mentions, undefined);
    assert.match(
      String(posted[1]?.idempotencyKey),
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  } finally {
    await app.close();
  }
});
