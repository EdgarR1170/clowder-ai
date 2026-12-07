import { randomBytes } from 'node:crypto';
import type {} from '@fastify/cookie';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { isDirectLoopbackRequest } from '../utils/loopback-request.js';

export function resolveSessionCookieName(env: NodeJS.ProcessEnv = process.env): string {
  const name = env.CAT_CAFE_SESSION_COOKIE_NAME?.trim() || 'cat_cafe_session';
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(name)) throw new Error('Invalid session cookie name');
  return name;
}
const COOKIE_NAME = resolveSessionCookieName();
const TOKEN_BYTES = 32;
const DEFAULT_USER_ID = 'default-user';
export const UNPAIRED_USER_ID = 'unpaired-user';
export { COOKIE_NAME as SESSION_COOKIE_NAME };

export interface SessionDeviceMeta {
  kind: 'local-loopback' | 'mobile-paired' | 'remote-default';
  deviceId?: string;
  deviceLabel?: string;
  pairedAt?: string;
  lastSeenAt?: string;
}

export interface PairedDeviceSummary {
  deviceId: string;
  deviceLabel: string;
  pairedAt: string;
  lastSeenAt: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    sessionUserId?: string;
    /** Server-issued proof that this cookie was minted for the configured local owner. */
    sessionIsLocalOwner?: boolean;
    /** Browser-session-only CSRF secret. Never accepted from a caller-controlled identity header. */
    sessionCsrfToken?: string;
    /** Opaque issuance binding used to prove which browser session authorized an owner action. */
    sessionBindingId?: string;
    /** Revalidates the same cookie session after an async privileged operation. */
    assertSessionCurrent?: () => void;
  }
}

const DEFAULT_MAX_SESSIONS = 10_000;

export interface BrowserSessionRecord {
  userId: string;
  isLocalOwner?: boolean;
  csrfToken: string;
  bindingId: string;
  device?: SessionDeviceMeta;
}

export class SessionStore {
  private sessions = new Map<string, BrowserSessionRecord>();
  private maxSessions: number;

  constructor(opts?: { maxSessions?: number }) {
    this.maxSessions = opts?.maxSessions ?? DEFAULT_MAX_SESSIONS;
  }

  create(userId: string, options?: { localOwner?: boolean; device?: SessionDeviceMeta }): string {
    if (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) this.sessions.delete(oldest);
    }
    const token = randomBytes(TOKEN_BYTES).toString('hex');
    this.sessions.set(token, {
      userId,
      isLocalOwner: options?.localOwner === true,
      ...(options?.device ? { device: { ...options.device } } : {}),
      csrfToken: randomBytes(TOKEN_BYTES).toString('base64url'),
      bindingId: randomBytes(TOKEN_BYTES).toString('base64url'),
    });
    return token;
  }

  validate(token: string): string | null {
    return this.resolve(token)?.userId ?? null;
  }

  resolve(token: string): BrowserSessionRecord | null {
    if (!token) return null;
    const record = this.sessions.get(token);
    return record ? { ...record, ...(record.device ? { device: { ...record.device } } : {}) } : null;
  }

  /**
   * Session-fixation-safe mobile upgrade: destroy the unpaired cookie session
   * and mint a brand-new one with a new CSRF token and mobile device metadata.
   */
  upgradeSessionToPairedOwner(
    sessionId: string,
    ownerUserId: string,
    deviceMeta: SessionDeviceMeta,
    options?: { localOwner?: boolean },
  ): { sessionId: string; csrfToken: string } | null {
    if (!this.sessions.has(sessionId)) return null;
    this.sessions.delete(sessionId);
    const nextSessionId = this.create(ownerUserId, {
      localOwner: options?.localOwner === true,
      device: { ...deviceMeta, kind: 'mobile-paired' },
    });
    const record = this.sessions.get(nextSessionId);
    if (!record) return null;
    return { sessionId: nextSessionId, csrfToken: record.csrfToken };
  }

  listPairedDevices(ownerUserId: string): PairedDeviceSummary[] {
    const byDevice = new Map<string, PairedDeviceSummary>();
    for (const record of this.sessions.values()) {
      if (record.userId !== ownerUserId || record.device?.kind !== 'mobile-paired') continue;
      const deviceId = record.device.deviceId;
      if (!deviceId) continue;
      const pairedAt = record.device.pairedAt ?? new Date(0).toISOString();
      const lastSeenAt = record.device.lastSeenAt ?? null;
      const current = byDevice.get(deviceId);
      if (!current || pairedAt < current.pairedAt) {
        byDevice.set(deviceId, {
          deviceId,
          deviceLabel: record.device.deviceLabel ?? '移动设备',
          pairedAt,
          lastSeenAt,
        });
      }
    }
    return [...byDevice.values()].sort((a, b) => a.pairedAt.localeCompare(b.pairedAt));
  }

  revokePairedDevice(ownerUserId: string, deviceId: string): string[] {
    const removed: string[] = [];
    for (const [sessionId, record] of this.sessions) {
      if (
        record.userId === ownerUserId &&
        record.device?.kind === 'mobile-paired' &&
        record.device.deviceId === deviceId
      ) {
        this.sessions.delete(sessionId);
        removed.push(sessionId);
      }
    }
    return removed;
  }

  resetForTests(): void {
    this.sessions.clear();
  }
}

