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
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  onStreamError?: (error: Error, status?: number) => void;
}

interface RelayHttpError extends Error {
  status?: number;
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
  private cursor = '';
  private running = false;
  private streamAbort: AbortController | null = null;
  private reconnectBaseMs: number;
  private reconnectMaxMs: number;

  public constructor(options: NtfyRelayBridgeOptions) {
    if (!/^https:\/\//.test(options.serverUrl)) throw new Error('relay server must use https://');
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.sleep = options.sleep ?? sleepDefault;
    this.now = options.now ?? Date.now;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 3000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 30_000;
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
      // Topic endpoint POST is exactly what the browser uses for uplink and
      // avoids ntfy's root JSON publish path returning 500 for relay frames.
      const response = await this.fetchImpl(
        `${this.options.serverUrl.replace(/\/+$/, '')}/${encodeURIComponent(this.options.cipher.channels.downTopic)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'text/plain; charset=utf-8' },
          body: JSON.stringify(envelope),
        },
      );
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

  /**
   * One long-lived NDJSON request. `?poll=1` is deliberately absent: ntfy holds
   * this connection open and streams each published envelope as a line.
   */
  async streamOnce(): Promise<number> {
    const topic = this.options.cipher.channels.upTopic;
    const query = new URLSearchParams(this.cursor ? { since: this.cursor } : {});
    const controller = new AbortController();
    this.streamAbort = controller;
    const response = await this.fetchImpl(
      `${this.options.serverUrl.replace(/\/+$/, '')}/${topic}/json?${query.toString()}`,
      { headers: { accept: 'application/x-ndjson' }, signal: controller.signal },
    );
    if (response.status === 429) {
      const error = new Error('ntfy uplink HTTP 429') as RelayHttpError;
      error.status = 429;
      this.options.onStreamError?.(error, 429);
      throw error;
    }
    if (!response.ok) {
      const error = new Error(`ntfy uplink HTTP ${response.status}`) as RelayHttpError;
      error.status = response.status;
      this.options.onStreamError?.(error, response.status);
      throw error;
    }
    if (!response.body) throw new Error('ntfy uplink response has no stream body');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let handled = 0;
    try {
      while (this.running) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let event: { id?: string; event?: string; message?: string };
          try {
            event = JSON.parse(line) as { id?: string; event?: string; message?: string };
          } catch {
            continue;
          }
          if (event.id) this.cursor = event.id;
          if (event.event && event.event !== 'message') continue;
          if (!event.message) continue;
          try {
            await this.handleEnvelope(JSON.parse(event.message) as RelayEnvelope);
            handled++;
          } catch (error) {
            this.options.onStreamError?.(error instanceof Error ? error : new Error(String(error)));
          }
        }
      }
    } finally {
      reader.releaseLock();
      if (this.streamAbort === controller) this.streamAbort = null;
    }
    return handled;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.runStreamLoop();
  }

  private async runStreamLoop(): Promise<void> {
    let backoff = this.reconnectBaseMs;
    while (this.running) {
      try {
        await this.streamOnce();
        backoff = this.reconnectBaseMs;
      } catch (error) {
        if (!this.running) return;
        const status = (error as RelayHttpError).status;
        const normalized = error instanceof Error ? error : new Error(String(error));
        if (status !== 429) this.options.onStreamError?.(normalized, status);
        await this.sleep(backoff);
        backoff = Math.min(this.reconnectMaxMs, Math.max(this.reconnectBaseMs, backoff * 2));
        continue;
      }
      if (!this.running) return;
      // A cleanly ended ntfy stream is still a reconnect condition.
      await this.sleep(backoff);
      backoff = Math.min(this.reconnectMaxMs, Math.max(this.reconnectBaseMs, backoff * 2));
    }
  }

  stop(): void {
    this.running = false;
    this.streamAbort?.abort();
    this.streamAbort = null;
  }
}
