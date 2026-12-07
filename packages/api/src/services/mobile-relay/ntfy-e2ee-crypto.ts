import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

export const RELAY_VERSION = 1;
// ntfy's 4096-byte message cap applies to the Base64 envelope, not just the
// compressed bytes. 2400 B leaves room for JSON + Base64 expansion + GCM tag.
export const RELAY_FRAME_BYTES = 2400;
export const RELAY_MAX_PARTS = 8;
export const RELAY_MAX_CLOCK_SKEW_MS = 120_000;

export type RelayDirection = 'up' | 'down';

export interface RelayEnvelope {
  v: 1;
  kid: string;
  msgId: string;
  part: number;
  total: number;
  seq: number;
  ts: number;
  iv: string;
  ct: string;
}

export interface RelayChannels {
  alertTopic: string | null;
  upTopic: string;
  downTopic: string;
  upKey: Buffer;
  downKey: Buffer;
}

export interface RelayOpenResult {
  payload?: unknown;
  complete: boolean;
  pendingParts: number;
  total: number;
}

function topicFor(masterSecret: Buffer, purpose: 'up' | 'down'): string {
  const digest = createHmac('sha256', masterSecret).update(`topic:${purpose}`).digest('base64url');
  return `clw1${purpose[0]}_${digest.slice(0, 22)}`;
}

function deriveKey(masterSecret: Buffer, purpose: 'up' | 'down'): Buffer {
  return Buffer.from(
    hkdfSync('sha256', masterSecret, Buffer.alloc(32), Buffer.from(`clowder-relay-v1:${purpose}`), 32),
  );
}

export function deriveRelayChannels(masterSecret: Buffer, alertTopic: string | null = null): RelayChannels {
  if (masterSecret.length !== 32) throw new Error('relay masterSecret must be 32 bytes');
  return {
    alertTopic,
    upTopic: topicFor(masterSecret, 'up'),
    downTopic: topicFor(masterSecret, 'down'),
    upKey: deriveKey(masterSecret, 'up'),
    downKey: deriveKey(masterSecret, 'down'),
  };
}

function aad(direction: RelayDirection, kid: string, seq: number, ts: number, part: number, total: number): Buffer {
  return Buffer.from(`${direction}:${kid}:${seq}:${ts}:${part}:${total}`, 'utf8');
}

function assertEnvelopeBase(envelope: RelayEnvelope): void {
  if (envelope.v !== RELAY_VERSION) throw new Error('unsupported relay envelope version');
  if (!envelope.kid || !envelope.msgId) throw new Error('relay envelope identity missing');
  if (!Number.isInteger(envelope.part) || !Number.isInteger(envelope.total)) throw new Error('invalid relay part');
  if (envelope.total < 1 || envelope.total > RELAY_MAX_PARTS) throw new Error('relay fragment count out of range');
  if (envelope.part < 1 || envelope.part > envelope.total) throw new Error('relay fragment index out of range');
  if (!Number.isInteger(envelope.seq) || envelope.seq < 0) throw new Error('invalid relay sequence');
  if (!Number.isFinite(envelope.ts)) throw new Error('invalid relay timestamp');
}

export class RelayReplayWindow {
  private maxSeq = -1;
  private readonly seen = new Set<string>();
  private readonly span: number;
  public constructor(span = 64) {
    this.span = span;
  }

  accept(seq: number, iv: string, part: number): void {
    const key = `${seq}:${iv}:${part}`;
    if (this.seen.has(key)) throw new Error('relay envelope replayed');
    if (seq < this.maxSeq - this.span) throw new Error('relay sequence outside replay window');
    this.seen.add(key);
    if (seq > this.maxSeq) this.maxSeq = seq;
    // Bound memory while preserving a meaningful out-of-order window.
    if (this.seen.size > 512) {
      const cutoff = this.maxSeq - this.span;
      for (const item of this.seen) {
        const itemSeq = Number(item.split(':', 1)[0]);
        if (Number.isFinite(itemSeq) && itemSeq < cutoff) this.seen.delete(item);
      }
    }
  }

  reset(): void {
    this.maxSeq = -1;
    this.seen.clear();
  }
}

interface PendingAssembly {
  total: number;
  parts: Map<number, Buffer>;
  ts: number;
}

