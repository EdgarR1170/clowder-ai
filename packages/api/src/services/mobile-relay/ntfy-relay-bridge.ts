import { NtfyRelayCipher, type RelayEnvelope } from './ntfy-e2ee-crypto.js';

export const RELAY_RPC_OPS = [
  'sync.request',
  'concierge.send',
  'decision.resolve',
  'thread.fetch',
  'thread.send',
] as const;

export type RelayRpcOp = (typeof RELAY_RPC_OPS)[number];

export interface RelayRpcPort {
  'sync.request'(payload: { activeThreadId?: string }): Promise<unknown> | unknown;
  'concierge.send'(payload: { text: string; clientMsgId: string }): Promise<unknown> | unknown;
  'decision.resolve'(payload: {
    decisionId: string;
    action: 'approve' | 'reject';
    note?: string;
  }): Promise<unknown> | unknown;
  'thread.fetch'(payload: { threadId: string; limit?: number }): Promise<unknown> | unknown;
  'thread.send'(payload: {
    threadId: string;
    text: string;
    mentions?: string[];
    clientMsgId: string;
  }): Promise<unknown> | unknown;
}

export interface RelayDevice {
  kid: string;
  label: string;
  createdAt: string;
  lastSeq: number;
}

export interface NtfyRelayBridgeOptions {
  serverUrl: string;
  pocketShellUrl: string;
  alertTopic?: string | null;
  cipher: NtfyRelayCipher;
  rpc: RelayRpcPort;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

function requireOp(payload: unknown): { op: RelayRpcOp; args: Record<string, unknown> } {
  if (!payload || typeof payload !== 'object') throw new Error('relay payload must be an object');
  const record = payload as Record<string, unknown>;
  const op = record.op;
  if (typeof op !== 'string' || !RELAY_RPC_OPS.includes(op as RelayRpcOp)) {
    throw new Error('relay operation is not allowed');
  }
  const args = record.args;
  if (!args || typeof args !== 'object') throw new Error('relay args must be an object');
  return { op: op as RelayRpcOp, args: args as Record<string, unknown> };
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`relay ${key} is required`);
  return value;
}

const sleepDefault = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Outbound-only ntfy relay. It never accepts a URL from the phone and only
 * dispatches the five fixed RPC operations to the injected service port.
 */
export class NtfyRelayBridge {
  private readonly options: Required<Pick<NtfyRelayBridgeOptions, 'serverUrl' | 'pocketShellUrl'>> &
    NtfyRelayBridgeOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly allowedKids = new Set<string>();
  private downSeq = 0;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;
  private cursor = '';

