import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import {
  deriveRelayChannels,
  NtfyRelayCipher,
  RELAY_FRAME_BYTES,
  RELAY_MAX_CLOCK_SKEW_MS,
} from '../src/services/mobile-relay/ntfy-e2ee-crypto.js';

test('HKDF derives isolated topics and separate uplink/downlink keys', () => {
  const master = randomBytes(32);
  const channels = deriveRelayChannels(master, 'alert-topic');
  assert.match(channels.upTopic, /^clw1u_/);
  assert.match(channels.downTopic, /^clw1d_/);
  assert.notEqual(channels.upTopic, channels.downTopic);
  assert.notDeepEqual(channels.upKey, channels.downKey);
  assert.equal(channels.upKey.length, 32);
  assert.equal(channels.downKey.length, 32);
  assert.equal(channels.alertTopic, 'alert-topic');
  assert.throws(() => deriveRelayChannels(randomBytes(16)), /32 bytes/);
});

test('encrypts and decrypts a normal downlink payload', () => {
  const master = randomBytes(32);
  const sender = new NtfyRelayCipher(master);
  const receiver = new NtfyRelayCipher(master);
  const [envelope] = sender.seal('down', { type: 'snapshot', text: '猫猫在线 🐾' }, { kid: 'dev_1', seq: 1 });
  assert.ok(envelope);
  const opened = receiver.open('down', envelope);
  assert.equal(opened.complete, true);
  assert.deepEqual(opened.payload, { type: 'snapshot', text: '猫猫在线 🐾' });
});

test('splits payloads over 3.2KB into at most 8 authenticated fragments and reassembles them', () => {
  const master = randomBytes(32);
  const sender = new NtfyRelayCipher(master);
  const receiver = new NtfyRelayCipher(master);
  const text = randomBytes(12_000).toString('hex');
  const envelopes = sender.seal('down', { text }, { kid: 'dev_frag', seq: 7, msgId: 'm_frag' });
  assert.ok(envelopes.length > 1);
  assert.ok(envelopes.length <= 8);
  assert.ok(JSON.stringify(envelopes).length > RELAY_FRAME_BYTES);
  const results = envelopes.map((envelope) => receiver.open('down', envelope));
  assert.equal(results.at(-1)?.complete, true);
  assert.deepEqual(results.at(-1)?.payload, { text });
});

test('rejects expired timestamps, tampered ciphertext, duplicates and missing fragments', () => {
  const master = randomBytes(32);
  const sender = new NtfyRelayCipher(master);
  const receiver = new NtfyRelayCipher(master);
  const stale = sender.seal(
    'down',
    { ok: true },
    { kid: 'dev_1', seq: 2, ts: Date.now() - RELAY_MAX_CLOCK_SKEW_MS - 1 },
  )[0]!;
  assert.throws(() => receiver.open('down', stale), /timestamp/);

  const valid = sender.seal('down', { ok: true }, { kid: 'dev_1', seq: 3 })[0]!;
  const tampered = { ...valid, ct: `${valid.ct.slice(0, -2)}AA` };
  assert.throws(() => receiver.open('down', tampered), /authentication/);

  const replay = new NtfyRelayCipher(master);
  const first = sender.seal('down', { once: true }, { kid: 'dev_1', seq: 4 })[0]!;
  replay.open('down', first);
  assert.throws(() => replay.open('down', first), /replayed/);

  const fragmented = sender.seal(
    'down',
    { text: randomBytes(20_000).toString('hex') },
    { kid: 'dev_1', seq: 5, msgId: 'm_missing' },
  );
  assert.ok(fragmented.length > 1);
  const partial = fragmented.slice(1).map((envelope) => replay.open('down', envelope));
  assert.equal(
    partial.every((result) => !result.complete),
    true,
  );
});
