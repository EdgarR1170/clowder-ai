import { CHATGPT_DOT_PLUGIN_MANIFEST } from './chatgpt-dot-manifest.js';
import { UU_REMOTE_PLUGIN_MANIFEST } from './uu-remote-manifest.js';

/** A distribution selects packages here; generic admission never selects client names. */
export const BUNDLED_PLUGIN_DEFINITIONS = [
  {
    catalogId: 'chatgpt-dot',
    manifest: CHATGPT_DOT_PLUGIN_MANIFEST,
    prebuilt: { sha256: '4c31b455e4243bf93d7d8d6edddd28a68f62144fa6ecfae75870545847bef0c9' },
  },
  {
    catalogId: 'uu-remote',
    manifest: UU_REMOTE_PLUGIN_MANIFEST,
    files: [
      'package.json',
      'README.md',
      'README.en.md',
      'console/pdl.yaml',
      'console/components/01-uu-ime.js',
      'console/components/02-uu-remote.js',
      'console/components/uu-remote.css',
      'console/i18n/zh.yaml',
      'console/i18n/en.yaml',
      'runtime/index.js',
      'runtime/notifier.js',
      'runtime/rime-ice.dict.br',
      'runtime/smart-ime.js',
      'runtime/touch-keyboard.js',
      'runtime/upstream.js',
      'runtime/decisions.js',
      'runtime/window-launcher.js',
      'runtime/service.js',
      'runtime/server.js',
      'runtime/html.js',
      'ui/remote.css',
      'ui/remote.js',
    ],
  },
];
