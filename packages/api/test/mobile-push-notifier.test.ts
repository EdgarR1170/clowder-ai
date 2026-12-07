import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MobilePushNotifier,
  maskMobilePushConfig,
  normalizeMobilePushConfig,
  notificationForDecision,
} from '../src/services/mobile-push/mobile-push-notifier.js';

function config(overrides: Record<string, unknown> = {}) {
  return normalizeMobilePushConfig({
    channel: 'ntfy',
    ntfyServerUrl: 'https://ntfy.sh',
    ntfyTopic: 'clowder-secret-topic',
    publicOrigin: 'https://pc.tailnet.ts.net',
    ...overrides,
  });
}

test('ntfy sends Chinese/emoji in a UTF-8 JSON body and ASCII-only headers', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const notifier = new MobilePushNotifier(async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const result = await notifier.send(
    config(),
    notificationForDecision({
      catName: '缅因猫',
      threadTitle: '登录鉴权重构',
      threadId: 'thr_abc123',
      messageId: 'msg_xyz789',
      summary: '申请运行 pnpm test 验证配对守卫',
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://ntfy.sh/');
  const headers = new Headers(calls[0]?.init?.headers);
  for (const [key, value] of headers.entries()) {
    assert.ok([...key].every((char) => char.charCodeAt(0) <= 0x7f));
    assert.ok([...value].every((char) => char.charCodeAt(0) <= 0x7f));
  }
  const body = JSON.parse(String(calls[0]?.init?.body));
  assert.equal(body.topic, 'clowder-secret-topic');
  assert.match(body.title, /缅因猫/);
  assert.match(body.message, /登录鉴权重构/);
  assert.equal(body.click, 'https://pc.tailnet.ts.net/?thread=thr_abc123&focus=msg_xyz789');
  assert.equal(body.actions[0].url, body.click);
});

test('ntfy SSRF guard rejects localhost and cloud metadata before fetch', async () => {
  for (const host of ['https://127.0.0.1', 'https://localhost', 'https://169.254.169.254']) {
    let called = false;
    const notifier = new MobilePushNotifier(async () => {
      called = true;
      return new Response('{}', { status: 200 });
    });
    const result = await notifier.send(config({ ntfyServerUrl: host }), {
      title: 'x',
      message: 'y',
    });
    assert.equal(result.ok, false);
    assert.equal(called, false, `${host} must not reach fetch`);
  }
});

test('mobile push config masks secrets and preserves them when the mask is echoed back', () => {
  const initial = normalizeMobilePushConfig({
    channel: 'ntfy',
    ntfyToken: 'tk_secret_abcdef',
    wxpusherAppToken: 'AT_secret_123456',
  });
  const masked = maskMobilePushConfig(initial) as Record<string, string>;
  assert.match(masked.ntfyToken, /^\*{8}/);
  assert.match(masked.ntfyToken, /cdef$/);
  const updated = normalizeMobilePushConfig({ ...masked, channel: 'ntfy' }, initial);
  assert.equal(updated.ntfyToken, 'tk_secret_abcdef');
  assert.equal(updated.wxpusherAppToken, 'AT_secret_123456');
});