  public constructor(options: NtfyRelayBridgeOptions) {
    if (!/^https:\/\//.test(options.serverUrl)) throw new Error('relay server must use https://');
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.sleep = options.sleep ?? sleepDefault;
    this.now = options.now ?? Date.now;
  }

  registerDevice(device: RelayDevice): void {
    this.allowedKids.add(device.kid);
  }

  revokeDevice(kid: string): void {
    this.allowedKids.delete(kid);
  }

  async handleEnvelope(envelope: RelayEnvelope): Promise<unknown> {
    if (!this.allowedKids.has(envelope.kid)) throw new Error('relay device revoked');
    const opened = this.options.cipher.open('up', envelope, this.now());
    if (!opened.complete) return { pending: true, parts: opened.pendingParts };
    const { op, args } = requireOp(opened.payload);
    let result: unknown;
    switch (op) {
      case 'sync.request': {
        const active = args.activeThreadId;
        result = await this.options.rpc['sync.request']({
          ...(typeof active === 'string' && active ? { activeThreadId: active } : {}),
        });
        break;
      }
      case 'concierge.send':
        result = await this.options.rpc['concierge.send']({
          text: requireString(args, 'text'),
          clientMsgId: requireString(args, 'clientMsgId'),
        });
        break;
      case 'decision.resolve': {
        if (args.action !== 'approve' && args.action !== 'reject') throw new Error('relay action is invalid');
        result = await this.options.rpc['decision.resolve']({
          decisionId: requireString(args, 'decisionId'),
          action: args.action,
          ...(typeof args.note === 'string' && args.note ? { note: args.note } : {}),
        });
        break;
      }
      case 'thread.fetch': {
        const limit = typeof args.limit === 'number' ? Math.min(30, Math.max(1, Math.floor(args.limit))) : 30;
        result = await this.options.rpc['thread.fetch']({ threadId: requireString(args, 'threadId'), limit });
        break;
      }
      case 'thread.send': {
        const mentions = Array.isArray(args.mentions)
          ? args.mentions.filter((item): item is string => typeof item === 'string').slice(0, 20)
          : undefined;
        result = await this.options.rpc['thread.send']({
          threadId: requireString(args, 'threadId'),
          text: requireString(args, 'text'),
          ...(mentions?.length ? { mentions } : {}),
          clientMsgId: requireString(args, 'clientMsgId'),
        });
        break;
      }
      default:
        throw new Error('relay operation is not implemented');
    }
    const frame =
      result && typeof result === 'object' && 'type' in (result as Record<string, unknown>)
        ? result
        : { type: 'rpc_result', op, result };
    await this.publish(frame, envelope.kid);
    return result;
  }

  async publish(payload: unknown, kid: string): Promise<RelayEnvelope[]> {
    if (!this.allowedKids.has(kid)) throw new Error('relay device revoked');
    const envelopes = this.options.cipher.seal('down', payload, {
      kid,
      seq: ++this.downSeq,
      ts: this.now(),
    });
    for (const envelope of envelopes) {
      const response = await this.fetchImpl(`${this.options.serverUrl.replace(/\/+$/, '')}/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ topic: this.options.cipher.channels.downTopic, message: JSON.stringify(envelope) }),
      });
      if (!response.ok) throw new Error(`ntfy downlink HTTP ${response.status}`);
      if (envelopes.length > 1) await this.sleep(150);
    }
    return envelopes;
  }

  async notifyAlert(input: { title: string; message: string; threadId?: string }): Promise<void> {
    const topic = this.options.alertTopic ?? this.options.cipher.channels.alertTopic;
    if (!topic) return;
    const click = input.threadId
      ? `${this.options.pocketShellUrl.replace(/\/+$/, '')}/#thread=${encodeURIComponent(input.threadId)}`
      : this.options.pocketShellUrl;
    const response = await this.fetchImpl(`${this.options.serverUrl.replace(/\/+$/, '')}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        topic,
        title: input.title,
        message: input.message,
        priority: 4,
        tags: ['cat', 'bell'],
        click,
      }),
    });
    if (!response.ok) throw new Error(`ntfy alert HTTP ${response.status}`);
  }

  async pollOnce(): Promise<number> {
    if (this.pollInFlight) return 0;
    this.pollInFlight = true;
    try {
      const topic = this.options.cipher.channels.upTopic;
      const query = new URLSearchParams({ poll: '1', ...(this.cursor ? { since: this.cursor } : {}) });
      const response = await this.fetchImpl(
        `${this.options.serverUrl.replace(/\/+$/, '')}/${topic}/json?${query.toString()}`,
      );
      if (!response.ok) throw new Error(`ntfy uplink HTTP ${response.status}`);
      const body = await response.text();
      let handled = 0;
      for (const line of body.split('\n')) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as { id?: string; event?: string; message?: string };
        if (event.id) this.cursor = event.id;
        if (event.event && event.event !== 'message') continue;
        if (!event.message) continue;
        const envelope = JSON.parse(event.message) as RelayEnvelope;
        await this.handleEnvelope(envelope);
        handled++;
      }
      return handled;
    } finally {
      this.pollInFlight = false;
    }
  }

  start(intervalMs = 1500): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.pollOnce().catch(() => {});
    }, intervalMs);
  }

  stop(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }
}
