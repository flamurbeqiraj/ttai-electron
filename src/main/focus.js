'use strict';
// Windows does not let a background app take the keyboard: its window is
// raised but keystrokes keep going to whatever the user was in. For a command
// prompt that needs Enter this is not good enough, so a small helper process
// moves the foreground to Joe's window the way the OS allows it (by joining
// the input queue of the current foreground window).

const { spawn } = require('node:child_process');

const IDLE_MS = 10 * 60_000;
const REPLY_TIMEOUT_MS = 4000;

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class JoeFocus {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, IntPtr processId);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr window);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);

  public static bool Focus(long handle) {
    IntPtr window = new IntPtr(handle);
    if (GetForegroundWindow() == window) return true;
    if (IsIconic(window)) ShowWindow(window, 9);
    IntPtr foreground = GetForegroundWindow();
    uint self = GetCurrentThreadId();
    uint other = foreground == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foreground, IntPtr.Zero);
    bool attached = other != 0 && other != self && AttachThreadInput(self, other, true);
    BringWindowToTop(window);
    SetForegroundWindow(window);
    if (attached) AttachThreadInput(self, other, false);
    if (GetForegroundWindow() == window) return true;
    // Last resort: the foreground lock is lifted while Alt is held.
    keybd_event(0x12, 0, 0, UIntPtr.Zero);
    SetForegroundWindow(window);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
    return GetForegroundWindow() == window;
  }
}
'@
[Console]::Out.WriteLine('ready')
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $ok = $false
  try { $ok = [JoeFocus]::Focus([long]$line) } catch { }
  [Console]::Out.WriteLine($(if ($ok) { 'ok' } else { 'no' }))
}
`;

/** Keeps the helper running between prompts so focusing is immediate. */
class Focuser {
  constructor() {
    this.child = null;
    this.ready = null;
    this.waiting = [];
    this.idleTimer = null;
  }

  /** Starts the helper ahead of time (it needs about a second to load). */
  warm() {
    if (process.platform !== 'win32') return Promise.resolve(false);
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.dispose(), IDLE_MS);
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve) => {
      let child;
      try {
        child = spawn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
          { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
        );
      } catch {
        this.ready = null;
        resolve(false);
        return;
      }
      this.child = child;
      let buffer = '';
      let started = false;
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
          const line = buffer.slice(0, end).trim();
          buffer = buffer.slice(end + 1);
          if (!started) {
            started = line === 'ready';
            if (started) resolve(true);
          } else {
            this.waiting.shift()?.(line === 'ok');
          }
        }
      });
      const gone = () => {
        if (this.child !== child) return;
        this.child = null;
        this.ready = null;
        resolve(false);
        for (const reply of this.waiting.splice(0)) reply(false);
      };
      child.on('error', gone);
      child.on('exit', gone);
      child.stdin.on('error', () => {});
    });
    return this.ready;
  }

  /**
   * Makes the window the foreground window.
   * @param {Buffer} handle  BrowserWindow.getNativeWindowHandle()
   * @returns {Promise<boolean>}
   */
  async focus(handle) {
    if (!(await this.warm()) || !this.child) return false;
    const id = handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0));
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const index = this.waiting.indexOf(reply);
        if (index >= 0) this.waiting.splice(index, 1);
        resolve(false);
      }, REPLY_TIMEOUT_MS);
      const reply = (ok) => {
        clearTimeout(timer);
        resolve(ok);
      };
      this.waiting.push(reply);
      this.child.stdin.write(`${id}\n`);
    });
  }

  dispose() {
    clearTimeout(this.idleTimer);
    const child = this.child;
    this.child = null;
    this.ready = null;
    try {
      child?.stdin.end();
      child?.kill();
    } catch {
      /* already gone */
    }
  }
}

module.exports = { Focuser };
