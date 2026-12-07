import { createHash } from 'node:crypto';
import { createOutboundFetch } from '../../infrastructure/outbound-fetch.js';

export type MobilePushChannel = 'off' | 'ntfy' | 'wxpusher' | 'serverchan3' | 'wecom';

export interface MobilePushConfig {
  channel: MobilePushChannel;
  ntfyServerUrl: string;
  ntfyTopic: string;
  ntfyToken: string;
  wxpusherAppToken: string;
  wxpusherUid: string;
  serverchanSendKey: string;
  wecomWebhookKey: string;
  wecomWebhookUrl: string;
  publicOrigin: string;
  suppressWhenActive: boolean;
}

export interface MobilePushPayload {
  title: string;
  message: string;
  threadId?: string;
  focusMessageId?: string;
  priority?: 3 | 4;
  tags?: string[];
}

export interface MobilePushResult {
  ok: boolean;
  channel: MobilePushChannel;
  sent: boolean;
  error?: string;
}

const DEFAULTS: MobilePushConfig = {
  channel: 'off',
  ntfyServerUrl: 'https://ntfy.sh',
  ntfyTopic: '',
  ntfyToken: '',
  wxpusherAppToken: '',
  wxpusherUid: '',
  serverchanSendKey: '',
  wecomWebhookKey: '',
  wecomWebhookUrl: '',
  publicOrigin: '',
  suppressWhenActive: true,
};

const SECRET_KEYS = [
  'ntfyToken',
  'wxpusherAppToken',
  'serverchanSendKey',
  'wecomWebhookKey',
  'wecomWebhookUrl',
] as const;

const MASK = '********';

function mask(value: string): string {
  if (!value) return '';
  return value.length <= 8 ? MASK : `${MASK}${value.slice(-4)}`;
}

export function maskMobilePushConfig(config: MobilePushConfig): Record<string, unknown> {
  const settings: Record<string, unknown> = { ...config };
  for (const key of SECRET_KEYS) settings[key] = mask(config[key]);
  return settings;
}

export function normalizeMobilePushConfig(input: unknown, previous?: Partial<MobilePushConfig>): MobilePushConfig {
  const raw = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const read = (key: keyof MobilePushConfig, fallback: string): string => {
    const value = raw[key];
    if (typeof value !== 'string') return fallback;
    if (SECRET_KEYS.includes(key as (typeof SECRET_KEYS)[number]) && value.startsWith(MASK)) {
      const previousValue = previous?.[key];
      return typeof previousValue === 'string' ? previousValue : '';
    }
    return value.trim();
  };
  const channel = ['off', 'ntfy', 'wxpusher', 'serverchan3', 'wecom'].includes(String(raw.channel))
    ? (raw.channel as MobilePushChannel)
    : 'off';
  return {
    channel,
    ntfyServerUrl: read('ntfyServerUrl', DEFAULTS.ntfyServerUrl),
    ntfyTopic: read('ntfyTopic', ''),
    ntfyToken: read('ntfyToken', ''),
    wxpusherAppToken: read('wxpusherAppToken', ''),
    wxpusherUid: read('wxpusherUid', ''),
    serverchanSendKey: read('serverchanSendKey', ''),
    wecomWebhookKey: read('wecomWebhookKey', ''),
    wecomWebhookUrl: read('wecomWebhookUrl', ''),
    publicOrigin: read('publicOrigin', ''),
    suppressWhenActive: typeof raw.suppressWhenActive === 'boolean' ? raw.suppressWhenActive : true,
  };
}

/**
 * Outbound-only push notifier. Every URL crosses the same HTTPS/private-address
 * guard before fetch; notification bodies are UTF-8 JSON, never non-ASCII
 * headers (undici rejects those as ByteString).
 */
export class MobilePushNotifier {
  private readonly fetchImpl: typeof fetch;
  constructor(fetchImpl: typeof fetch = createOutboundFetch()) {
    this.fetchImpl = fetchImpl;
  }

