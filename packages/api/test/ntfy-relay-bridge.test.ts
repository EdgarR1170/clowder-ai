import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { NtfyRelayCipher } from '../src/services/mobile-relay/ntfy-e2ee-crypto.js';
import { NtfyRelayBridge } from '../src/services/mobile-relay/ntfy-relay-bridge.js';

const KID = 'dev_test';

function harness() {
  const master = randomBytes(32);
  const phone = new NtfyRelayCipher(master);
  const calls: string[] = [];
  const rpc = {
    'sync.request': async () => {
      calls.push('sync.request');
      return { type: 'snapshot', cats: [], decisions: [], threads: [], concierge: { threadId: 'c1', messages: [] } };
    },
    'concierge.send': async () => {
      calls.push('concierge.send');
      return { type: 'ack', threadId: 'c1' };
    },
    'decision.resolve': async () => {
      calls.push('decision.resolve');
      return { type: 'ack' };
    },
    'thread.fetch': async () => {
      calls.push('thread.fetch');
      return { type: 'thread', threadId: 't1', messages: [] };
    },
    'thread.send': async () => {
      calls.push('thread.send');
      return { type: 'ack', threadId: 't1' };
    },
  };
  const sends: Array<Record<string, unknown>> = [];
  const bridge = new NtfyRelayBridge({
    serverUrl: 'https://ntfy.example',
    pocketShellUrl: 'https://pocket.example/pocket/index.html',
    cipher: new NtfyRelayCipher(master),
    rpc,
    fetchImpl: (async (_url, init) => {
      sends.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
    sleep: async () => {},
  });
  bridge.registerDevice({ kid: KID, label: 'test', createdAt: new Date().toISOString(), lastSeq: 0 });
  return { phone, bridge, calls, sends };
}

test('dispatches only the five whitelisted operations and publishes a downlink result', async () => {
  const { phone, bridge, calls, sends } = harness();
  const envelope = phone.seal(
    'up',
    { op: 'thread.send', args: { threadId: 't1', text: '你好', clientMsgId: 'c1' } },
    { kid: KID, seq: 1 },
  )[0]!;
  await bridge.handleEnvelope(envelope);
  assert.deepEqual(calls, ['thread.send']);
  assert.equal(sends.length, 1);
  assert.match(sends[0]!.topic as string, /^clw1d_/);
});

test('rejects unknown operations, replayed envelopes and revoked devices', async () => {
  const { phone, bridge, calls } = harness();
  const unknown = phone.seal('up', { op: 'shell.exec', args: {} }, { kid: KID, seq: 1 })[0]!;
  await assert.rejects(() => bridge.handleEnvelope(unknown), /not allowed/);
  assert.deepEqual(calls, []);

  const valid = phone.seal('up', { op: 'sync.request', args: {} }, { kid: KID, seq: 2 })[0]!;
  await bridge.handleEnvelope(valid);
  await assert.rejects(() => bridge.handleEnvelope(valid), /replayed/);

  bridge.revokeDevice(KID);
  const afterRevoke = phone.seal('up', { op: 'sync.request', args: {} }, { kid: KID, seq: 3 })[0]!;
  await assert.rejects(() => bridge.handleEnvelope(afterRevoke), /revoked/);
});

test('fragmented uplink is reassembled before dispatch', async () => {
  const { phone, bridge, calls } = harness();
  const text = randomBytes(12_000).toString('hex');
  const envelopes = phone.seal(
    'up',
    { op: 'thread.send', args: { threadId: 't1', text, clientMsgId: 'c2' } },
    { kid: KID, seq: 4 },
  );
  assert.ok(envelopes.length > 1);
  for (const envelope of envelopes) await bridge.handleEnvelope(envelope);
  assert.deepEqual(calls, ['thread.send']);
});
