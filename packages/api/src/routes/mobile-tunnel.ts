import { execFileSync } from 'node:child_process';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getMobilePublicOrigin } from '../config/frontend-origin.js';
import { isDirectLoopbackRequest } from '../utils/loopback-request.js';

export interface MobileTunnelStatus {
  gateEnabled: true;
  tailscaleInstalled: boolean;
  cloudflaredInstalled: boolean;
  detectedPublicUrl: string | null;
  configuredPublicOrigin: string | null;
}

function findExecutable(name: string): string | null {
  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const output = execFileSync(locator, [name], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return output.split(/\r?\n/)[0]?.trim() || null;
  } catch {
    return null;
  }
}

function tailscaleFunnelUrl(tailscalePath: string | null): string | null {
  if (!tailscalePath) return null;
  try {
    const output = execFileSync(tailscalePath, ['funnel', 'status'], {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return /https:\/\/[A-Za-z0-9.-]+\.ts\.net\b[^\s]*/.exec(output)?.[0]?.replace(/\/+$/, '') ?? null;
  } catch {
    return null;
  }
}

function localOwner(request: FastifyRequest, ownerUserId: string): boolean {
  return (
    isDirectLoopbackRequest(request) && request.sessionUserId === ownerUserId && request.sessionIsLocalOwner === true
  );
}

function denied(reply: FastifyReply): { error: string } {
  reply.status(403);
  return { error: 'Tunnel status is available only to the local owner' };
}

export async function mobileTunnelRoutes(app: FastifyInstance, options: { ownerUserId: string }): Promise<void> {
  const ownerUserId = options.ownerUserId.trim();
  if (!ownerUserId) throw new Error('[mobile-tunnel] ownerUserId must not be blank');

  app.get('/api/mobile-tunnel/status', async (request, reply) => {
    if (!localOwner(request, ownerUserId)) return reply.status(403).send(denied(reply));
    const tailscalePath = findExecutable('tailscale');
    const status: MobileTunnelStatus = {
      gateEnabled: true,
      tailscaleInstalled: Boolean(tailscalePath),
      cloudflaredInstalled: Boolean(findExecutable('cloudflared')),
      detectedPublicUrl: tailscaleFunnelUrl(tailscalePath),
      configuredPublicOrigin: getMobilePublicOrigin(),
    };
    return reply.send(status);
  });
}
