import { execFileSync } from 'node:child_process';
import { ProxyAgent } from 'undici';

type FetchLike = typeof fetch;
type ProxySource = 'env' | 'windows-registry';

export interface OutboundFetchOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  readWindowsProxy?: () => string | null;
  baseFetch?: FetchLike;
}

const WINDOWS_INTERNET_SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function normalizeProxyUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

function regQuery(name: string): string | null {
  try {
    const output = execFileSync('reg.exe', ['query', WINDOWS_INTERNET_SETTINGS, '/v', name], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const line = output
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item.startsWith(name));
    if (!line) return null;
    const value = line
      .split(/\s{2,}/)
      .at(-1)
      ?.trim();
    return value || null;
  } catch {
    return null;
  }
}

/** Read the per-user WinINET proxy without mutating registry or process env. */
export function readWindowsSystemProxy(): string | null {
  if (process.platform !== 'win32') return null;
  const enabled = regQuery('ProxyEnable');
  if (!enabled || !/^0x0*1$/i.test(enabled)) return null;
  const server = regQuery('ProxyServer');
  if (!server) return null;
  // ProxyServer can be "host:port" or "http=host:port;https=host:port".
  const entries = new Map<string, string>();
  for (const item of server.split(';')) {
    const [key, value] = item.includes('=') ? item.split('=', 2) : ['http', item];
    if (key && value) entries.set(key.trim().toLowerCase(), value.trim());
  }
  return normalizeProxyUrl(entries.get('https') ?? entries.get('http') ?? server);
}

export function resolveOutboundProxy(
  targetUrl: string,
  options: OutboundFetchOptions = {},
): { url: string; source: ProxySource } | null {
  let host: string;
  try {
    host = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (LOOPBACK_HOSTS.has(host)) return null;
  const env = options.env ?? process.env;
  const envProxy =
    env.HTTPS_PROXY?.trim() || env.https_proxy?.trim() || env.HTTP_PROXY?.trim() || env.http_proxy?.trim();
  if (envProxy) {
    const url = normalizeProxyUrl(envProxy);
    if (url) return { url, source: 'env' };
  }
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return null;
  const registryProxy = (options.readWindowsProxy ?? readWindowsSystemProxy)();
  if (!registryProxy) return null;
  const url = normalizeProxyUrl(registryProxy);
  return url ? { url, source: 'windows-registry' } : null;
}

/**
 * Node fetch does not consult WinINET. Use one dispatcher-aware fetch for every
 * outbound relay/push request so a system proxy protects the whole lifecycle.
 */
export function createOutboundFetch(options: OutboundFetchOptions = {}): FetchLike {
  const baseFetch = options.baseFetch ?? globalThis.fetch;
  const agents = new Map<string, ProxyAgent>();
  return ((input: Parameters<FetchLike>[0], init?: Parameters<FetchLike>[1]) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const proxy = resolveOutboundProxy(rawUrl, options);
    if (!proxy) return baseFetch(input, init);
    let agent = agents.get(proxy.url);
    if (!agent) {
      agent = new ProxyAgent(proxy.url);
      agents.set(proxy.url, agent);
    }
    return baseFetch(input, { ...init, dispatcher: agent } as Parameters<FetchLike>[1] & {
      dispatcher: ProxyAgent;
    });
  }) as FetchLike;
}
