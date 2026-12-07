import { deploymentDefaults } from '@cat-cafe/shared';
import type { Metadata, Viewport } from 'next';
import { META_THEME_COLOR } from '@/lib/color-defaults';
import { buildPwaRetirementScript } from '@/lib/pwa-retirement-script';
import { runtimeApiOriginFromPort } from '@/lib/runtime-api-origin';

// The document must carry this process's API port, never a statically baked build port.
export const dynamic = 'force-dynamic';

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  interactiveWidget: 'resizes-content',
  themeColor: META_THEME_COLOR,
};

export const metadata: Metadata = {
  title: deploymentDefaults.brand.name,
  description: deploymentDefaults.brand.tagline,
  manifest: '/manifest.json',
  icons: {
    icon: [
      { url: '/icons/favicon.svg', type: 'image/svg+xml' },
      { url: '/icons/icon-192x192.png', sizes: '192x192', type: 'image/png' },
      { url: '/icons/icon-512x512.png', sizes: '512x512', type: 'image/png' },
    ],
    apple: '/icons/apple-touch-icon.png',
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: deploymentDefaults.brand.name,
  },
};

const browserBuildRevision = process.env.NEXT_PUBLIC_CAT_CAFE_BUILD_REVISION?.trim().toLowerCase();
const embeddedBrowserBuildRevision =
  browserBuildRevision && /^[0-9a-f]{40}$/.test(browserBuildRevision) ? browserBuildRevision : undefined;
const pwaEnabled = process.env.NEXT_PUBLIC_CAT_CAFE_PWA_ENABLED === '1';
const pwaRetirementScript = buildPwaRetirementScript({ enabled: pwaEnabled });

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="zh-CN"
      suppressHydrationWarning
      data-cat-cafe-build-revision={embeddedBrowserBuildRevision}
      data-cat-cafe-pwa-retirement={pwaEnabled ? 'enabled' : 'disabled'}
      data-pwa-cleanup-state={pwaEnabled ? 'enabled' : 'pending'}
      data-cat-cafe-api-origin={runtimeApiOriginFromPort(process.env.API_SERVER_PORT)}
    >
      <body>
        <script
          id="cat-cafe-pocket-redirect"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: a mobile-only pre-bootstrap redirect prevents the desktop PDL from mounting on a phone.
          dangerouslySetInnerHTML={{
            __html:
              "(()=>{try{if(!matchMedia('(max-width: 768px)').matches)return;const p=location.pathname;if(p==='/pair'||p.startsWith('/pair/')||p.startsWith('/settings/')||p==='/pocket'||p.startsWith('/pocket/'))return;location.replace('/pocket/index.html'+(location.hash||''));}catch{}})();",
          }}
        />
        <script
          id="cat-cafe-random-uuid-fallback"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: synchronous pre-bootstrap compatibility shim; non-secure LAN previews lack crypto.randomUUID.
          dangerouslySetInnerHTML={{
            __html:
              "(()=>{try{const c=globalThis.crypto;if(c&&typeof c.randomUUID!=='function'&&typeof c.getRandomValues==='function'){Object.defineProperty(c,'randomUUID',{configurable:true,value:function(){const b=c.getRandomValues(new Uint8Array(16));b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;const h=[...b].map(x=>x.toString(16).padStart(2,'0')).join('');return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20);}});}}catch{}})();",
          }}
        />
        {pwaRetirementScript ? (
          <script
            id="cat-cafe-pwa-retirement"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: generated from a static allowlist/build flag and must stay inline because an old worker can serve every external chunk.
            dangerouslySetInnerHTML={{ __html: pwaRetirementScript }}
          />
        ) : null}
        {children}
      </body>
    </html>
  );
}
