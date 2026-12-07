import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createOutboundFetch } from '../../infrastructure/outbound-fetch.js';
import { NtfyRelayCipher } from './ntfy-e2ee-crypto.js';
import { NtfyRelayBridge, type RelayDevice, type RelayRpcPort } from './ntfy-relay-bridge.js';

export interface RelayPairing {
  kid: string;
  pocketUrl: string;
  expiresAt: string;
}

export interface RelayStatus {
  pocketShellUrl: string;
  serverUrl: string;
  alertTopicConfigured: boolean;
  devices: RelayDevice[];
}

interface DeviceRuntime {
  device: RelayDevice;
  masterSecret: Buffer;
  bridge: NtfyRelayBridge;
  cipher: NtfyRelayCipher;
  timersStarted: boolean;
}

interface PersistedDevice {
  kid: string;
  label: string;
  createdAt: string;
  masterSecretB64: string;
}

interface PersistedState {
  version: 1;
  devices: PersistedDevice[];
}

export interface NtfyRelayServiceOptions {
  ownerUserId: string;
  serverUrl: string;
  alertTopic?: string | null;
  pocketShellUrl: string;
  rpc: RelayRpcPort;
  fetchImpl?: typeof fetch;
  now?: () => number;
  stateFile?: string;
  broadcastWindowMs?: number;
  onStreamError?: (kid: string, error: Error, status?: number) => void;
}

export class NtfyRelayService {
  private readonly runtimes = new Map<string, DeviceRuntime>();
  private readonly options: NtfyRelayServiceOptions;
  private readonly broadcastWindowMs: number;
  private readonly outboundFetch: typeof fetch;
  private pendingFrames: Array<{ frame: unknown; dedupeKey?: string }> = [];
  private broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly seenFrames = new Map<string, number>();

  public constructor(options: NtfyRelayServiceOptions) {
    if (!/^https:\/\//.test(options.serverUrl)) throw new Error('relay server must use https://');
    const host = new URL(options.serverUrl).hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '169.254.169.254' ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      throw new Error('relay server must not target a private or loopback address');
    }
    this.options = options;
    this.broadcastWindowMs = options.broadcastWindowMs ?? 1500;
    this.outboundFetch = options.fetchImpl ?? createOutboundFetch();
    this.loadPersistedDevices();
  }

  private makeRuntime(device: RelayDevice, masterSecret: Buffer): DeviceRuntime {
    const cipher = new NtfyRelayCipher(masterSecret, { alertTopic: this.options.alertTopic ?? null });
    const bridge = new NtfyRelayBridge({
      serverUrl: this.options.serverUrl,
      pocketShellUrl: this.options.pocketShellUrl,
      ...(this.options.alertTopic ? { alertTopic: this.options.alertTopic } : {}),
      cipher,
      rpc: this.options.rpc,
      fetchImpl: this.outboundFetch,
      ...(this.options.now ? { now: this.options.now } : {}),
      onStreamError: (error, status) => {
        if (this.options.onStreamError) this.options.onStreamError(device.kid, error, status);
        // Never silently lose the only inbound command channel.
        console.error(
          '[mobile-relay] uplink stream error',
          JSON.stringify({ kid: device.kid, status: status ?? null, error: error.message }),
        );
      },
    });
    bridge.registerDevice(device);
    return { device, masterSecret, bridge, cipher, timersStarted: false };
  }

  private loadPersistedDevices(): void {
    if (!this.options.stateFile || !existsSync(this.options.stateFile)) return;
    try {
      const raw = JSON.parse(readFileSync(this.options.stateFile, 'utf8')) as Partial<PersistedState>;
      if (raw.version !== 1 || !Array.isArray(raw.devices)) return;
      for (const item of raw.devices) {
        if (!item || typeof item.kid !== 'string' || typeof item.masterSecretB64 !== 'string') continue;
        const master = Buffer.from(item.masterSecretB64, 'base64url');
        if (master.length !== 32) continue;
        const device: RelayDevice = {
          kid: item.kid,
          label: typeof item.label === 'string' ? item.label : 'Android Chrome',
          createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date(0).toISOString(),
          lastSeq: 0,
        };
        this.runtimes.set(item.kid, this.makeRuntime(device, master));
      }
    } catch {
      // A malformed state file never blocks the API; the owner can re-pair.
    }
  }

