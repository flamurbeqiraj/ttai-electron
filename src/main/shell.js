'use strict';
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');

const MAX_CAPTURE = 400_000;
const IS_WINDOWS = process.platform === 'win32';

const SHELL_DESCRIPTION = IS_WINDOWS ? 'Windows PowerShell 5.1' : 'bash';

function spawnShell(command, cwd) {
  if (IS_WINDOWS) {
    // UTF-8 output and no progress bars; -EncodedCommand avoids every quoting problem.
    const script = [
      '$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      "$ProgressPreference = 'SilentlyContinue'",
      command,
    ].join('\n');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    return spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
      { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  }
  return spawn('/bin/bash', ['-lc', command], { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
}

function killTree(child) {
  if (child.exitCode !== null || !child.pid) return;
  if (IS_WINDOWS) {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => {});
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

const CLIXML_MARKER = '#< CLIXML';

function decodeClixmlText(text) {
  return text
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Windows PowerShell serialises its error/warning streams as CLIXML when it is
 * started with -EncodedCommand. This turns that stream back into plain text as
 * it arrives, and passes through anything that is not CLIXML (native tools).
 */
function createStderrDecoder(emit) {
  let buffer = '';
  let inXml = false;

  const drain = (final) => {
    for (;;) {
      if (!inXml) {
        const at = buffer.indexOf(CLIXML_MARKER);
        if (at === -1) {
          let keep = 0;
          if (!final) {
            for (let k = Math.min(CLIXML_MARKER.length - 1, buffer.length); k > 0; k--) {
              if (CLIXML_MARKER.startsWith(buffer.slice(-k))) {
                keep = k;
                break;
              }
            }
          }
          const ready = buffer.slice(0, buffer.length - keep);
          buffer = buffer.slice(buffer.length - keep);
          if (ready) emit(ready);
          return;
        }
        if (at > 0) emit(buffer.slice(0, at));
        buffer = buffer.slice(at + CLIXML_MARKER.length);
        inXml = true;
      } else {
        const element = /<S S="[^"]*">([\s\S]*?)<\/S>/.exec(buffer);
        const end = buffer.indexOf('</Objs>');
        if (element && (end === -1 || element.index < end)) {
          emit(decodeClixmlText(element[1]));
          buffer = buffer.slice(element.index + element[0].length);
        } else if (end !== -1) {
          buffer = buffer.slice(end + '</Objs>'.length).replace(/^\r?\n/, '');
          inXml = false;
        } else {
          if (final) buffer = '';
          return;
        }
      }
    }
  };

  return {
    write(text) {
      buffer += text;
      drain(false);
    },
    end() {
      drain(true);
    },
  };
}

/**
 * Runs one shell command to completion.
 * @returns {Promise<{exitCode: number|null, output: string, timedOut: boolean, cancelled: boolean, durationMs: number}>}
 */
function runCommand({ command, timeoutSec }, { onOutput = () => {}, signal } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let output = '';
    let timedOut = false;
    let cancelled = false;
    let child;
    try {
      child = spawnShell(command, os.homedir());
    } catch (error) {
      resolve({ exitCode: null, output: `Failed to start the shell: ${error.message}`, timedOut, cancelled, durationMs: 0 });
      return;
    }

    const collect = (text) => {
      if (output.length < MAX_CAPTURE) output += text;
      onOutput(text);
    };
    const stderr = createStderrDecoder(collect);
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', (text) => (IS_WINDOWS ? stderr.write(text) : collect(text)));

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutSec * 1000);
    const onAbort = () => {
      cancelled = true;
      killTree(child);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (exitCode, extra = '') => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      stderr.end();
      resolve({ exitCode, output: output + extra, timedOut, cancelled, durationMs: Date.now() - started });
    };
    child.on('error', (error) => finish(null, `\nFailed to run the command: ${error.message}`));
    child.on('close', (code) => finish(code));
  });
}

module.exports = { runCommand, createStderrDecoder, SHELL_DESCRIPTION };
