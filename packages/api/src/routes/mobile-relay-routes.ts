import { createRequire } from 'node:module';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getMobilePublicOrigin } from '../config/frontend-origin.js';
import type { RelayRpcPort } from '../services/mobile-relay/ntfy-relay-bridge.js';
import { NtfyRelayService } from '../services/mobile-relay/ntfy-relay-service.js';
import { isDirectLoopbackRequest } from '../utils/loopback-request.js';

export interface MobileRelayRouteOptions {
  ownerUserId: string;
  serverUrl: string;
  alertTopic?: string | null;
  pocketShellUrl?: string;
  rpc: RelayRpcPort;
  service?: NtfyRelayService;
}

const require = createRequire(import.meta.url);
const qrCode = require('qrcode') as {
  toString(text: string, options: Record<string, unknown>): Promise<string>;
};

function localOwner(request: FastifyRequest, ownerUserId: string): boolean {
  return (
    isDirectLoopbackRequest(request) && request.sessionUserId === ownerUserId && request.sessionIsLocalOwner === true
  );
}

function csrf(request: FastifyRequest): boolean {
  const header = request.headers['x-csrf-token'];
  return Boolean(request.sessionCsrfToken && typeof header === 'string' && header === request.sessionCsrfToken);
}

function denied(reply: FastifyReply): { error: string } {
  reply.status(403);
  return { error: '5G relay settings are available only to the local owner' };
}

function resolveShellUrl(explicit?: string): string {
  if (explicit?.trim()) return explicit.trim().replace(/\/+$/, '');
  const publicOrigin = getMobilePublicOrigin();
  return `${publicOrigin ?? ''}/pocket/index.html`;
}

export async function mobileRelayRoutes(app: FastifyInstance, options: MobileRelayRouteOptions): Promise<void> {
  const ownerUserId = options.ownerUserId.trim();
  if (!ownerUserId) throw new Error('[mobile-relay] ownerUserId must not be blank');
  const shellUrl = resolveShellUrl(options.pocketShellUrl);
  const service =
    options.service ??
    new NtfyRelayService({
      ownerUserId,
      serverUrl: options.serverUrl,
      ...(options.alertTopic ? { alertTopic: options.alertTopic } : {}),
      pocketShellUrl: shellUrl,
      rpc: options.rpc,
    });
  app.addHook('onClose', async () => service.stopAll());

  app.get('/api/mobile-relay/config', async (request, reply) => {
    if (!localOwner(request, ownerUserId)) return reply.status(403).send(denied(reply));
    return reply.send({ config: service.status(), pocketShellUrl: shellUrl });
  });

  app.post('/api/mobile-relay/pair', async (request, reply) => {
    if (!localOwner(request, ownerUserId)) return reply.status(403).send(denied(reply));
    if (!csrf(request)) return reply.status(403).send({ error: 'CSRF token required' });
    const body = request.body as { deviceLabel?: unknown } | undefined;
    const label = typeof body?.deviceLabel === 'string' ? body.deviceLabel : 'Android Chrome';
    const pairing = service.createPairing(label);
    service.start(pairing.kid);
    let qrSvg: string | null = null;
    try {
      qrSvg = await qrCode.toString(pairing.pocketUrl, { type: 'svg', margin: 1, width: 256 });
    } catch {
      /* link remains usable if QR rendering fails */
    }
    return reply.send({ ...pairing, qrSvg, pocketShellUrl: shellUrl });
  });

  app.delete<{ Params: { kid: string } }>('/api/mobile-relay/devices/:kid', async (request, reply) => {
    if (!localOwner(request, ownerUserId)) return reply.status(403).send(denied(reply));
    if (!csrf(request)) return reply.status(403).send({ error: 'CSRF token required' });
    const removed = service.revoke(request.params.kid);
    return reply.status(removed ? 200 : 404).send({ ok: removed });
  });
}
