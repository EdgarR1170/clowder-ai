'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/utils/api-client';

function safeNext(): string {
  if (typeof window === 'undefined') return '/';
  const raw = new URLSearchParams(window.location.search).get('next') ?? '/';
  return raw.startsWith('/') && !raw.startsWith('//') ? raw : '/';
}

async function redeem(code: string): Promise<void> {
  const sessionResponse = await apiFetch('/api/session');
  if (!sessionResponse.ok) throw new Error('无法建立浏览器会话');
  const session = (await sessionResponse.json()) as { csrfToken?: string };
  if (!session.csrfToken) throw new Error('会话缺少 CSRF token');
  const response = await apiFetch('/api/mobile-pairing/redeem', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': session.csrfToken,
    },
    body: JSON.stringify({
      code,
      deviceLabel: (typeof navigator !== 'undefined' ? navigator.userAgent : 'Android Chrome').slice(0, 120),
    }),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `配对失败 (${response.status})`);
  }
  window.location.replace(safeNext());
}

export default function PairPage() {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pair = useCallback(async (value: string) => {
    if (!value.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await redeem(value.trim());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '配对失败');
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    const hash = window.location.hash;
    if (hash.startsWith('#code=')) {
      const raw = decodeURIComponent(hash.slice('#code='.length));
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
      void pair(raw);
    }
  }, [pair]);

  return (
    <main
      style={{
        minHeight: '100dvh',
        padding: '32px 20px calc(32px + env(safe-area-inset-bottom, 0px))',
        background: '#fffbf6',
        color: '#141413',
        fontFamily: 'Inter, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
      }}
    >
      <div style={{ maxWidth: 460, margin: '0 auto' }}>
        <h1 style={{ fontSize: 24, margin: '0 0 10px' }}>🐾 连接 Clowder 手机端</h1>
        <p style={{ lineHeight: 1.6, color: '#5f5d57', fontSize: 15 }}>
          请在电脑端 Clowder「设置 → 手机端 PWA 连接」点击「生成配对二维码」，然后用手机相机或浏览器扫码。配对码 5
          分钟内有效，只能使用一次。
        </p>
        {error ? (
          <p role="alert" style={{ color: '#c64545', background: '#fdf0ee', borderRadius: 10, padding: 10 }}>
            {error}
          </p>
        ) : null}
        <label htmlFor="pair-code" style={{ display: 'block', marginTop: 20, fontSize: 14, fontWeight: 600 }}>
          手动粘贴配对码
        </label>
        <input
          id="pair-code"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          autoComplete="off"
          placeholder="粘贴电脑端显示的配对码"
          style={{
            boxSizing: 'border-box',
            width: '100%',
            marginTop: 8,
            padding: '12px 14px',
            minHeight: 46,
            borderRadius: 10,
            border: '1px solid #d8d1c6',
            background: '#fff',
            fontSize: 16,
          }}
        />
        <button
          type="button"
          disabled={busy || !code.trim()}
          onClick={() => void pair(code)}
          style={{
            width: '100%',
            minHeight: 48,
            marginTop: 12,
            border: 0,
            borderRadius: 10,
            background: busy ? '#d8d1c6' : '#b05f45',
            color: '#fff',
            fontSize: 16,
            fontWeight: 700,
          }}
        >
          {busy ? '正在配对…' : '完成配对'}
        </button>
        <p style={{ marginTop: 18, fontSize: 13, lineHeight: 1.6, color: '#8a857c' }}>
          配对只授予聊天、审批与猫猫球权限；手机端仍然不能修改宿主机环境变量、安装本地插件或修改 MCP 启动命令。
        </p>
      </div>
    </main>
  );
}
