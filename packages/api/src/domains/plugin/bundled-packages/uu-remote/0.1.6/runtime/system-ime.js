import { spawn } from 'node:child_process';

const LINE_PREFIX = '@@UU_IME@@';
const MAX_TOKENS = 16;
const ALLOWED_TOKENS = new Set([
  ...'abcdefghijklmnopqrstuvwxyz'.split(''),
  ...'0123456789'.split(''),
  'space',
  'bs',
  'backspace',
  'enter',
  'esc',
  'shift',
  'prev',
  'minus',
  'next',
  'equal',
  'quote',
]);

/** Only the explicitly declared SendInput vocabulary may cross the RPC boundary. */
export function sanitizeSystemImeTokens(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, MAX_TOKENS)) {
    const token = String(item ?? '')
      .trim()
      .toLowerCase();
    if (ALLOWED_TOKENS.has(token)) out.push(token);
  }
  return out;
}

const PS_WORKER_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class UuSystemIme {
    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT {
        public uint type;
        public InputUnion U;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    private const uint INPUT_KEYBOARD = 1;
    private const uint KEYEVENTF_KEYUP = 0x0002;

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    private static extern uint MapVirtualKeyW(uint uCode, uint uMapType);

    private static void AddVkTap(List<INPUT> list, ushort vk) {
        ushort scan = (ushort)MapVirtualKeyW(vk, 0);
        INPUT down = new INPUT { type = INPUT_KEYBOARD };
        down.U.ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = 0 };
        INPUT up = new INPUT { type = INPUT_KEYBOARD };
        up.U.ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = KEYEVENTF_KEYUP };
        list.Add(down);
        list.Add(up);
    }

    public static bool SendTokenSequence(string[] tokens) {
        var list = new List<INPUT>();
        foreach (var raw in tokens) {
            string t = (raw ?? "").Trim().ToLowerInvariant();
            if (t.Length == 1 && t[0] >= 'a' && t[0] <= 'z') {
                AddVkTap(list, (ushort)('A' + (t[0] - 'a')));
            } else if (t.Length == 1 && t[0] >= '0' && t[0] <= '9') {
                AddVkTap(list, (ushort)('0' + (t[0] - '0')));
            } else if (t == "space") {
                AddVkTap(list, 0x20);
            } else if (t == "bs" || t == "backspace") {
                AddVkTap(list, 0x08);
            } else if (t == "enter") {
                AddVkTap(list, 0x0D);
            } else if (t == "esc") {
                AddVkTap(list, 0x1B);
            } else if (t == "shift") {
                AddVkTap(list, 0x10);
            } else if (t == "prev" || t == "minus") {
                AddVkTap(list, 0xBD);
            } else if (t == "next" || t == "equal") {
                AddVkTap(list, 0xBB);
            } else if (t == "quote") {
                AddVkTap(list, 0xDE);
            }
        }
        if (list.Count == 0) return false;
        INPUT[] arr = list.ToArray();
        uint sent = SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
        return sent == arr.Length;
    }
}
'@

Write-Output '${LINE_PREFIX}{"ready":true}'
while (($line = [Console]::In.ReadLine()) -ne $null) {
    if (-not $line.Trim()) { continue }
    try {
        $obj = $line | ConvertFrom-Json
        $tokens = @($obj.tokens | ForEach-Object { [string]$_ })
        $sent = [UuSystemIme]::SendTokenSequence([string[]]$tokens)
        $json = @{ ok = $true; supported = $true; sent = [bool]$sent } | ConvertTo-Json -Compress
        Write-Output ('${LINE_PREFIX}' + $json)
    } catch {
        $json = @{ ok = $false; supported = $true; sent = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
        Write-Output ('${LINE_PREFIX}' + $json)
    }
}
`;

function encodePowerShellScript(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export class WindowsSystemImeBridge {
  #platform;
  #child = null;
  #bootPromise = null;
  #pendingResolve = null;
  #buffer = '';
  #queue = Promise.resolve();
  #closed = false;

  constructor(options = {}) {
    this.#platform = options.platform ?? process.platform;
  }

  async send(rawTokens) {
    const tokens = sanitizeSystemImeTokens(rawTokens);
    if (this.#platform !== 'win32') {
      return { ok: false, supported: false, sent: false };
    }
    if (this.#closed) throw new Error('系统输入法桥已关闭');
    const run = this.#queue.then(() => this.#sendTokens(tokens));
    this.#queue = run.catch(() => {});
    return run;
  }

  close() {
    this.#closed = true;
    this.#cleanupChild();
  }

  #cleanupChild() {
    const child = this.#child;
    this.#child = null;
    this.#bootPromise = null;
    this.#buffer = '';
    if (this.#pendingResolve) {
      const resolve = this.#pendingResolve;
      this.#pendingResolve = null;
      resolve({ ok: false, supported: true, sent: false, error: '系统输入法辅助进程已退出' });
    }
    if (child) {
      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
  }

  async #ensureWorker() {
    if (this.#closed) throw new Error('系统输入法桥已关闭');
    if (this.#child && this.#bootPromise) {
      await this.#bootPromise;
      return;
    }
    const encoded = encodePowerShellScript(PS_WORKER_SCRIPT);
    const child = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
    );
    this.#child = child;
    this.#buffer = '';
    this.#bootPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#cleanupChild();
        reject(new Error('初始化 Windows 系统输入法桥超时'));
      }, 10_000);
      this.#pendingResolve = (msg) => {
        clearTimeout(timer);
        if (msg?.ready) resolve();
        else reject(new Error(msg?.error || '初始化 Windows 系统输入法桥失败'));
      };
      child.once('error', (err) => {
        clearTimeout(timer);
        this.#cleanupChild();
        reject(err);
      });
      child.once('exit', () => {
        clearTimeout(timer);
        this.#cleanupChild();
      });
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.#buffer += chunk;
      let idx = this.#buffer.indexOf('\n');
      while (idx >= 0) {
        const rawLine = this.#buffer.slice(0, idx).trim();
        this.#buffer = this.#buffer.slice(idx + 1);
        if (rawLine.startsWith(LINE_PREFIX) && this.#pendingResolve) {
          const resolve = this.#pendingResolve;
          this.#pendingResolve = null;
          try {
            resolve(JSON.parse(rawLine.slice(LINE_PREFIX.length)));
          } catch {
            resolve({ ok: false, supported: true, sent: false, error: '解析系统输入法状态失败' });
          }
        }
        idx = this.#buffer.indexOf('\n');
      }
    });
    await this.#bootPromise;
  }

  async #sendTokens(tokens) {
    await this.#ensureWorker();
    if (tokens.length === 0) return { ok: true, supported: true, sent: false };
    if (!this.#child?.stdin?.writable) {
      this.#cleanupChild();
      await this.#ensureWorker();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.#pendingResolve) this.#pendingResolve = null;
        this.#cleanupChild();
        resolve({ ok: false, supported: true, sent: false, error: '调用 Windows 系统输入法超时' });
      }, 4_500);
      this.#pendingResolve = (payload) => {
        clearTimeout(timer);
        resolve(payload);
      };
      this.#child.stdin.write(`${JSON.stringify({ tokens })}\n`, 'utf8');
    });
  }
}
