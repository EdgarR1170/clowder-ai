import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { SESSION_COOKIE_NAME, sessionStore } from '../../infrastructure/session-auth.js';
import type { RelayRpcPort } from './ntfy-relay-bridge.js';

type CatLike = {
  id?: unknown;
  available?: unknown;
  roster?: { available?: unknown } | null;
  accountRef?: unknown;
  configurationSource?: unknown;
  mentionPatterns?: unknown;
};
type ThreadLike = { preferredCats?: unknown };

function idempotencyKeyFor(clientMsgId: string): string {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientMsgId)
    ? clientMsgId
    : randomUUID();
}

function isAvailableCat(cat: CatLike): cat is CatLike & { id: string } {
  if (typeof cat.id !== 'string') return false;
  if (cat.roster && typeof cat.roster === 'object') return cat.roster.available !== false;
  return cat.available !== false;
}

export function hasExplicitCatMention(text: string): boolean {
  return /(^|\s)@[^\s]+/u.test(text);
}

/** Pick a real available duty/fallback cat when the owner did not name one. */
export function selectFallbackCat(
  cats: readonly CatLike[],
  preferredCats: readonly string[],
  dutyCatProfileId: string | null,
  text: string,
): string | null {
  if (hasExplicitCatMention(text)) return null;
  const available = cats.filter(isAvailableCat);
  if (available.length === 0) return null;
  for (const preferred of [...preferredCats, dutyCatProfileId].filter((id): id is string => Boolean(id))) {
    if (available.some((cat) => cat.id === preferred)) return preferred;
  }
  // The field-proven duty cat is the safest fallback when no explicit
  // preference exists; otherwise use the first genuinely available cat.
  const jinge = available.find((cat) => cat.id === 'jinge');
  if (jinge) return jinge.id;
  const bound = available.find(
    (cat) =>
      (typeof cat.accountRef === 'string' && cat.accountRef.length > 0) ||
      cat.configurationSource === 'managed_account',
  );
  return bound?.id ?? available[0]?.id ?? null;
}

/**
 * The bridge exposes only these fixed business routes to decrypted phone RPC.
 * It uses a server-minted loopback owner session and never forwards a URL,
 * header, host or arbitrary HTTP request from the phone.
 */
export function createMobileRelayRpc(app: FastifyInstance, ownerUserId: string): RelayRpcPort {
  const token = sessionStore.create(ownerUserId, { localOwner: true });
  const session = sessionStore.resolve(token);
  if (!session) throw new Error('[mobile-relay] failed to mint internal owner session');
  const cookie = `${SESSION_COOKIE_NAME}=${token}`;
  const csrfToken = session.csrfToken;

  async function json(method: 'GET' | 'POST', url: string, body?: unknown): Promise<Record<string, unknown>> {
    const response = await app.inject({
      method,
      url,
      headers: {
        cookie,
        'x-csrf-token': csrfToken,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    if (response.statusCode >= 400) throw new Error(`relay rpc ${method} ${url} HTTP ${response.statusCode}`);
    try {
      return response.json() as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  async function conciergeThread(): Promise<{ threadId: string; messages: unknown[] }> {
    const created = await json('POST', '/api/concierge/thread', {});
    const threadId = typeof created.threadId === 'string' ? created.threadId : '';
    if (!threadId) throw new Error('concierge thread unavailable');
    const history = await json('GET', `/api/messages?threadId=${encodeURIComponent(threadId)}&limit=20`);
    return { threadId, messages: Array.isArray(history.messages) ? history.messages : [] };
  }

  return {
    async 'sync.request'(payload) {
      const [cats, decisionsResponse, threadsResponse, concierge] = await Promise.all([
        json('GET', '/api/cats'),
        json('GET', '/api/concierge/work/decisions?view=unified&includeUserMentions=true&limit=20'),
        json('GET', '/api/threads?view=sidebar'),
        conciergeThread().catch(() => ({ threadId: '', messages: [] })),
      ]);
      return {
        type: 'snapshot',
        cats: Array.isArray(cats.cats) ? cats.cats : [],
        decisions: Array.isArray(decisionsResponse.items) ? decisionsResponse.items : [],
        threads: Array.isArray(threadsResponse.threads) ? threadsResponse.threads : [],
        concierge: { threadId: concierge.threadId, messages: concierge.messages },
        ...(payload.activeThreadId ? { activeThreadId: payload.activeThreadId } : {}),
      };
    },
    async 'concierge.send'(payload) {
      const thread = await conciergeThread();
      const [catsResponse, configResponse, threadResponse] = await Promise.all([
        json('GET', '/api/cats').catch(() => ({})),
        json('GET', '/api/concierge/config').catch(() => ({})),
        json('GET', `/api/threads/${encodeURIComponent(thread.threadId)}`).catch(() => ({})),
      ]);
      const cats = Array.isArray((catsResponse as { cats?: unknown }).cats)
        ? (catsResponse as { cats: CatLike[] }).cats
        : [];
      const config = ((configResponse as { config?: unknown }).config ?? {}) as { dutyCatProfileId?: unknown };
      const threadRecord = threadResponse as ThreadLike;
      const preferredCats = Array.isArray(threadRecord.preferredCats)
        ? threadRecord.preferredCats.filter((id): id is string => typeof id === 'string')
        : [];
      const fallback = selectFallbackCat(
        cats,
        preferredCats,
        typeof config.dutyCatProfileId === 'string' ? config.dutyCatProfileId : null,
        payload.text,
      );
      await json('POST', '/api/messages', {
        threadId: thread.threadId,
        content: payload.text,
        idempotencyKey: idempotencyKeyFor(payload.clientMsgId),
        ...(fallback ? { mentions: [fallback] } : {}),
      });
      return { type: 'ack', threadId: thread.threadId, clientMsgId: payload.clientMsgId };
    },
    async 'decision.resolve'(payload) {
      await json('POST', '/api/concierge/confirm', {
        confirmationId: payload.decisionId,
        status: payload.action === 'approve' ? 'confirmed' : 'cancelled',
      });
      return { type: 'ack', decisionId: payload.decisionId, action: payload.action };
    },
    async 'thread.fetch'(payload) {
      const history = await json(
        'GET',
        `/api/messages?threadId=${encodeURIComponent(payload.threadId)}&limit=${payload.limit ?? 30}`,
      );
      return {
        type: 'thread',
        threadId: payload.threadId,
        messages: Array.isArray(history.messages) ? history.messages : [],
      };
    },
    async 'thread.send'(payload) {
      await json('POST', '/api/messages', {
        threadId: payload.threadId,
        content: payload.text,
        idempotencyKey: idempotencyKeyFor(payload.clientMsgId),
        ...(payload.mentions?.length ? { mentions: payload.mentions } : {}),
      });
      return { type: 'ack', threadId: payload.threadId, clientMsgId: payload.clientMsgId };
    },
  };
}
