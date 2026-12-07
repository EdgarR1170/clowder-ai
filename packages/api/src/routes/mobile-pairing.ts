import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getMobilePublicOrigin, normalizeMobileOrigin } from '../config/frontend-origin.js';
import {
  SESSION_COOKIE_NAME,
  type SessionDeviceMeta,
  sessionStore,
  UNPAIRED_USER_ID,
} from '../infrastructure/session-auth.js';
import { isDirectLoopbackRequest } from '../utils/loopback-request.js';

const OFFER_TTL_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;
const REDEEM_WINDOW_MS = 60_000;
const REDEEM_MAX_PER_WINDOW = 10;
const MOBILE_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

interface PairingOffer {
  offerId: string;
  codeHash: string;
  expiresAt: number;
  attempts: number;
  consumed: boolean;
  createdAt: number;
}

const require = createRequire(import.meta.url);
const qrCode = require('qrcode') as {
  toString(text: string, options: Record<string, unknown>): Promise<string>;
};

const offers = new Map<string, PairingOffer>();
const redeemAttempts = new Map<string, number[]>();
const failedRedeemAttempts = new Map<string, number>();

export interface MobilePairingRouteOptions {
  ownerUserId: string;
  publicOrigin?: string | null;
  now?: () => number;
  onRevoked?: (sessionIds: readonly string[]) => void;
}

function hashCode(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

function sanitizeDeviceLabel(value: unknown): string {
  const label = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return (label || 'Android Chrome').slice(0, 120);
}

function requireCsrf(request: FastifyRequest): boolean {
  const expected = request.sessionCsrfToken;
  const supplied = request.headers['x-csrf-token'];
  return Boolean(expected && typeof supplied === 'string' && supplied === expected);
}

function isLocalOwner(request: FastifyRequest, ownerUserId: string): boolean {
  return (
    isDirectLoopbackRequest(request) && request.sessionUserId === ownerUserId && request.sessionIsLocalOwner === true
  );
}

function localDenied(reply: FastifyReply): { error: string } {
  reply.status(403);
  return { error: 'Pairing management is available only to the local owner on the PC' };
}

function cleanupOffers(now: number): void {
  for (const [id, offer] of offers) {
    if (offer.consumed || offer.expiresAt <= now) offers.delete(id);
  }
}

function redeemRateLimited(ip: string, now: number): boolean {
  const recent = (redeemAttempts.get(ip) ?? []).filter((timestamp) => now - timestamp < REDEEM_WINDOW_MS);
  redeemAttempts.set(ip, recent);
  return recent.length >= REDEEM_MAX_PER_WINDOW;
}

function recordRedeemAttempt(ip: string, now: number): void {
  const recent = (redeemAttempts.get(ip) ?? []).filter((timestamp) => now - timestamp < REDEEM_WINDOW_MS);
  recent.push(now);
  redeemAttempts.set(ip, recent);
}

function isSecureRequest(request: FastifyRequest): boolean {
  const forwarded = request.headers['x-forwarded-proto'];
  const proto = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return request.protocol === 'https' || proto?.split(',')[0]?.trim().toLowerCase() === 'https';
}

function setMobileCookie(request: FastifyRequest, reply: FastifyReply, sessionId: string): void {
  reply.setCookie(SESSION_COOKIE_NAME, sessionId, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    ...(isSecureRequest(request) ? { secure: true } : {}),
    maxAge: MOBILE_SESSION_MAX_AGE_SECONDS,
  });
}

export function resetMobilePairingStateForTests(): void {
  offers.clear();
  redeemAttempts.clear();
  failedRedeemAttempts.clear();
}

