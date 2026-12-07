import { randomBytes, randomUUID } from 'node:crypto';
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
  bridge: NtfyRelayBridge;
  cipher: NtfyRelayCipher;
  timersStarted: boolean;
}

export interface NtfyRelayServiceOptions {
  ownerUserId: string;
  serverUrl: string;
  alertTopic?: string | null;
  pocketShellUrl: string;
  rpc: RelayRpcPort;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class NtfyRelayService {
  private readonly runtimes = new Map<string, DeviceRuntime>();
  private readonly options: NtfyRelayServiceOptions;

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
  }

  createPairing(label: string): RelayPairing {
    const kid = `dev_${randomBytes(4).toString('hex')}`;
    const masterSecret = randomBytes(32);
    const cipher = new NtfyRelayCipher(masterSecret, { alertTopic: this.options.alertTopic ?? null });
    const device: RelayDevice = {
      kid,
      label: label.trim().slice(0, 120) || 'Android Chrome',
      createdAt: new Date(this.options.now?.() ?? Date.now()).toISOString(),
      lastSeq: 0,
    };
    const bridge = new NtfyRelayBridge({
      serverUrl: this.options.serverUrl,
      pocketShellUrl: this.options.pocketShellUrl,
      ...(this.options.alertTopic ? { alertTopic: this.options.alertTopic } : {}),
      cipher,
      rpc: this.options.rpc,
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
      ...(this.options.now ? { now: this.options.now } : {}),
    });
    bridge.registerDevice(device);
    this.runtimes.set(kid, { device, bridge, cipher, timersStarted: false });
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

  revoke(kid: string): boolean {
    const runtime = this.runtimes.get(kid);
    if (!runtime) return false;
    runtime.bridge.revokeDevice(kid);
    runtime.bridge.stop();
    this.runtimes.delete(kid);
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

  stopAll(): void {
    for (const runtime of this.runtimes.values()) runtime.bridge.stop();
    this.runtimes.clear();
  }

  /** Test seam: decrypt an uplink and dispatch it through the same bridge as production. */
  async acceptUplink(kid: string, envelope: Parameters<NtfyRelayBridge['handleEnvelope']>[0]): Promise<unknown> {
    const runtime = this.runtimes.get(kid);
    if (!runtime) throw new Error('relay device revoked');
    return runtime.bridge.handleEnvelope(envelope);
  }
}