export class NtfyRelayCipher {
  readonly channels: RelayChannels;
  private readonly assembler = new Map<string, PendingAssembly>();
  private readonly replay = new Map<RelayDirection, RelayReplayWindow>();

  public constructor(masterSecret: Buffer, options: { alertTopic?: string | null } = {}) {
    this.channels = deriveRelayChannels(masterSecret, options.alertTopic ?? null);
    this.replay.set('up', new RelayReplayWindow());
    this.replay.set('down', new RelayReplayWindow());
  }

  seal(
    direction: RelayDirection,
    payload: unknown,
    input: { kid: string; seq: number; msgId?: string; ts?: number },
  ): RelayEnvelope[] {
    const json = Buffer.from(JSON.stringify(payload), 'utf8');
    const compressed = deflateRawSync(json);
    const total = Math.max(1, Math.ceil(compressed.length / RELAY_FRAME_BYTES));
    if (total > RELAY_MAX_PARTS) throw new Error('relay payload exceeds maximum fragment count');
    const key = direction === 'up' ? this.channels.upKey : this.channels.downKey;
    const ts = input.ts ?? Date.now();
    const msgId = input.msgId ?? `m_${randomBytes(12).toString('base64url')}`;
    const envelopes: RelayEnvelope[] = [];
    for (let part = 1; part <= total; part++) {
      const chunk = compressed.subarray((part - 1) * RELAY_FRAME_BYTES, part * RELAY_FRAME_BYTES);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(aad(direction, input.kid, input.seq, ts, part, total));
      const ct = Buffer.concat([cipher.update(chunk), cipher.final(), cipher.getAuthTag()]);
      envelopes.push({
        v: RELAY_VERSION,
        kid: input.kid,
        msgId,
        part,
        total,
        seq: input.seq,
        ts,
        iv: iv.toString('base64url'),
        ct: ct.toString('base64url'),
      });
    }
    return envelopes;
  }

  open(direction: RelayDirection, envelope: RelayEnvelope, now = Date.now()): RelayOpenResult {
    assertEnvelopeBase(envelope);
    if (Math.abs(now - envelope.ts) > RELAY_MAX_CLOCK_SKEW_MS) throw new Error('relay timestamp outside allowed skew');
    const replay = this.replay.get(direction);
    if (!replay) throw new Error('invalid relay direction');
    replay.accept(envelope.seq, envelope.iv, envelope.part);
    const key = direction === 'up' ? this.channels.upKey : this.channels.downKey;
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64url'));
    decipher.setAAD(aad(direction, envelope.kid, envelope.seq, envelope.ts, envelope.part, envelope.total));
    const raw = Buffer.from(envelope.ct, 'base64url');
    const tag = raw.subarray(raw.length - 16);
    const ct = raw.subarray(0, raw.length - 16);
    decipher.setAuthTag(tag);
    let plain: Buffer;
    try {
      plain = Buffer.concat([decipher.update(ct), decipher.final()]);
    } catch {
      throw new Error('relay authentication failed');
    }
    if (envelope.total === 1) {
      return { payload: JSON.parse(inflateRawSync(plain).toString('utf8')), complete: true, pendingParts: 0, total: 1 };
    }
    const assemblyKey = `${direction}:${envelope.kid}:${envelope.seq}:${envelope.msgId}`;
    let assembly = this.assembler.get(assemblyKey);
    if (!assembly) {
      assembly = { total: envelope.total, parts: new Map(), ts: envelope.ts };
      this.assembler.set(assemblyKey, assembly);
    }
    if (assembly.total !== envelope.total) throw new Error('relay fragment total changed');
    if (assembly.parts.has(envelope.part)) throw new Error('relay fragment duplicated');
    assembly.parts.set(envelope.part, plain);
    if (assembly.parts.size < assembly.total) {
      return { complete: false, pendingParts: assembly.parts.size, total: assembly.total };
    }
    const ordered = Buffer.concat(
      Array.from({ length: assembly.total }, (_, index) => {
        const chunk = assembly.parts.get(index + 1);
        if (!chunk) throw new Error('relay fragment missing');
        return chunk;
      }),
    );
    this.assembler.delete(assemblyKey);
    return {
      payload: JSON.parse(inflateRawSync(ordered).toString('utf8')),
      complete: true,
      pendingParts: 0,
      total: assembly.total,
    };
  }

  reset(): void {
    this.assembler.clear();
    for (const replay of this.replay.values()) replay.reset();
  }
}