  private persist(): void {
    const path = this.options.stateFile;
    if (!path) return;
    const state: PersistedState = {
      version: 1,
      devices: [...this.runtimes.values()].map((runtime) => ({
        kid: runtime.device.kid,
        label: runtime.device.label,
        createdAt: runtime.device.createdAt,
        masterSecretB64: runtime.masterSecret.toString('base64url'),
      })),
    };
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, path);
    try {
      chmodSync(path, 0o600);
    } catch {
      /* Windows best effort; the file remains in the private data directory. */
    }
  }

  createPairing(label: string): RelayPairing {
    const kid = `dev_${randomBytes(4).toString('hex')}`;
    const masterSecret = randomBytes(32);
    const device: RelayDevice = {
      kid,
      label: label.trim().slice(0, 120) || 'Android Chrome',
      createdAt: new Date(this.options.now?.() ?? Date.now()).toISOString(),
      lastSeq: 0,
    };
    this.runtimes.set(kid, this.makeRuntime(device, masterSecret));
    this.persist();
    const fragment = new URLSearchParams({
      relay: this.options.serverUrl,
      k: masterSecret.toString('base64url'),
      kid,
    });
    const shell = this.options.pocketShellUrl.replace(/#.*$/, '');
    return {
      kid,
      pocketUrl: `${shell}#${fragment.toString()}`,
      expiresAt: new Date((this.options.now?.() ?? Date.now()) + 5 * 60_000).toISOString(),
    };
  }

  start(kid: string): void {
    const runtime = this.runtimes.get(kid);
    if (!runtime || runtime.timersStarted) return;
    runtime.bridge.start();
    runtime.timersStarted = true;
  }

  startAll(): void {
    for (const kid of this.runtimes.keys()) this.start(kid);
  }

  revoke(kid: string): boolean {
    const runtime = this.runtimes.get(kid);
    if (!runtime) return false;
    runtime.bridge.revokeDevice(kid);
    runtime.bridge.stop();
    this.runtimes.delete(kid);
    this.persist();
    return true;
  }

  status(): RelayStatus {
    return {
      pocketShellUrl: this.options.pocketShellUrl,
      serverUrl: this.options.serverUrl,
      alertTopicConfigured: Boolean(this.options.alertTopic),
      devices: [...this.runtimes.values()].map((runtime) => ({ ...runtime.device })),
    };
  }

  /**
   * Append messages are frequent (streaming updates included). Coalesce a
   * short window into one batch so ntfy never sees a token-by-token waterfall.
   */
  broadcastFrame(frame: unknown, dedupeKey?: string): void {
    if (dedupeKey) {
      const now = this.options.now?.() ?? Date.now();
      const previous = this.seenFrames.get(dedupeKey);
      if (previous !== undefined && now - previous < 30_000) return;
      this.seenFrames.set(dedupeKey, now);
      if (this.seenFrames.size > 1000) {
        for (const [key, timestamp] of this.seenFrames) {
          if (now - timestamp > 30_000) this.seenFrames.delete(key);
        }
      }
    }
    this.pendingFrames.push({ frame, ...(dedupeKey ? { dedupeKey } : {}) });
    if (this.broadcastTimer) return;
    this.broadcastTimer = setTimeout(() => this.flushBroadcast(), this.broadcastWindowMs);
    this.broadcastTimer.unref?.();
  }

  private flushBroadcast(): void {
    this.broadcastTimer = null;
    const pending = this.pendingFrames.splice(0);
    if (pending.length === 0) return;
    const frame =
      pending.length === 1 ? pending[0]!.frame : { type: 'batch', frames: pending.map((item) => item.frame) };
    for (const runtime of this.runtimes.values()) {
      void runtime.bridge.publish(frame, runtime.device.kid).catch(() => {
        // The next periodic sync or message broadcast will catch up.
      });
    }
  }

  stopAll(): void {
    if (this.broadcastTimer) clearTimeout(this.broadcastTimer);
    this.broadcastTimer = null;
    this.pendingFrames = [];
    for (const runtime of this.runtimes.values()) runtime.bridge.stop();
  }

  /** Test seam: decrypt an uplink and dispatch it through the same bridge as production. */
  async acceptUplink(kid: string, envelope: Parameters<NtfyRelayBridge['handleEnvelope']>[0]): Promise<unknown> {
    const runtime = this.runtimes.get(kid);
    if (!runtime) throw new Error('relay device revoked');
    return runtime.bridge.handleEnvelope(envelope);
  }
}
