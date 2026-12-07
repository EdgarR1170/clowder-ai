'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/utils/api-client';

interface PushConfig {
  channel?: string;
  ntfyServerUrl?: string;
  ntfyTopic?: string;
  ntfyToken?: string;
  wxpusherAppToken?: string;
  wxpusherUid?: string;
  serverchanSendKey?: string;
  wecomWebhookKey?: string;
  wecomWebhookUrl?: string;
  publicOrigin?: string;
  suppressWhenActive?: boolean;
}

interface DeviceRow {
  deviceId: string;
  deviceLabel: string;
  pairedAt: string;
}

interface SessionInfo {
  csrfToken?: string;
  isLocalOwner?: boolean;
}

interface TunnelStatus {
  gateEnabled?: boolean;
  tailscaleInstalled?: boolean;
  cloudflaredInstalled?: boolean;
  detectedPublicUrl?: string | null;
  configuredPublicOrigin?: string | null;
}

interface RelayDeviceRow {
  kid: string;
  label: string;
  createdAt: string;
}

interface RelayStatus {
  pocketShellUrl?: string;
  alertTopicConfigured?: boolean;
  devices?: RelayDeviceRow[];
}

async function sessionToken(): Promise<string> {
  const response = await apiFetch('/api/session');
  const body = (await response.json()) as SessionInfo;
  if (!body.isLocalOwner) throw new Error('只有电脑本机 Owner 可以管理手机连接');
  if (!body.csrfToken) throw new Error('会话缺少 CSRF token');
  return body.csrfToken;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: this single local-owner settings surface keeps pairing, device revocation and push config in one auditable place.
export default function MobileSettingsPage() {
  const [csrf, setCsrf] = useState('');
  const [pairUrl, setPairUrl] = useState('');
  const [qrSvg, setQrSvg] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [tunnel, setTunnel] = useState<TunnelStatus | null>(null);
  const [pairOrigin, setPairOrigin] = useState('');
  const [relay, setRelay] = useState<RelayStatus | null>(null);
  const [relayPair, setRelayPair] = useState<{
    kid?: string;
    pocketUrl?: string;
    qrSvg?: string;
    expiresAt?: string;
  } | null>(null);
  const [config, setConfig] = useState<PushConfig | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const token = await sessionToken();
    setCsrf(token);
    const [deviceResponse, configResponse, tunnelResponse, relayResponse] = await Promise.all([
      apiFetch('/api/mobile-pairing/devices'),
      apiFetch('/api/mobile-push/config'),
      apiFetch('/api/mobile-tunnel/status'),
      apiFetch('/api/mobile-relay/config'),
    ]);
    if (deviceResponse.ok) setDevices(((await deviceResponse.json()) as { devices?: DeviceRow[] }).devices ?? []);
    if (configResponse.ok) setConfig(((await configResponse.json()) as { config?: PushConfig }).config ?? null);
    if (relayResponse.ok) setRelay(((await relayResponse.json()) as { config?: RelayStatus }).config ?? null);
    if (tunnelResponse.ok) {
      const nextTunnel = (await tunnelResponse.json()) as TunnelStatus;
      setTunnel(nextTunnel);
      const detected = nextTunnel.detectedPublicUrl || nextTunnel.configuredPublicOrigin || '';
      if (detected) setPairOrigin((current) => current || detected);
    }
  }, []);

  useEffect(() => {
    void load().catch((error: unknown) => setMessage(error instanceof Error ? error.message : '加载失败'));
  }, [load]);

  async function generateOffer() {
    setBusy(true);
    setMessage('');
    try {
      const response = await apiFetch('/api/mobile-pairing/offers', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({
          kind: 'mobile-pwa',
          ...(pairOrigin.trim() ? { publicOrigin: pairOrigin.trim() } : {}),
        }),
      });
      const body = (await response.json()) as {
        pairUrl?: string;
        expiresAt?: string;
        qrSvg?: string;
        error?: string;
      };
      if (!response.ok || !body.pairUrl) throw new Error(body.error ?? '生成配对二维码失败');
      setPairUrl(body.pairUrl);
      setQrSvg(body.qrSvg ?? '');
      setExpiresAt(body.expiresAt ?? '');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '生成失败');
    } finally {
      setBusy(false);
    }
  }

  async function revoke(deviceId: string) {
    const response = await apiFetch(`/api/mobile-pairing/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify({}),
    });
    if (!response.ok) {
      setMessage('吊销设备失败');
      return;
    }
    setDevices((rows) => rows.filter((row) => row.deviceId !== deviceId));
    setMessage('设备已吊销，已签发的会话 Cookie 立即失效。');
  }

  async function savePush() {
    if (!config) return;
    setBusy(true);
    const response = await apiFetch('/api/mobile-push/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify(config),
    });
    const body = (await response.json()) as { config?: PushConfig; error?: string };
    if (!response.ok) setMessage(body.error ?? '保存失败');
    else {
      setConfig(body.config ?? config);
      setMessage('推送配置已保存。');
    }
    setBusy(false);
  }

  async function pairRelay() {
    setBusy(true);
    setMessage('');
    try {
      const response = await apiFetch('/api/mobile-relay/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({ deviceLabel: 'Android Chrome (Pocket)' }),
      });
      const body = (await response.json()) as {
        pocketUrl?: string;
        qrSvg?: string;
        expiresAt?: string;
        kid?: string;
        error?: string;
      };
      if (!response.ok || !body.pocketUrl) throw new Error(body.error ?? '生成 Pocket 配对失败');
      setRelayPair(body);
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '生成失败');
    } finally {
      setBusy(false);
    }
  }

  async function revokeRelay(kid: string) {
    const response = await apiFetch(`/api/mobile-relay/devices/${encodeURIComponent(kid)}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify({}),
    });
    if (!response.ok) {
      setMessage('吊销 Pocket 设备失败');
      return;
    }
    setRelay((current) => ({ ...current, devices: (current?.devices ?? []).filter((row) => row.kid !== kid) }));
    setMessage('Pocket 设备已吊销，旧密钥立即失效。');
  }

  async function testPush() {
    setBusy(true);
    const response = await apiFetch('/api/mobile-push/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify({}),
    });
    const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    setMessage(body.ok ? '测试通知已发送到手机。' : (body.error ?? '测试推送失败'));
    setBusy(false);
  }

  return (
    <main style={{ minHeight: '100dvh', background: '#fffbf6', color: '#141413', padding: 24 }}>
      <div style={{ maxWidth: 780, margin: '0 auto', display: 'grid', gap: 18 }}>
        <header>
          <h1 style={{ margin: 0, fontSize: 24 }}>手机端 PWA 连接</h1>
          <p style={{ color: '#5f5d57', lineHeight: 1.6 }}>
            用手机 Chrome 扫码配对后安装到主屏。配对会话只授予聊天、审批与猫猫球权限，不提供宿主机配置或插件安装权限。
          </p>
        </header>

        <section style={{ border: '1px solid #e5dfd5', borderRadius: 14, padding: 16, background: '#fcf7f0' }}>
          <h2 style={{ marginTop: 0, fontSize: 17 }}>5G 加密信箱 · Pocket PWA（方案 A）</h2>
          <p style={{ margin: '6px 0', fontSize: 13, color: '#5f5d57', lineHeight: 1.6 }}>
            手机打开静态 Pocket 壳，通过 ntfy 双向加密信箱与电脑通信；不加载桌面 PDL，不需要手机 VPN。
          </p>
          <p style={{ margin: '6px 0', fontSize: 12, color: '#8a857c', overflowWrap: 'anywhere' }}>
            Pocket 壳：{relay?.pocketShellUrl || '未配置'}
            <br />
            唤醒通知：{relay?.alertTopicConfigured ? '已配置 ntfy Topic' : '未配置'}
          </p>
          <button type="button" onClick={() => void pairRelay()} disabled={busy || !csrf} style={buttonStyle}>
            生成 5G Pocket 配对二维码
          </button>
          {relayPair?.pocketUrl ? (
            <div style={{ marginTop: 12 }}>
              {relayPair.qrSvg ? (
                <div
                  role="img"
                  aria-label="Pocket 5G 配对二维码"
                  // biome-ignore lint/security/noDangerouslySetInnerHtml: QR SVG is generated locally by qrcode from the one-time Pocket URL.
                  dangerouslySetInnerHTML={{ __html: relayPair.qrSvg }}
                  style={{ width: 240, height: 240, background: '#fff', padding: 8, borderRadius: 10 }}
                />
              ) : null}
              <p style={{ wordBreak: 'break-all', fontSize: 12 }}>{relayPair.pocketUrl}</p>
              <p style={{ color: '#8a857c', fontSize: 12 }}>
                有效期至：{relayPair.expiresAt || '5 分钟'}。用手机 Chrome 打开后，可安装为 Pocket 主屏应用。
              </p>
            </div>
          ) : null}
          <div style={{ marginTop: 12 }}>
            <strong style={{ fontSize: 13 }}>已配对 Pocket 设备</strong>
            {(relay?.devices ?? []).length === 0 ? (
              <p style={{ color: '#8a857c', fontSize: 12 }}>尚未配对 Pocket。</p>
            ) : (
              (relay?.devices ?? []).map((device) => (
                <div
                  key={device.kid}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    gap: 10,
                    padding: '8px 0',
                    borderTop: '1px solid #e5dfd5',
                  }}
                >
                  <span style={{ fontSize: 12 }}>
                    {device.label}
                    <br />
                    <span style={{ color: '#8a857c' }}>{device.kid}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void revokeRelay(device.kid)}
                    style={{ ...buttonStyle, background: '#c64545' }}
                  >
                    吊销
                  </button>
                </div>
              ))
            )}
          </div>
        </section>

        <section style={{ border: '1px solid #e5dfd5', borderRadius: 14, padding: 16, background: '#fcf7f0' }}>
          <h2 style={{ marginTop: 0, fontSize: 17 }}>5G 公网接入 / 未配对门禁</h2>
          <p style={{ margin: '6px 0', fontSize: 13, color: '#5f5d57' }}>
            门禁状态：
            <strong style={{ color: tunnel?.gateEnabled ? '#2f7d5b' : '#8a857c' }}>
              {tunnel?.gateEnabled ? '已启用（非本机未配对请求返回 401）' : '检测中…'}
            </strong>
          </p>
          <p style={{ margin: '6px 0', fontSize: 13, color: '#5f5d57' }}>
            Tailscale：{tunnel?.tailscaleInstalled ? '已检测到' : '未检测到'}；Cloudflared：
            {tunnel?.cloudflaredInstalled ? ' 已检测到' : ' 未检测到'}
          </p>
          <label style={{ display: 'block', marginTop: 10, fontSize: 13, fontWeight: 600 }}>
            手机公网 HTTPS 地址（用于二维码与推送 Deep Link）
            <input
              value={pairOrigin}
              onChange={(event) => setPairOrigin(event.target.value)}
              placeholder="https://<pc>.<tailnet>.ts.net"
              style={inputStyle}
            />
          </label>
          <p style={{ margin: '6px 0 0', fontSize: 12, color: '#8a857c' }}>
            检测到 Funnel 地址会自动填入；只接受 HTTPS 或 Tailscale CGNAT 地址。
          </p>
          <div
            style={{ marginTop: 10, padding: 10, borderRadius: 8, background: '#fff', fontSize: 12, lineHeight: 1.7 }}
          >
            <div>Tailscale Funnel（公网 5G 可用）：</div>
            <code style={{ display: 'block', overflowWrap: 'anywhere' }}>
              tailscale funnel --bg {typeof window === 'undefined' ? '3013' : window.location.port || '3003'}
            </code>
            <div style={{ marginTop: 6 }}>Cloudflared（单端出站隧道）：</div>
            <code style={{ display: 'block', overflowWrap: 'anywhere' }}>
              cloudflared tunnel --url http://127.0.0.1:
              {typeof window === 'undefined' ? '3013' : window.location.port || '3003'}
            </code>
          </div>
        </section>

        <section style={{ border: '1px solid #e5dfd5', borderRadius: 14, padding: 16, background: '#fcf7f0' }}>
          <h2 style={{ marginTop: 0, fontSize: 17 }}>配对二维码</h2>
          <button type="button" onClick={() => void generateOffer()} disabled={busy || !csrf} style={buttonStyle}>
            生成配对二维码
          </button>
          {pairUrl ? (
            <div style={{ marginTop: 14 }}>
              {qrSvg ? (
                <div
                  role="img"
                  aria-label="手机配对二维码"
                  // biome-ignore lint/security/noDangerouslySetInnerHtml: QR SVG is generated locally by qrcode from the one-time URL.
                  dangerouslySetInnerHTML={{ __html: qrSvg }}
                  style={{ width: 240, height: 240, background: '#fff', padding: 8, borderRadius: 10 }}
                />
              ) : null}
              <p style={{ wordBreak: 'break-all', fontSize: 13 }}>{pairUrl}</p>
              <p style={{ color: '#8a857c', fontSize: 12 }}>有效期至：{expiresAt || '5 分钟'}</p>
              <p style={{ color: '#8a857c', fontSize: 12 }}>二维码内容只在本次生成中返回；请立即用手机打开此链接。</p>
            </div>
          ) : null}
        </section>

        <section style={{ border: '1px solid #e5dfd5', borderRadius: 14, padding: 16, background: '#fcf7f0' }}>
          <h2 style={{ marginTop: 0, fontSize: 17 }}>已配对设备</h2>
          {devices.length === 0 ? <p style={{ color: '#8a857c' }}>尚未配对手机。</p> : null}
          {devices.map((device) => (
            <div
              key={device.deviceId}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                gap: 12,
                padding: '10px 0',
                borderTop: '1px solid #e5dfd5',
              }}
            >
              <div>
                <strong>{device.deviceLabel}</strong>
                <div style={{ color: '#8a857c', fontSize: 12 }}>{device.pairedAt}</div>
              </div>
              <button
                type="button"
                onClick={() => void revoke(device.deviceId)}
                style={{ ...buttonStyle, background: '#c64545' }}
              >
                吊销
              </button>
            </div>
          ))}
        </section>

        <section style={{ border: '1px solid #e5dfd5', borderRadius: 14, padding: 16, background: '#fcf7f0' }}>
          <h2 style={{ marginTop: 0, fontSize: 17 }}>锁屏通知（ntfy / WxPusher / Server酱 / 企微）</h2>
          {config ? (
            <div style={{ display: 'grid', gap: 10 }}>
              <label>
                通道
                <select
                  value={config.channel ?? 'off'}
                  onChange={(event) => setConfig({ ...config, channel: event.target.value })}
                  style={inputStyle}
                >
                  <option value="off">关闭</option>
                  <option value="ntfy">ntfy</option>
                  <option value="wxpusher">WxPusher</option>
                  <option value="serverchan3">Server酱³</option>
                  <option value="wecom">企业微信</option>
                </select>
              </label>
              <label>
                ntfy 服务
                <input
                  value={config.ntfyServerUrl ?? ''}
                  onChange={(event) => setConfig({ ...config, ntfyServerUrl: event.target.value })}
                  style={inputStyle}
                />
              </label>
              <label>
                ntfy Topic
                <input
                  value={config.ntfyTopic ?? ''}
                  onChange={(event) => setConfig({ ...config, ntfyTopic: event.target.value })}
                  style={inputStyle}
                />
              </label>
              <label>
                ntfy Token（公开 Topic 可留空）
                <input
                  value={config.ntfyToken ?? ''}
                  onChange={(event) => setConfig({ ...config, ntfyToken: event.target.value })}
                  style={inputStyle}
                />
              </label>
              {config.channel === 'wxpusher' ? (
                <>
                  <label>
                    WxPusher AppToken
                    <input
                      value={config.wxpusherAppToken ?? ''}
                      onChange={(event) => setConfig({ ...config, wxpusherAppToken: event.target.value })}
                      style={inputStyle}
                    />
                  </label>
                  <label>
                    WxPusher UID
                    <input
                      value={config.wxpusherUid ?? ''}
                      onChange={(event) => setConfig({ ...config, wxpusherUid: event.target.value })}
                      style={inputStyle}
                    />
                  </label>
                </>
              ) : null}
              {config.channel === 'serverchan3' ? (
                <label>
                  Server酱³ SendKey
                  <input
                    value={config.serverchanSendKey ?? ''}
                    onChange={(event) => setConfig({ ...config, serverchanSendKey: event.target.value })}
                    style={inputStyle}
                  />
                </label>
              ) : null}
              {config.channel === 'wecom' ? (
                <label>
                  企业微信 Webhook Key
                  <input
                    value={config.wecomWebhookKey ?? ''}
                    onChange={(event) => setConfig({ ...config, wecomWebhookKey: event.target.value })}
                    style={inputStyle}
                  />
                </label>
              ) : null}
              <label>
                Clowder 公网 Origin（Tailscale HTTPS）
                <input
                  value={config.publicOrigin ?? ''}
                  onChange={(event) => setConfig({ ...config, publicOrigin: event.target.value })}
                  placeholder="https://pc.tailnet.ts.net"
                  style={inputStyle}
                />
              </label>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" onClick={() => void savePush()} disabled={busy} style={buttonStyle}>
                  保存
                </button>
                <button
                  type="button"
                  onClick={() => void testPush()}
                  disabled={busy}
                  style={{ ...buttonStyle, background: '#2f7d5b' }}
                >
                  发送测试通知
                </button>
              </div>
            </div>
          ) : null}
        </section>

        {message ? <output style={{ color: '#8f4730', display: 'block' }}>{message}</output> : null}
      </div>
    </main>
  );
}

const inputStyle = {
  display: 'block',
  width: '100%',
  boxSizing: 'border-box',
  marginTop: 6,
  minHeight: 40,
  padding: '8px 10px',
  borderRadius: 8,
  border: '1px solid #d8d1c6',
  background: '#fff',
  fontSize: 14,
} as const;

const buttonStyle = {
  minHeight: 40,
  padding: '8px 14px',
  border: 0,
  borderRadius: 8,
  background: '#b05f45',
  color: '#fff',
  fontWeight: 700,
  cursor: 'pointer',
} as const;