  async send(config: MobilePushConfig, payload: MobilePushPayload): Promise<MobilePushResult> {
    try {
      if (config.channel === 'off') return { ok: false, channel: config.channel, sent: false, error: 'push disabled' };
      if (config.channel === 'ntfy') {
        await this.sendNtfy(config, payload);
        return { ok: true, channel: config.channel, sent: true };
      }
      if (config.channel === 'wxpusher') {
        await this.sendWxPusher(config, payload);
        return { ok: true, channel: config.channel, sent: true };
      }
      if (config.channel === 'serverchan3') {
        await this.sendServerChan(config, payload);
        return { ok: true, channel: config.channel, sent: true };
      }
      if (config.channel === 'wecom') {
        await this.sendWecom(config, payload);
        return { ok: true, channel: config.channel, sent: true };
      }
      return { ok: false, channel: config.channel, sent: false, error: 'unsupported channel' };
    } catch (error) {
      return {
        ok: false,
        channel: config.channel,
        sent: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private deepLink(config: MobilePushConfig, payload: MobilePushPayload): string | null {
    const origin = config.publicOrigin.trim().replace(/\/+$/, '');
    if (!origin || !payload.threadId) return null;
    const query = new URLSearchParams({ thread: payload.threadId });
    if (payload.focusMessageId) query.set('focus', payload.focusMessageId);
    return `${origin}/?${query.toString()}`;
  }

  private guardUrl(raw: string): string {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error('push URL must be an absolute URL');
    }
    if (parsed.protocol !== 'https:') throw new Error('push URL must use https://');
    const host = parsed.hostname.toLowerCase();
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
      throw new Error('push SSRF guard rejected private/loopback destination');
    }
    return parsed.href;
  }

  private async ntfyBody(config: MobilePushConfig, payload: MobilePushPayload): Promise<Response> {
    const base = this.guardUrl(config.ntfyServerUrl.replace(/\/+$/, ''));
    if (!config.ntfyTopic.trim()) throw new Error('ntfy topic is required');
    // URL.href normalizes a host-only input with a trailing slash; do not double it.
    const endpoint = base.endsWith('/') ? base : `${base}/`;
    const deepLink = this.deepLink(config, payload);
    const body: Record<string, unknown> = {
      topic: config.ntfyTopic.trim(),
      title: payload.title,
      message: payload.message,
      priority: payload.priority ?? 4,
      tags: payload.tags ?? ['cat', 'bell'],
    };
    if (deepLink) {
      body.click = deepLink;
      body.actions = [
        { action: 'view', label: '打开 Clowder 处理', url: deepLink, clear: true },
        {
          action: 'view',
          label: '查看猫猫球汇总',
          url: `${config.publicOrigin.replace(/\/+$/, '')}/?view=concierge`,
          clear: true,
        },
      ];
    }
    const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' };
    if (config.ntfyToken.trim()) headers.authorization = `Bearer ${config.ntfyToken.trim()}`;
    const response = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`ntfy HTTP ${response.status}`);
    return response;
  }

  private async sendNtfy(config: MobilePushConfig, payload: MobilePushPayload): Promise<void> {
    await this.ntfyBody(config, payload);
  }

  private async sendWxPusher(config: MobilePushConfig, payload: MobilePushPayload): Promise<void> {
    if (!config.wxpusherAppToken || !config.wxpusherUid) throw new Error('WxPusher AppToken/UID is required');
    const response = await this.fetchImpl('https://wxpusher.zjiecode.com/api/send/message', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        appToken: config.wxpusherAppToken,
        uids: config.wxpusherUid
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean),
        summary: payload.title,
        content: payload.message,
        contentType: 3,
      }),
    });
    if (!response.ok) throw new Error(`WxPusher HTTP ${response.status}`);
    const body = (await response.json().catch(() => ({}))) as { code?: number };
    if (body.code !== 1000) throw new Error('WxPusher rejected the push');
  }

  private async sendServerChan(config: MobilePushConfig, payload: MobilePushPayload): Promise<void> {
    if (!config.serverchanSendKey) throw new Error('Server酱 SendKey is required');
    const response = await this.fetchImpl(
      `https://sctapi.ftqq.com/${encodeURIComponent(config.serverchanSendKey)}.send`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ title: payload.title, desp: payload.message }),
      },
    );
    if (!response.ok) throw new Error(`Server酱 HTTP ${response.status}`);
  }

  private async sendWecom(config: MobilePushConfig, payload: MobilePushPayload): Promise<void> {
    const rawUrl =
      config.wecomWebhookUrl.trim() ||
      (config.wecomWebhookKey.trim()
        ? `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${encodeURIComponent(config.wecomWebhookKey.trim())}`
        : '');
    if (!rawUrl) throw new Error('WeCom webhook key is required');
    const url = this.guardUrl(rawUrl);
    if (new URL(url).hostname !== 'qyapi.weixin.qq.com') throw new Error('WeCom webhook host is not allowed');
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { content: `**${payload.title}**\n${payload.message}` } }),
    });
    if (!response.ok) throw new Error(`WeCom HTTP ${response.status}`);
  }
}

export function notificationForDecision(input: {
  catName: string;
  threadTitle: string;
  threadId: string;
  messageId?: string;
  summary: string;
}): MobilePushPayload {
  return {
    title: `🐾 ${input.catName} 请求你处理`,
    message: `线程：${input.threadTitle}\n待确认：${input.summary.slice(0, 120)}`,
    threadId: input.threadId,
    focusMessageId: input.messageId,
    priority: 4,
    tags: ['cat', 'bell'],
  };
}

export function notificationForCompletion(input: {
  threadTitle: string;
  threadId: string;
  catName?: string;
}): MobilePushPayload {
  return {
    title: `✅ 猫猫完成 · ${input.catName ?? 'Clowder'}`,
    message: `线程：${input.threadTitle}\n任务已结束，点击查看结果。`,
    threadId: input.threadId,
    priority: 3,
    tags: ['cat', 'white_check_mark'],
  };
}

export function hashPushTopic(topic: string): string {
  return createHash('sha256').update(topic).digest('hex').slice(0, 12);
}
