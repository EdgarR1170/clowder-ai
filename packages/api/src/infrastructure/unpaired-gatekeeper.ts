import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { isDirectLoopbackRequest } from '../utils/loopback-request.js';
import { UNPAIRED_USER_ID } from './session-auth.js';

const ALLOWED_GET_PATHS = new Set(['/api/session', '/api/health']);
const ALLOWED_POST_PATHS = new Set(['/api/mobile-pairing/redeem']);

function pathnameOf(url: string): string {
  const raw = url.split('?')[0] ?? '/';
  return raw || '/';
}

function isApiOrUpload(pathname: string): boolean {
  return (
    pathname === '/api' || pathname.startsWith('/api/') || pathname === '/uploads' || pathname.startsWith('/uploads/')
  );
}

/**
 * Global P1 gate for public tunnels.
 *
 * A public Funnel makes the Fastify listener globally reachable. The frontend
 * redirect is only UX; it is not an authorization boundary. Every non-loopback
 * request carrying no session or the unpaired-user identity is denied before a
 * route handler can read thread/cat/upload data. The three protocol endpoints
 * needed to establish pairing remain reachable.
 */
export function isAllowedUnpairedRequest(method: string, url: string): boolean {
  const pathname = pathnameOf(url);
  const normalizedMethod = method.toUpperCase();
  if (normalizedMethod === 'GET' && ALLOWED_GET_PATHS.has(pathname)) return true;
  if (normalizedMethod === 'POST' && ALLOWED_POST_PATHS.has(pathname)) return true;
  // CORS preflight for the pairing POST when the phone talks to the API origin
  // directly instead of the same-origin Next proxy.
  if (normalizedMethod === 'OPTIONS' && ALLOWED_POST_PATHS.has(pathname)) return true;
  return false;
}

function shouldDeny(request: FastifyRequest): boolean {
  if (isDirectLoopbackRequest(request)) return false;
  const userId = request.sessionUserId;
  if (userId && userId !== UNPAIRED_USER_ID) return false;
  const pathname = pathnameOf(request.url);
  if (!isApiOrUpload(pathname)) return false;
  return !isAllowedUnpairedRequest(request.method, request.url);
}

export async function unpairedGatekeeper(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!shouldDeny(request)) return;
    return reply.code(401).send({ error: 'Device pairing required' });
  });
}

export const unpairedGatekeeperPlugin = fp(unpairedGatekeeper, {
  name: 'unpaired-gatekeeper',
  dependencies: ['session-auth'],
});
