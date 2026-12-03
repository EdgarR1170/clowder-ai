import { validateManifest } from '@clowder-ai/plugin-contract';

const rawManifest = {
  pluginId: 'official.uu-remote',
  version: '0.1.0',
  contractVersion: '0.4.0-candidate.0',
  name: 'UU 远程竖屏工作台',
  description: {
    default: '适配网易 UU 远程串流的手机竖屏猫猫巡检、防误触审批与置顶输入工作台。',
    translations: {
      en: 'Portrait mobile inspection, touch-safe approval, and top-anchored composer workspace tailored for NetEase UU Remote streaming.',
    },
  },
  icon: {
    type: 'svg',
    src: 'assets/icon.svg',
  },
  steps: [
    {
      text: '启用插件后，本机回环自动开启 http://127.0.0.1:48125/remote（仅限本机访问，零公网暴露）。',
    },
    {
      text: '点击下方「弹出独立竖屏伴侣窗 (430×932)」或从左下角侧栏打开面板，不影响桌面多栏布局。',
    },
    {
      text: '手机打开「网易 UU 远程」连接本机，切换至竖屏伴侣窗（或开启 UU 虚拟竖屏 + 触控模式 + 主机隐私屏）即可单手推进任务与审批。',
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