const globalStore = new SessionStore();

/** Shared authoritative store used by pairing and socket revocation. */
export const sessionStore = globalStore;

export function resetBrowserSessionsForTests(): void {
  globalStore.resetForTests();
}

/** Read the same session principal used by HTTP; headers cannot replace it. */
export function sessionUserIdForCookies(cookies: Record<string, string | undefined>): string | null {
  const token = cookies[COOKIE_NAME];
  return token ? globalStore.validate(token) : null;
}

/** Resolve the complete server-issued browser session. Caller headers can never manufacture this record. */
export function browserSessionForCookies(cookies: Record<string, string | undefined>): BrowserSessionRecord | null {
  const token = cookies[COOKIE_NAME];
  return token ? globalStore.resolve(token) : null;
}

function sessionAuth(app: FastifyInstance, _opts: Record<string, never>, done: () => void) {
  app.decorateRequest('sessionUserId', undefined);
  app.decorateRequest('sessionIsLocalOwner', undefined);
  app.decorateRequest('sessionCsrfToken', undefined);
  app.decorateRequest('sessionBindingId', undefined);
  app.decorateRequest('assertSessionCurrent', undefined);

  app.addHook('onRequest', (request, _reply, next) => {
    const session = browserSessionForCookies(request.cookies ?? {});
    if (session) {
      request.sessionUserId = session.userId;
      request.sessionIsLocalOwner = session.isLocalOwner === true;
      request.sessionCsrfToken = session.csrfToken;
      request.sessionBindingId = session.bindingId;
      const cookies = { ...request.cookies };
      request.assertSessionCurrent = () => {
        const current = browserSessionForCookies(cookies);
        if (!current || current.userId !== session.userId || current.bindingId !== session.bindingId)
          throw new Error('Authenticated session is no longer current');
      };
    }
    next();
  });

  done();
}

export const sessionAuthPlugin = fp(sessionAuth, {
  name: 'session-auth',
  dependencies: ['@fastify/cookie'],
});

export interface SessionRouteOptions {
  ownerUserId?: string;
}

function sessionRoutePlugin(app: FastifyInstance, opts: SessionRouteOptions, done: () => void) {
  const ownerUserId = (opts.ownerUserId ?? DEFAULT_USER_ID).trim();
  if (!ownerUserId) throw new Error('[session-auth] ownerUserId must not be blank');

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one auditable bootstrap decision tree keeps identity, cookie, and device-state transitions in one place.
  app.get('/api/session', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (request.sessionUserId) {
      const record = browserSessionForCookies(request.cookies ?? {});
      return {
        userId: request.sessionUserId,
        ...(request.sessionCsrfToken ? { csrfToken: request.sessionCsrfToken } : {}),
        paired: request.sessionUserId !== UNPAIRED_USER_ID,
        deviceKind: record?.device?.kind ?? (request.sessionIsLocalOwner ? 'local-loopback' : 'remote-default'),
        isLocalOwner: request.sessionIsLocalOwner === true,
      };
    }

    const fwdProto = (request.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim().toLowerCase();
    const isSecure = request.protocol === 'https' || fwdProto === 'https';
    const localOwner = isDirectLoopbackRequest(request);
    // Remote/proxied browsers are never silently promoted to the configured
    // owner, even when the owner id is customized. Only local loopback gets
    // owner authority; all other first visits start unpaired.
    const bootstrapUserId = localOwner ? ownerUserId : UNPAIRED_USER_ID;

    const token = globalStore.create(bootstrapUserId, {
      localOwner,
      device: { kind: localOwner ? 'local-loopback' : 'remote-default' },
    });
    const session = globalStore.resolve(token);
    if (!session) throw new Error('[session-auth] issued browser session disappeared');
    reply.setCookie(COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
      ...(isSecure ? { secure: true } : {}),
    });
    return {
      userId: bootstrapUserId,
      csrfToken: session.csrfToken,
      paired: bootstrapUserId !== UNPAIRED_USER_ID,
      deviceKind: localOwner ? 'local-loopback' : 'remote-default',
      isLocalOwner: localOwner,
    };
  });

  done();
}

export const sessionRoute = fp(sessionRoutePlugin, {
  name: 'session-route',
  dependencies: ['session-auth'],
});
