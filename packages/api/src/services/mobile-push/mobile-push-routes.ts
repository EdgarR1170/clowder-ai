import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getMobilePublicOrigin } from '../../config/frontend-origin.js';
import { isDirectLoopbackRequest } from '../../utils/loopback-request.js';
import {
  type MobilePushConfig,
  MobilePushNotifier,
  maskMobilePushConfig,
  normalizeMobilePushConfig,
} from './mobile-push-notifier.js';

export class MobilePushConfigStore {
  private readonly configs = new Map<string, MobilePushConfig>();

  get(ownerUserId: string): MobilePushConfig {
    const current = this.configs.get(ownerUserId);
    return current ? { ...current } : normalizeMobilePushConfig({});
  }

  save(ownerUserId: string, input: unknown): MobilePushConfig {
    const next = normalizeMobilePushConfig(input, this.configs.get(ownerUserId));
    this.configs.set(ownerUserId, next);
    return { ...next };
  }
}

export interface MobilePushRouteOptions {
  ownerUserId: string;
  store: MobilePushConfigStore;
  notifier?: MobilePushNotifier;
  publicOrigin?: string | null;
}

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
  return { error: 'Mobile push settings are available only to the local owner' };
}

export async function mobilePushRoutes(app: FastifyInstance, options: MobilePushRouteOptions): Promise<void> {
  const ownerUserId = options.ownerUserId.trim();
  if (!ownerUserId) throw new Error('[mobile-push] ownerUserId must not be blank');
  const notifier = options.notifier ?? new MobilePushNotifier();

  app.get('/api/mobile-push/config', async (request, reply) => {
    if (!localOwner(request, ownerUserId)) return reply.status(403).send(denied(reply));
    const config = options.store.get(ownerUserId);
    return reply.send({
      config: maskMobilePushConfig(config),
      publicOrigin: options.publicOrigin ?? getMobilePublicOrigin(),
    });
  });

  app.put('/api/mobile-push/config', async (request, reply) => {
    if (!localOwner(request, ownerUserId)) return reply.status(403).send(denied(reply));
    if (!csrf(request)) return reply.status(403).send({ error: 'CSRF token required' });
    const config = options.store.save(ownerUserId, request.body);
    return reply.send({ config: maskMobilePushConfig(config) });
  });

  app.post('/api/mobile-push/test', async (request, reply) => {
    if (!localOwner(request, ownerUserId)) return reply.status(403).send(denied(reply));
    if (!csrf(request)) return reply.status(403).send({ error: 'CSRF token required' });
    const config = options.store.get(ownerUserId);
    const origin = config.publicOrigin || options.publicOrigin || getMobilePublicOrigin() || '';
    const result = await notifier.send(
      { ...config, publicOrigin: origin },
      {
        title: '🐾 Clowder 手机推送测试',
        message: '如果你看到这条通知，手机推送与 Deep Link 配置已生效。',
        priority: 4,
        tags: ['cat', 'bell'],
      },
    );
    return reply.status(result.ok ? 200 : 502).send(result);
  });
}
