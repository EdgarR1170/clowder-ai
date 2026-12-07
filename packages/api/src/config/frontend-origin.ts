import { deploymentDefaults } from '@cat-cafe/shared';
/**
 * Frontend URL/origin resolution shared by screenshot export and CORS setup.
 */

export interface WarnLoggerLike {
  warn: (...args: unknown[]) => void;
}

const DEFAULT_FRONTEND_BASE_URL = deploymentDefaults.frontendBaseUrl;
const DEFAULT_CORS_ORIGINS = deploymentDefaults.corsOrigins;

/** Host navigation uses the frontend origin, never credentials, query strings or request URLs. */
export function createThreadDeepLinkUrl(frontendBaseUrl: string): (threadId: string) => string {
  const base = new URL(frontendBaseUrl);
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw new TypeError('Frontend navigation requires an absolute HTTP(S) URL');
  }
  return (threadId) => `${base.origin}/thread/${encodeURIComponent(threadId)}`;
}

/**
 * F156: Loopback (127.x.x.x) is ALWAYS allowed — it is genuinely local.
 * Separated from RFC 1918 private networks because the threat model is different:
 * an evil website's JS runs in the same loopback context, but its Origin header
 * will be `https://evil.example`, not `http://127.0.0.1:*`. So loopback Origin
 * is safe to auto-accept.
 */
export const LOOPBACK_ORIGIN = /^https?:\/\/127\.\d+\.\d+\.\d+(:\d+)?$/;

/**
 * Match origins from private networks (RFC 1918 + Tailscale CGNAT 100.64/10).
 * F156: Only included when CORS_ALLOW_PRIVATE_NETWORK=true.
 * These ARE a trust boundary concern: a malicious page hosted on a LAN device
 * (router admin, NAS) would have a matching Origin and could connect.
 */
export const PRIVATE_NETWORK_ORIGIN =
  /^https?:\/\/(10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)(:\d+)?$/;

function normalizeConfiguredUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return rawUrl.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function normalizeConfiguredOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

function isTailscaleCgnatHost(hostname: string): boolean {
  const octets = hostname.split('.').map((part) => Number(part));
  return (
    octets.length === 4 &&
    octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) &&
    octets[0] === 100 &&
    octets[1] >= 64 &&
    octets[1] <= 127
  );
}

/**
 * Mobile-origin admission is intentionally narrower than generic CORS:
 * non-loopback origins must be HTTPS, or a Tailscale CGNAT host. Wildcards,
 * paths, credentials and public plaintext HTTP are never accepted.
 */
function parseMobileOrigin(rawUrl: string): string | null {
  const raw = rawUrl.trim();
  if (!raw || raw === '*' || raw.includes('*')) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname) && !isTailscaleCgnatHost(parsed.hostname)) {
    return null;
  }
  return parsed.origin;
}

/** Validate an owner-supplied mobile origin with the same strict policy as env config. */
export function normalizeMobileOrigin(rawUrl: string): string | null {
  return parseMobileOrigin(rawUrl);
}

export function resolveMobilePublicOrigin(env: NodeJS.ProcessEnv, logger?: WarnLoggerLike): string | null {
  const raw = env.MOBILE_PUBLIC_ORIGIN?.trim();
  if (!raw) return null;
  const origin = parseMobileOrigin(raw);
  if (!origin) {
    logger?.warn({ mobilePublicOrigin: raw }, '[cors] Invalid or unsafe MOBILE_PUBLIC_ORIGIN ignored');
    return null;
  }
  return origin;
}

export function resolveExtraFrontendOrigins(env: NodeJS.ProcessEnv, logger?: WarnLoggerLike): string[] {
  const raw = env.EXTRA_FRONTEND_ORIGINS?.trim();
  if (!raw) return [];
  const origins: string[] = [];
  for (const item of raw.split(',')) {
    if (!item.trim()) continue;
    const origin = parseMobileOrigin(item);
    if (!origin) {
      logger?.warn(
        { extraFrontendOrigin: item.trim() },
        '[cors] Invalid or unsafe EXTRA_FRONTEND_ORIGINS entry ignored',
      );
      continue;
    }
    origins.push(origin);
  }
  return [...new Set(origins)];
}

