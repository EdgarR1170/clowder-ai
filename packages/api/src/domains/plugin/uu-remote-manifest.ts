import { validateManifest } from '@clowder-ai/plugin-contract';

const rawManifest = {
  pluginId: 'official.uu-remote',
  version: '0.1.1',
  contractVersion: '0.4.0-candidate.0',
  name: 'UU 远程竖屏工作台',
  description: {
    default: '原生猫猫会话一键 90° 竖屏旋转、手指按住滑动滚轮与防遮挡置顶输入，专为网易 UU 远程串流打造。',
    translations: {
      en: 'One-tap 90° portrait screen rotation on native Clowder sessions, finger press-drag scrolling, and top-lifted composer for NetEase UU Remote.',
    },
  },
  icon: {
    type: 'svg',
    src: 'assets/icon.svg',
  },
  steps: [
    {
      text: '启用插件后，Clowder 主界面左下角自动出现「UU 竖屏旋转（↻90° / ↺90°）」胶囊，直接复用原生猫猫动态会话。',
    },
    {
      text: '在电脑或远控画面中点「↻90°（或 ↺90°）」，再在手机「网易 UU 远程」中点「旋转屏幕」，画面即可正立铺满整个手机竖屏。',
    },
    {
      text: '手指直接按住会话流或输入框上下滑动即可顺畅滚动（无需悬浮球滚轮）；点输入栏自动置顶防软键盘遮挡，也可点「⚡快捷」免打字发话。',
    },
  ],
  test: {
    action: {
      method: 'uu-remote.check',
    },
  },
  configuration: [
    {
      key: 'port',
      label: '本机回环端口',
      description: '仅监听 127.0.0.1，供本机竖屏伴侣窗访问 /remote（默认 48125，避开 Clowder 与 Redis 保留端口）。',
      kind: 'number',
      required: false,
      default: 48125,
    },
    {
      key: 'holdToApproveMs',
      label: '审批长按防误触时长（毫秒）',
      description: '串流触控下按住批准按钮达到该时长才提交，防止划屏误触（建议 600ms；填 0 改为二次确认条）。',
      kind: 'number',
      required: false,
      default: 600,
    },
    {
      key: 'quickPhrases',
      label: '免打字快捷推进胶囊（逗号分隔）',
      description: '常驻屏幕底部的单手推进指令，轻触即可预览路由并一键发送。',
      kind: 'string',
      required: false,
      default: '继续推进,按推荐方案执行,跑测试并汇报,汇总当前进度,先暂停等我回电脑',
    },
    {
      key: 'companionWindow',
      label: '独立竖屏伴侣窗',
      description: '在本机弹出无地址栏的 430×932 竖屏窗口（Edge/Chrome App 模式），供网易 UU 远程直接锁定捕获。',
      kind: 'operation',
      required: false,
      actions: [
        {
          id: 'open-window',
          label: '弹出独立竖屏伴侣窗 (430×932)',
          render: 'button',
          resultRender: 'text',
          action: {
            method: 'uu-remote.open-window',
          },
        },
        {
          id: 'status',
          label: '查看 /remote 运行状态',
          render: 'button',
          resultRender: 'text',
          action: {
            method: 'uu-remote.status',
          },
        },
      ],
    },
  ],
  contributions: [
    {
      type: 'webhook',
      id: 'uu-remote.page',
      path: 'panel',
      methods: ['GET'],
      action: {
        method: 'uu-remote.panel',
      },
    },
    {
      type: 'webhook',
      id: 'uu-remote.activity',
      path: 'activity',
      methods: ['GET'],
      action: {
        method: 'uu-remote.panel',
      },
    },
    {
      type: 'webhook',
      id: 'uu-remote.rpc',
      path: 'panel/rpc',
      methods: ['POST'],
      requestBodyLimitBytes: 1048576,
      action: {
        method: 'uu-remote.panel',
      },
    },
  ],
  features: [
    {
      id: 'uu-remote',
      name: 'UU 远程竖屏工作台',
      resources: [],
      contributions: [
        { type: 'webhook', id: 'uu-remote.page' },
        { type: 'webhook', id: 'uu-remote.activity' },
        { type: 'webhook', id: 'uu-remote.rpc' },
      ],
    },
  ],
  data: [
    {
      name: 'remote-preferences',
      dataClass: 'user-authored',
      strategy: 'retained',
    },
  ],
  runtime: {
    transport: 'builtin',
    entrypoint: 'runtime/index.js',
    dataDirectory: 'uu-remote',
  },
};

const validated = validateManifest(rawManifest);
if (!validated.valid) {
  throw new TypeError(`Bundled uu-remote plugin manifest is invalid: ${validated.errors[0]?.message ?? 'unknown'}`);
}

export const UU_REMOTE_PLUGIN_MANIFEST = validated.manifest;
export const UU_REMOTE_PLUGIN_ID = UU_REMOTE_PLUGIN_MANIFEST.pluginId;
