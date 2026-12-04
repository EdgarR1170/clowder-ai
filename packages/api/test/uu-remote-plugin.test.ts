import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { createUuRemotePlugin } from '../src/domains/plugin/bundled-packages/uu-remote/0.1.4/runtime/index.js';
import { FilesystemVerifiedPluginPackageLocator } from '../src/domains/plugin/external-runtime/filesystem-package-locator.js';
import { HostInventoryControlPlane } from '../src/domains/plugin/host-inventory/control-plane.js';
import { MemoryPluginInventoryStore } from '../src/domains/plugin/host-inventory/stores.js';
import { PluginManagerPackageAssetService } from '../src/domains/plugin/manager/plugin-package-assets.js';
import { OFFICIAL_BUNDLED_CATALOG_ENTRIES, OFFICIAL_PLUGIN_CATALOG } from '../src/domains/plugin/official-catalog.js';
import { OfficialPluginPackageInstaller } from '../src/domains/plugin/official-package-installer.js';

const realFetch = globalThis.fetch;
const tempDirs: string[] = [];

beforeEach(() => {
  process.env.CAT_CAFE_API_URL = 'http://127.0.0.1:1';
  process.env.CAT_CAFE_INVOCATION_ID = 'test-invocation';
  process.env.CAT_CAFE_CALLBACK_TOKEN = 'test-token';
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createMockUpstreamApi() {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  let proposalPending = true;
  let runtimePending = true;

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : undefined;
    const method = req.method ?? 'GET';
    const url = req.url ?? '/';
    calls.push({ method, url, body });

    const json = (status: number, payload: unknown, extraHeaders: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders });
      res.end(JSON.stringify(payload));
    };

    if (method === 'GET' && url === '/api/session') {
      return json(
        200,
        { userId: 'owner-1', csrfToken: 'upstream-csrf-1' },
        { 'set-cookie': 'cat_cafe_session=sess-1; HttpOnly; SameSite=Strict; Path=/' },
      );
    }

    if (method !== 'GET' && req.headers['x-csrf-token'] !== 'upstream-csrf-1') {
      return json(403, { error: 'Missing upstream CSRF token' });
    }

    if (method === 'GET' && url === '/avatars/ragdoll.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>');
      return;
    }

    if (method === 'GET' && url === '/api/cats') {
      return json(200, {
        cats: [
          {
            id: 'opus',
            nickname: '布偶猫',
            breed: 'ragdoll',
            avatar: '/avatars/ragdoll.svg',
            roster: { family: 'claude', roles: ['architect'], lead: true, available: true },
          },
          {
            id: 'codex',
            nickname: '缅因猫',
            breed: 'mainecoon',
            roster: { family: 'codex', roles: ['reviewer'], lead: false, available: true },
          },
          {
            id: 'gemini',
            nickname: '暹罗猫',
            breed: 'siamese',
            roster: { family: 'gemini', roles: ['designer'], lead: false, available: true },
          },
          {
            id: 'dot-retired',
            nickname: '停用测试猫',
            breed: 'turkish-van',
            roster: { family: 'other', roles: [], lead: false, available: false },
          },
        ],
      });
    }

    if (method === 'GET' && url.startsWith('/api/threads?')) {
      return json(200, {
        threads: [
          { id: 'thread-1', title: '远程工作台改造', updatedAt: 1700000010000 },
          { id: 'thread-2', title: '日常巡检', updatedAt: 1700000000000 },
        ],
      });
    }

    if (method === 'GET' && url === '/api/threads/thread-1') {
      return json(200, { id: 'thread-1', title: '远程工作台改造' });
    }

    if (method === 'GET' && url.startsWith('/api/messages?threadId=thread-1')) {
      const longCode = [
        '已完成核心模块拆分：',
        '```ts',
        ...Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`),
        '```',
      ].join('\n');
      return json(200, {
        messages: [{ id: 'm-1', catId: 'opus', role: 'assistant', content: longCode, timestamp: 1700000005000 }],
        hasMore: false,
        historyPageCursor: null,
      });
    }

    if (method === 'GET' && url === '/api/executions/active?scope=all') {
      return json(200, {
        executions: [
          {
            executionId: 'exec-1',
            invocationId: 'inv-1',
            threadId: 'thread-1',
            catId: 'codex',
            phaseLabel: '正在审查路由与会话边界',
            startedAt: Date.now() - 18_000,
          },
        ],
      });
    }

    if (method === 'GET' && url === '/api/approval-hub/pending') {
      return json(200, {
        items: proposalPending
          ? [
              {
                proposalId: 'prop-1',
                sourceFeatureId: 'F128',
                requesterCatId: 'opus',
                ownerUserId: 'owner-1',
                summary: '申请开启新阶段验证线程',
                detail: { command: 'pnpm --filter @cat-cafe/api test' },
                navigation: { state: 'available', approvalCardRef: { threadId: 'thread-1', messageId: 'm-1' } },
                inlineApprovable: true,
                createdAt: 1700000008000,
              },
            ]
          : [],
      });
    }

    if (method === 'GET' && url.startsWith('/api/concierge/work/decisions')) {
      return json(200, {
        items: [
          ...(runtimePending
            ? [
                {
                  kind: 'approval',
                  decisionRef: 'rt:int-1',
                  runtimeInteraction: { interactionId: 'int-1', requesterCatId: 'opus', createdAt: 1700000009000 },
                },
              ]
            : []),
          {
            kind: 'user_mention',
            userMention: {
              threadId: 'thread-1',
              threadTitle: '远程工作台改造',
              messageId: 'm-mention-1',
              revision: 2,
              catId: 'gemini',
              content: '@你 视觉稿已对齐 DESIGN.md，请确认',
              timestamp: 1700000007000,
              handled: false,
            },
          },
        ],
      });
    }

    if (method === 'GET' && url === '/api/runtime-interactions/int-1') {
      return json(200, {
        interaction: {
          status: runtimePending ? 'pending' : 'answered',
          revision: 1,
          createdAt: 1700000009000,
          cardRef: { threadId: 'thread-1', messageId: 'm-1', blockId: 'b-1' },
          request: {
            interactionId: 'int-1',
            kind: 'approval',
            title: '布偶猫申请执行测试命令',
            command: 'pnpm --filter @cat-cafe/web test',
            owner: { userId: 'owner-1', catId: 'opus', threadId: 'thread-1', invocationId: 'inv-opus' },
            decisions: [
              { id: 'allow', label: '批准执行', outcome: 'accept' },
              { id: 'deny', label: '拒绝', outcome: 'decline' },
            ],
          },
        },
      });
    }

    if (method === 'POST' && url === '/api/routing/preview') {
      return json(200, {
        targetCats: ['opus', 'codex'],
        reason: { kind: 'explicit_mention' },
      });
    }

    if (method === 'POST' && url === '/api/messages') {
      return json(202, { userMessageId: 'msg-user-99' });
    }

    if (method === 'POST' && url === '/api/proposals/prop-1/approve') {
      proposalPending = false;
      return json(200, { status: 'approved', threadId: 'thread-new' });
    }

    if (method === 'POST' && url === '/api/runtime-interactions/int-1/respond') {
      runtimePending = false;
      return json(200, { status: 'answered' });
    }

    if (method === 'POST' && url === '/api/concierge/work/mentions/thread-1/resolve') {
      return json(200, { status: 'resolved' });
    }

    if (method === 'POST' && url === '/api/threads/thread-1/executions/live/exec-1/cancel') {
      return json(200, { cancelled: true });
    }

    return json(404, { error: `Unhandled mock route: ${method} ${url}` });
  });

  return {
    calls,
    async listen() {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      return `http://127.0.0.1:${port}`;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('official.uu-remote installs from bundled archive and exposes valid PDL console + README', async () => {
  const entry = OFFICIAL_PLUGIN_CATALOG.find((item) => item.pluginId === 'official.uu-remote');
  assert.ok(entry, 'official.uu-remote is registered in OFFICIAL_PLUGIN_CATALOG');
  assert.equal(entry.distribution, 'bundled');

  const root = await mkdtemp(join(tmpdir(), 'uu-remote-install-'));
  tempDirs.push(root);
  const store = new MemoryPluginInventoryStore();
  const inventory = new HostInventoryControlPlane(store);
  const locator = new FilesystemVerifiedPluginPackageLocator(root);
  const installer = new OfficialPluginPackageInstaller({
    inventory,
    packagesRoot: root,
    catalog: OFFICIAL_BUNDLED_CATALOG_ENTRIES,
  });

  await installer.install(entry.catalogId, { version: entry.version, packageDigest: entry.packageDigest });
  const assets = new PluginManagerPackageAssetService({
    inventory: store,
    packages: locator,
    packagesRoot: root,
  });

  const consoleData = await assets.readConsole('official.uu-remote');
  assert.equal(entry.version, '0.1.4');
  assert.equal(consoleData.pdl?.ns, 'uuRemote');
  assert.ok(consoleData.pdl?.views?.['uuRemote.panel']);
  assert.equal(consoleData.components?.css.length, 1);
  assert.equal(consoleData.components?.js.length, 2);
  assert.match(consoleData.components?.js[0] ?? '', /__CLOWDER_UU_IME__/);
  assert.match(consoleData.components?.js[1] ?? '', /plugin:official\.uu-remote\/hud/);
  assert.match(consoleData.components?.css[0] ?? '', /uu-ime-dock/);
  assert.ok(consoleData.i18n?.zh);
  assert.ok(consoleData.i18n?.en);

  const readme = await assets.readReadme('official.uu-remote');
  assert.ok(readme?.includes('网易 UU 远程'));
});

test('official.uu-remote serves loopback /remote with CSRF guard, approvals, routing preview, quick send, and PDL panel', async () => {
  const upstreamMock = createMockUpstreamApi();
  const upstreamBase = await upstreamMock.listen();
  const spawnedWindows: Array<{ url: string; width: number; height: number }> = [];
  const kbdActions: string[] = [];
  let kbdClosed = false;
  let kbdVisible = false;

  const configValues = new Map<string, unknown>([
    ['holdToApproveMs', 600],
    ['quickPhrases', '继续推进,跑测试并汇报'],
  ]);

  const plugin = createUuRemotePlugin({
    listenPort: 0,
    upstreamBase,
    spawnWindow: async (spec: { url: string; width: number; height: number }) => {
      spawnedWindows.push(spec);
    },
    touchKeyboard: {
      async execute(action: string) {
        kbdActions.push(action);
        if (action === 'show') kbdVisible = true;
        else if (action === 'hide') kbdVisible = false;
        else if (action === 'toggle') kbdVisible = !kbdVisible;
        return {
          ok: true,
          supported: true,
          visible: kbdVisible,
          rect: kbdVisible
            ? { left: 0, top: 1400, right: 1080, bottom: 2340, width: 1080, height: 940 }
            : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
        };
      },
      close() {
        kbdClosed = true;
      },
    },
  }).create();

  const host = {
    pluginInstanceId: 'inst-uu-1',
    external: { endpoint: '', token: '' },
    dataPath: join(tmpdir(), 'uu-remote-unused'),
    config: { get: async (key: string) => configValues.get(key) },
    secrets: { get: async () => undefined },
    storage: {},
    log: () => {},
  };

  const activation = await plugin.start(host);
  try {
    const checkRes = await activation.actions['uu-remote.check']();
    assert.equal(checkRes.ok, true);
    const matchUrl = /http:\/\/127\.0\.0\.1:(\d+)\/remote/.exec(checkRes.message);
    assert.ok(matchUrl, `expected running /remote URL in: ${checkRes.message}`);
    const remotePort = Number(matchUrl[1]);
    const remoteOrigin = `http://127.0.0.1:${remotePort}`;

    // 1. Host header rebinding guard (use node:http since WHATWG fetch strips forbidden Host header)
    const spoofedStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        `${remoteOrigin}/remote`,
        { method: 'GET', headers: { host: 'evil.example:80' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.once('error', reject);
      req.end();
    });
    assert.equal(spoofedStatus, 403);

    // 2. Standalone /remote HTML + DESIGN.md CSS & JS
    const pageRes = await realFetch(`${remoteOrigin}/remote`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    const csrfMatch = /data-csrf="([^"]+)"/.exec(html);
    assert.ok(csrfMatch?.[1], 'standalone HTML embeds per-boot CSRF token');
    const csrfToken = csrfMatch[1];

    const cssRes = await realFetch(`${remoteOrigin}/remote/app.css`);
    const cssText = await cssRes.text();
    assert.match(cssText, /#fffbf6/i);
    assert.match(cssText, /#b05f45/i);
    assert.match(cssText, /\.top-sheet/);

    // 3. CSRF / Origin guard on POST /remote/api/rpc
    const noCsrfRes = await realFetch(`${remoteOrigin}/remote/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: remoteOrigin },
      body: JSON.stringify({ op: 'dashboard' }),
    });
    assert.equal(noCsrfRes.status, 403);

    const callRpc = async (op: string, payload: Record<string, unknown> = {}) => {
      const res = await realFetch(`${remoteOrigin}/remote/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: remoteOrigin,
          'x-uu-remote-csrf': csrfToken,
        },
        body: JSON.stringify({ op, payload }),
      });
      assert.equal(res.status, 200);
      const parsed = (await res.json()) as { ok: boolean; result: any };
      assert.equal(parsed.ok, true);
      return parsed.result;
    };

    // 4. Dashboard aggregates approvals, runtime interactions, @mentions, active execution, and collapsible code
    const dash = await callRpc('dashboard');
    assert.equal(dash.counts.decisions, 3);
    assert.equal(dash.counts.running, 1);
    assert.equal(dash.activeExecutions[0].catName, '缅因猫');
    assert.equal(dash.activeThread.messages[0].collapsed, true);
    assert.deepEqual(
      dash.cats.map((c: { catId: string }) => c.catId),
      ['opus', 'codex', 'gemini'],
      'disabled cats with roster.available=false must be excluded from composer cats',
    );
    assert.match(dash.cats[0].avatarDataUrl ?? '', /^data:image\/svg\+xml;base64,/);

    const avatarRes = await realFetch(`${remoteOrigin}/remote/api/avatar/opus`);
    assert.equal(avatarRes.status, 200);
    assert.match(avatarRes.headers.get('content-type') ?? '', /^image\/svg\+xml/);

    // 5. Server-truth routing preview + owner message send
    const preview = await callRpc('routing-preview', { threadId: 'thread-1', content: '@布偶猫 继续推进' });
    assert.deepEqual(preview.targetNames, ['布偶猫', '缅因猫']);

    const sent = await callRpc('send', {
      threadId: 'thread-1',
      content: '继续推进',
      clientId: '11111111-2222-4333-8444-555555555555',
    });
    assert.equal(sent.messageId, 'msg-user-99');

    // 6. Decisions: Hub approval + Runtime interaction + @mention resolution + Stop execution
    await callRpc('decide-approval', { proposalId: 'prop-1', sourceFeatureId: 'F128', action: 'approve' });
    await callRpc('respond-runtime', { interactionId: 'int-1', decisionId: 'allow' });
    await callRpc('resolve-mention', { threadId: 'thread-1', expectedMessageId: 'm-mention-1', expectedRevision: 2 });
    await callRpc('stop-execution', {
      threadId: 'thread-1',
      executionId: 'exec-1',
      invocationId: 'inv-1',
      catId: 'codex',
    });

    // 7. Portrait companion window launcher (430x932) + Windows 11 touch keyboard RPC
    await callRpc('open-window');
    assert.deepEqual(spawnedWindows, [{ url: `${remoteOrigin}/remote`, width: 430, height: 932 }]);

    const kbdShown = await callRpc('touch-keyboard', { action: 'show' });
    assert.equal(kbdShown.visible, true);
    const kbdHidden = await callRpc('touch-keyboard', { action: 'hide' });
    assert.equal(kbdHidden.visible, false);
    assert.deepEqual(kbdActions, ['show', 'hide']);

    // 8. Embedded PDL Console frame webhook (activity + panel + panel/rpc)
    const ownerCtx = {
      kind: 'owner-http-request',
      pluginInstanceId: 'inst-uu-1',
      assertCurrent: async () => {},
    };
    const kbdRpcRes = await activation.actions['uu-remote.panel'](
      { request: { method: 'POST', path: 'panel/rpc', body: { op: 'touch-keyboard', payload: { action: 'show' } } } },
      null,
      ownerCtx,
    );
    assert.equal(kbdRpcRes.status, 200);
    const actRes = await activation.actions['uu-remote.panel'](
      { request: { method: 'GET', path: 'activity' } },
      null,
      ownerCtx,
    );
    assert.equal(actRes.status, 200);

    const panelRes = await activation.actions['uu-remote.panel'](
      { request: { method: 'GET', path: 'panel' } },
      null,
      ownerCtx,
    );
    assert.equal(panelRes.status, 200);
    assert.match(String(panelRes.body), /data-mode="pdl-frame"/);
  } finally {
    await activation.stop({ reason: 'test-cleanup' });
    assert.equal(kbdClosed, true, 'touchKeyboard worker must be closed on plugin stop');
    await upstreamMock.close();
  }
});