/** Public mobile origin used for pairing links and notification deep links. */
export function getMobilePublicOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  return resolveMobilePublicOrigin(env);
}

function parseFrontendPort(rawPort: string | undefined): number | null {
  const trimmed = rawPort?.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return null;

  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }

  return port;
}

export function resolveFrontendBaseUrl(env: NodeJS.ProcessEnv, logger?: WarnLoggerLike): string {
  const rawFrontendUrl = env.FRONTEND_URL?.trim();
  if (rawFrontendUrl) {
    const normalizedUrl = normalizeConfiguredUrl(rawFrontendUrl);
    if (normalizedUrl) {
      return normalizedUrl;
    }
    logger?.warn(
      { frontendUrl: rawFrontendUrl },
      '[thread-export] Invalid FRONTEND_URL, fallback to FRONTEND_PORT/default',
    );
  }

  const rawFrontendPort = env.FRONTEND_PORT;
  const frontendPort = parseFrontendPort(rawFrontendPort);
  if (frontendPort !== null) {
    return `http://localhost:${frontendPort}`;
  }

  if (rawFrontendPort?.trim()) {
    logger?.warn(
      { frontendPort: rawFrontendPort },
      `[thread-export] Invalid FRONTEND_PORT, fallback to localhost:${deploymentDefaults.webPort}`,
    );
  }

  return DEFAULT_FRONTEND_BASE_URL;
}

export function resolveFrontendCorsOrigins(env: NodeJS.ProcessEnv, logger?: WarnLoggerLike): (string | RegExp)[] {
  const origins = new Set<string>(DEFAULT_CORS_ORIGINS);

  const rawFrontendUrl = env.FRONTEND_URL?.trim();
  if (rawFrontendUrl) {
    const normalizedOrigin = normalizeConfiguredOrigin(rawFrontendUrl);
    if (normalizedOrigin) {
      origins.add(normalizedOrigin);
    } else {
      logger?.warn({ frontendUrl: rawFrontendUrl }, '[cors] Invalid FRONTEND_URL, ignored custom origin');
    }
  }

  const rawFrontendPort = env.FRONTEND_PORT;
  const frontendPort = parseFrontendPort(rawFrontendPort);
  if (frontendPort !== null) {
    origins.add(`http://localhost:${frontendPort}`);
  } else if (rawFrontendPort?.trim()) {
    logger?.warn({ frontendPort: rawFrontendPort }, '[cors] Invalid FRONTEND_PORT, fallback to default origins');
  }

  const mobileOrigin = resolveMobilePublicOrigin(env, logger);
  if (mobileOrigin) origins.add(mobileOrigin);
  for (const origin of resolveExtraFrontendOrigins(env, logger)) origins.add(origin);

  const result: (string | RegExp)[] = [...origins];
  // F156: Loopback is always safe — same machine, different from LAN.
  result.push(LOOPBACK_ORIGIN);
  // F156: RFC 1918 / Tailscale private networks only with explicit opt-in.
  if (env.CORS_ALLOW_PRIVATE_NETWORK === 'true') {
    result.push(PRIVATE_NETWORK_ORIGIN);
  }
  return result;
}

/**
 * F156: Check if a given origin is allowed by the origin list.
 * Used by Socket.IO `allowRequest` hook to guard WebSocket upgrades,
 * because Socket.IO's `cors` config does NOT protect WebSocket transport
 * (only HTTP long-polling). This is the real security boundary.
 *
 * Ref: Socket.IO docs "Handling CORS" (2026-02-16), OpenClaw ClawJacked.
 */
/** Plan/API name retained alongside the legacy internal spelling. */
export const isAllowedFrontendOrigin = (origin: string, allowedOrigins: (string | RegExp)[]): boolean =>
  isOriginAllowed(origin, allowedOrigins);

export function isOriginAllowed(origin: string, allowedOrigins: (string | RegExp)[]): boolean {
  return allowedOrigins.some((allowed) => (allowed instanceof RegExp ? allowed.test(origin) : allowed === origin));
}
