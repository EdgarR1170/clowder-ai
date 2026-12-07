'use client';

import { useEffect, useState } from 'react';
import { apiFetch } from '@/utils/api-client';

interface DecisionItem {
  id?: string;
  summary?: string;
  threadId?: string;
  catName?: string;
  threadTitle?: string;
}

interface SessionInfo {
  paired?: boolean;
  isLocalOwner?: boolean;
  deviceKind?: string;
}

function decisionThreadId(item: DecisionItem): string | null {
  if (typeof item.threadId === 'string') return item.threadId;
  return null;
}

function nextTarget(): string {
  if (typeof window === 'undefined') return '/';
  const value = `${window.location.pathname}${window.location.search}`;
  return value.startsWith('/') && !value.startsWith('//') ? value : '/';
}

export function MobilePwaBridge() {
  const [mobile, setMobile] = useState(false);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [decisions, setDecisions] = useState<DecisionItem[]>([]);
  const [open, setOpen] = useState(false);
  const [engineReady, setEngineReady] = useState(false);

  useEffect(() => {
    const media = window.matchMedia('(max-width: 768px)');
    const sync = () => setMobile(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    const app = document.querySelector('#app');
    if (!app) return;
    const sync = () => {
      if (app.childElementCount > 0) setEngineReady(true);
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(app, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    void apiFetch('/api/session')
      .then((response) => (response.ok ? response.json() : null))
      .then((info: SessionInfo | null) => {
        if (cancelled || !info) return;
        setSession(info);
        if (info.paired === false && info.isLocalOwner !== true && window.location.pathname !== '/pair') {
          window.location.replace(`/pair?next=${encodeURIComponent(nextTarget())}`);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!mobile) return;
    if (new URLSearchParams(window.location.search).get('view') === 'concierge') setOpen(true);
  }, [mobile]);

  useEffect(() => {
    if (!mobile) return;
    const resume = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        window.dispatchEvent(new Event('online'));
      }
    };
    document.addEventListener('visibilitychange', resume);
    return () => {
      document.removeEventListener('visibilitychange', resume);
    };
  }, [mobile]);

  useEffect(() => {
    if (!mobile || !open) return;
    let cancelled = false;
    void apiFetch('/api/concierge/work/decisions?view=unified&includeUserMentions=true&limit=20')
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { items?: DecisionItem[] } | null) => {
        if (!cancelled && body?.items) setDecisions(body.items);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [mobile, open]);

  if (!mobile) {
    if (typeof window === 'undefined' || !session?.isLocalOwner || window.location.pathname === '/settings/mobile')
      return null;
    return (
      <a
        href="/settings/mobile"
        aria-label="打开手机端 PWA 连接设置"
        style={{
          position: 'fixed',
          left: 16,
          bottom: 16,
          zIndex: 70,
          padding: '8px 11px',
          borderRadius: 9,
          border: '1px solid #e5dfd5',
          background: 'rgba(255, 251, 246, 0.94)',
          color: '#5f5d57',
          fontSize: 12,
          textDecoration: 'none',
          boxShadow: '0 4px 14px rgba(0,0,0,.08)',
        }}
      >
        手机端 PWA
      </a>
    );
  }

  if (!session || session.paired === false) return null;

  return (
    <div className="mobile-pwa-root" data-mobile-pwa="1">
      <style>{`
        .mobile-pwa-root { position: fixed; inset: 0; pointer-events: none; z-index: 80; }
        .mobile-pwa-dock {
          pointer-events: auto; position: absolute; left: 12px; right: 12px;
          bottom: calc(10px + env(safe-area-inset-bottom, 0px));
          display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px;
          padding: 6px; border-radius: 18px;
          background: rgba(24, 23, 21, 0.92); border: 1px solid rgba(255,255,255,.12);
          box-shadow: 0 12px 36px rgba(0,0,0,.3); backdrop-filter: blur(16px);
        }
        .mobile-pwa-dock button {
          pointer-events: auto; min-height: 46px; border: 0; border-radius: 13px;
          background: transparent; color: #eae6df; font: inherit; font-size: 14px;
          font-weight: 600; position: relative;
        }
        .mobile-pwa-dock button[data-active="1"] { background: rgba(217,119,87,.25); color: #ffd8ca; }
        .mobile-pwa-loading {
          pointer-events: none; position: absolute; top: 18px; left: 50%;
          transform: translateX(-50%); padding: 7px 12px; border-radius: 999px;
          background: rgba(255,251,246,.94); border: 1px solid #e5dfd5;
          color: #5f5d57; font-size: 12px; white-space: nowrap;
        }
        .mobile-pwa-badge {
          display: inline-flex; align-items: center; justify-content: center;
          min-width: 18px; height: 18px; padding: 0 5px; margin-left: 5px;
          border-radius: 999px; background: #c64545; color: #fff; font-size: 11px;
        }
        .mobile-pwa-sheet {
          pointer-events: auto; position: absolute; left: 12px; right: 12px;
          bottom: calc(76px + env(safe-area-inset-bottom, 0px));
          max-height: 58vh; overflow: auto; border-radius: 18px;
          background: #fffbf6; color: #141413; border: 1px solid #e5dfd5;
          box-shadow: 0 18px 48px rgba(0,0,0,.24); padding: 14px;
        }
        .mobile-pwa-sheet-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
        .mobile-pwa-sheet-head button { border: 0; background: #f3e3da; color: #8f4730; border-radius: 8px; padding: 6px 10px; }
        .mobile-pwa-empty { color: #5f5d57; font-size: 14px; }
        .mobile-pwa-decisions { list-style: none; margin: 10px 0 0; padding: 0; display: grid; gap: 10px; }
        .mobile-pwa-decisions li { border: 1px solid #e5dfd5; border-radius: 12px; padding: 10px; background: #fcf7f0; }
        .mobile-pwa-decisions li > div { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; color: #5f5d57; }
        .mobile-pwa-decisions p { margin: 7px 0; font-size: 14px; line-height: 1.45; }
        .mobile-pwa-decisions a { color: #8f4730; font-size: 13px; font-weight: 600; }
      `}</style>
      {!engineReady ? <div className="mobile-pwa-loading">正在加载猫猫主界面…</div> : null}
      {open ? (
        <section className="mobile-pwa-sheet" aria-label="猫猫球待办">
          <header className="mobile-pwa-sheet-head">
            <strong>猫猫球 · 等你拍板</strong>
            <button type="button" onClick={() => setOpen(false)} aria-label="收起">
              收起
            </button>
          </header>
          {decisions.length === 0 ? (
            <p className="mobile-pwa-empty">当前没有待拍板事项。</p>
          ) : (
            <ul className="mobile-pwa-decisions">
              {decisions.map((item, index) => {
                const threadId = decisionThreadId(item);
                return (
                  <li key={item.id ?? `${threadId ?? 'decision'}-${index}`}>
                    <div>
                      <strong>{item.catName ?? '猫猫'}</strong>
                      <span>{item.threadTitle ?? threadId ?? '当前会话'}</span>
                    </div>
                    <p>{item.summary ?? '需要你的确认'}</p>
                    {threadId ? <a href={`/?thread=${encodeURIComponent(threadId)}`}>进入原线程处理</a> : null}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      ) : null}
      <nav className="mobile-pwa-dock" aria-label="移动端导航">
        <button type="button" data-active={open ? '1' : '0'} onClick={() => setOpen((value) => !value)}>
          猫猫球
          {decisions.length > 0 ? <span className="mobile-pwa-badge">{decisions.length}</span> : null}
        </button>
        <button type="button" onClick={() => window.location.assign('/')}>
          会话
        </button>
      </nav>
    </div>
  );
}
