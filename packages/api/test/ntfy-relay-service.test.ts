import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NtfyRelayCipher } from '../src/services/mobile-relay/ntfy-e2ee-crypto.js';
import { NtfyRelayService } from '../src/services/mobile-relay/ntfy-relay-service.js';

const rpc = {
  'sync.request': async () => ({ type: 'snapshot', cats: [], decisions: [], threads: [] }),
  'concierge.send': async () => ({ type: 'ack' }),
  'decision.resolve': async () => ({ type: 'ack' }),
  'thread.fetch': async () => ({ type: 'thread', threadId: 't1', messages: [] }),
  'thread.send': async () => ({ type: 'ack' }),
};

function options(stateFile: string, fetchImpl: typeof fetch) {
  return {
    ownerUserId: 'owner-1',
    serverUrl: 'https://ntfy.example',
    pocketShellUrl: 'https://pocket.example/pocket/index.html',
    rpc,
    fetchImpl,
    stateFile,
    broadcastWindowMs: 5,
  };
}

test('persists paired devices and restores their bridges after a service restart', () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-state-'));
  const stateFile = join(root, 'mobile-relay.json');
  try {
    const first = new NtfyRelayService(options(stateFile, async () => new Response('{}', { status: 200 })));
    const pairing = first.createPairing('Persistence phone');
    assert.match(pairing.pocketUrl, /#relay=/);
    assert.equal(first.status().devices.length, 1);
    first.stopAll();

    const saved = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      devices: Array<{ kid: string; masterSecretB64: string }>;
    };
    assert.equal(saved.devices.length, 1);
    assert.equal(saved.devices[0]?.kid, pairing.kid);
    assert.equal(Buffer.from(saved.devices[0]!.masterSecretB64, 'base64url').length, 32);

    const restored = new NtfyRelayService(options(stateFile, async () => new Response('{}', { status: 200 })));
    assert.equal(restored.status().devices[0]?.kid, pairing.kid);
    assert.equal(restored.status().devices[0]?.label, 'Persistence phone');
    assert.equal(restored.revoke(pairing.kid), true);
    assert.equal(restored.status().devices.length, 0);
    const afterRevoke = JSON.parse(readFileSync(stateFile, 'utf8')) as { devices: unknown[] };
    assert.equal(afterRevoke.devices.length, 0);
    restored.stopAll();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('broadcastFrame coalesces messages into one encrypted downlink batch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-broadcast-'));
  const stateFile = join(root, 'mobile-relay.json');
  const sends: Array<Record<string, unknown>> = [];
  try {
    const service = new NtfyRelayService(
      options(stateFile, (async (_url, init) => {
        sends.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response('{}', { status: 200 });
      }) as typeof fetch),
    );
    const pairing = service.createPairing('Broadcast phone');
    const saved = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      devices: Array<{ masterSecretB64: string }>;
    };
    const master = Buffer.from(saved.devices[0]!.masterSecretB64, 'base64url');
    service.broadcastFrame({ type: 'message', threadId: 't1', message: { text: 'one' } }, 'm1');
    service.broadcastFrame({ type: 'turn_completed', threadId: 't1' }, 'm2');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(sends.length, 1);
    assert.match(String(sends[0]!.topic), /^clw1d_/);
    const envelope = JSON.parse(String(sends[0]!.message));
    const opened = new NtfyRelayCipher(master).open('down', envelope);
    assert.equal(opened.complete, true);
    assert.equal((opened.payload as { type: string }).type, 'batch');
    assert.equal((opened.payload as { frames: unknown[] }).frames.length, 2);
    assert.equal(service.status().devices[0]?.kid, pairing.kid);
    service.stopAll();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