export async function mobilePairingRoutes(app: FastifyInstance, options: MobilePairingRouteOptions): Promise<void> {
  const ownerUserId = options.ownerUserId.trim();
  if (!ownerUserId) throw new Error('[mobile-pairing] ownerUserId must not be blank');
  const now = options.now ?? Date.now;

  app.post('/api/mobile-pairing/offers', async (request, reply) => {
    if (!isLocalOwner(request, ownerUserId)) return reply.status(403).send(localDenied(reply));
    if (!requireCsrf(request)) return reply.status(403).send({ error: 'CSRF token required' });

    const current = now();
    cleanupOffers(current);
    const rawCode = randomBytes(32).toString('base64url');
    const offer: PairingOffer = {
      offerId: `pair_${randomUUID()}`,
      codeHash: hashCode(rawCode),
      expiresAt: current + OFFER_TTL_MS,
      attempts: 0,
      consumed: false,
      createdAt: current,
    };
    offers.set(offer.offerId, offer);
    const body = request.body as { publicOrigin?: unknown } | undefined;
    const requestedOrigin = typeof body?.publicOrigin === 'string' ? normalizeMobileOrigin(body.publicOrigin) : null;
    const publicOrigin = requestedOrigin ?? options.publicOrigin ?? getMobilePublicOrigin();
    const pairUrl = `${publicOrigin ?? ''}/pair#code=${encodeURIComponent(rawCode)}`;
    let qrSvg: string | null = null;
    try {
      qrSvg = await qrCode.toString(pairUrl, { type: 'svg', margin: 1, width: 256 });
    } catch {
      /* QR rendering is optional; the one-time URL remains usable */
    }
    return reply.send({
      offerId: offer.offerId,
      expiresAt: new Date(offer.expiresAt).toISOString(),
      pairUrl,
      qrSvg,
      publicOriginConfigured: Boolean(publicOrigin),
    });
  });

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: redeem is one atomic security transaction; splitting it would widen the check/consume/rotate race.
  app.post('/api/mobile-pairing/redeem', async (request, reply) => {
    const current = now();
    const ip = request.ip || 'unknown';
    if (redeemRateLimited(ip, current)) {
      return reply.status(429).send({ error: 'Too many pairing attempts; try again later' });
    }
    recordRedeemAttempt(ip, current);
    if (!request.sessionUserId || !requireCsrf(request)) {
      return reply.status(403).send({ error: 'Unauthenticated or missing CSRF token' });
    }
    if (request.sessionUserId !== UNPAIRED_USER_ID) {
      return reply.status(409).send({ error: 'This browser session is already paired' });
    }
    const body = request.body as { code?: unknown; deviceLabel?: unknown } | undefined;
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!code || code.length > 256) return reply.status(400).send({ error: 'Invalid pairing code' });

    const hash = hashCode(code);
    let matched: PairingOffer | undefined;
    for (const offer of offers.values()) {
      if (offer.codeHash === hash) {
        matched = offer;
        break;
      }
    }
    if (!matched) {
      const failures = (failedRedeemAttempts.get(ip) ?? 0) + 1;
      failedRedeemAttempts.set(ip, failures);
      if (failures >= MAX_ATTEMPTS) {
        return reply.status(400).send({ error: 'Pairing attempts exhausted; generate a new QR code' });
      }
      return reply.status(400).send({ error: 'Invalid or expired pairing code' });
    }
    if (matched.consumed || matched.expiresAt <= current) {
      offers.delete(matched.offerId);
      return reply.status(400).send({ error: 'Invalid or expired pairing code' });
    }

    // A mismatch on an existing offer consumes an attempt; five failures burn it.
    if (matched.attempts >= MAX_ATTEMPTS || (failedRedeemAttempts.get(ip) ?? 0) >= MAX_ATTEMPTS) {
      matched.consumed = true;
      return reply.status(400).send({ error: 'Pairing code has been locked' });
    }

    const oldSessionId = request.cookies[SESSION_COOKIE_NAME];
    if (!oldSessionId) return reply.status(401).send({ error: 'Missing browser session' });
    matched.consumed = true;
    const deviceId = `dev_${randomUUID()}`;
    const deviceMeta: SessionDeviceMeta = {
      kind: 'mobile-paired',
      deviceId,
      deviceLabel: sanitizeDeviceLabel(body?.deviceLabel),
      pairedAt: new Date(current).toISOString(),
    };
    const upgraded = sessionStore.upgradeSessionToPairedOwner(oldSessionId, ownerUserId, deviceMeta);
    if (!upgraded) return reply.status(401).send({ error: 'Browser session expired; rescan the QR code' });
    setMobileCookie(request, reply, upgraded.sessionId);
    return reply.send({ ok: true, deviceId, userId: ownerUserId });
  });

  app.get('/api/mobile-pairing/devices', async (request, reply) => {
    if (!isLocalOwner(request, ownerUserId)) return reply.status(403).send(localDenied(reply));
    return reply.send({ devices: sessionStore.listPairedDevices(ownerUserId) });
  });

  app.delete<{ Params: { deviceId: string } }>('/api/mobile-pairing/devices/:deviceId', async (request, reply) => {
    if (!isLocalOwner(request, ownerUserId)) return reply.status(403).send(localDenied(reply));
    if (!requireCsrf(request)) return reply.status(403).send({ error: 'CSRF token required' });
    const removed = sessionStore.revokePairedDevice(ownerUserId, request.params.deviceId);
    if (removed.length > 0) options.onRevoked?.(removed);
    return reply.send({ ok: true, removed: removed.length });
  });
}
