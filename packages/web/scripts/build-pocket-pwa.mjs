#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(webRoot, 'pocket-pwa');
const target = join(webRoot, 'public', 'pocket');
const required = ['index.html', 'pocket.css', 'pocket.js', 'sw.js', 'manifest.webmanifest', 'icon.svg'];

for (const file of required) {
  const path = join(source, file);
  if (!existsSync(path)) throw new Error(`[pocket] missing ${file}`);
}
rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
cpSync(source, target, { recursive: true });
mkdirSync(join(target, 'icons'), { recursive: true });
for (const file of ['icon-192x192.png', 'icon-512x512.png']) {
  const icon = join(webRoot, 'public', 'icons', file);
  if (existsSync(icon)) cpSync(icon, join(target, 'icons', file));
}
const total = required.reduce((sum, file) => sum + statSync(join(source, file)).size, 0);
if (total > 60 * 1024) throw new Error(`[pocket] shell is ${total} bytes; budget is 60 KiB`);
const html = readFileSync(join(target, 'index.html'), 'utf8');
if (!html.includes('interactive-widget=resizes-content')) throw new Error('[pocket] missing viewport contract');
if (html.includes('/_next/') || html.includes('PdlAppHost')) throw new Error('[pocket] shell must not load the desktop PDL');
console.log(`[pocket] ${required.length} shell files (${total} bytes) -> ${target}`);
