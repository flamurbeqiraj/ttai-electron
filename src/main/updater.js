'use strict';
// Updates from the project's GitHub releases: asks which release is the newest,
// downloads its Windows installer, checks it against the size and SHA-256 GitHub
// publishes for it, and runs it. The installer replaces the app and starts it again.
// No Electron imports: the caller says how to quit.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const CHECK_TIMEOUT_MS = 15_000;
// No data for this long means the download is stuck.
const STALL_MS = 30_000;
const NOTES_MAX_LENGTH = 4000;

/** "v1.2.0" -> [1, 2, 0]; null for anything that is not a plain release version. */
function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(text || '').trim());
  return match ? match.slice(1).map(Number) : null;
}

function isNewer(candidate, current) {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

/** "git+https://github.com/owner/name.git" -> "owner/name" */
function repoOf(url) {
  const match = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(url || ''));
  return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * What a GitHub "latest release" answer says, or null when it is not a usable release.
 * The installer is only accepted from the release downloads of `repo` itself.
 * @returns {{ version: string, notes: string, installer: { url: string, size: number, sha256: string } | null } | null}
 */
function releaseInfo(release, repo, assetName) {
  const version = parseVersion(release?.tag_name);
  if (!version || release.draft || release.prerelease) return null;
  const asset = (Array.isArray(release.assets) ? release.assets : []).find((entry) => entry?.name === assetName);
  const url = String(asset?.browser_download_url || '');
  const digest = /^sha256:([0-9a-f]{64})$/.exec(String(asset?.digest || ''));
  const size = Number(asset?.size) || 0;
  const usable = url.startsWith(`https://github.com/${repo}/releases/download/`) && size > 0 && digest;
  return {
    version: version.join('.'),
    notes: String(release.body || '').trim().slice(0, NOTES_MAX_LENGTH),
    installer: usable ? { url, size, sha256: digest[1] } : null,
  };
}

class Updater {
  /**
   * @param {object} options
   * @param {string} options.current  the running version
   * @param {string} options.repo  "owner/name" on GitHub
   * @param {string} options.assetName  the installer's file name in a release
   * @param {string} options.dir  where a downloaded installer is kept until it has run
   * @param {string} options.blocked  why this copy cannot install an update ('' when it can)
   * @param {(state: object) => void} options.onChange  called whenever the state changes
   * @param {() => void} options.quit  ends the app, so the installer can replace it
   */
  constructor({ current, repo, assetName, dir, blocked, onChange, quit }) {
    this.options = { repo, assetName, dir, quit };
    this.onChange = onChange;
    this.release = null;
    this.busy = false;
    // status: 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'installing' | 'error'
    this.state = { status: 'idle', current, latest: '', notes: '', percent: 0, message: '', blocked, checkedAt: 0 };
  }

  set(patch) {
    this.state = { ...this.state, ...patch };
    this.onChange(this.state);
  }

  /** Asks GitHub for the newest release. */
  async check() {
    if (this.busy) return this.state;
    this.busy = true;
    this.set({ status: 'checking', message: '' });
    try {
      const response = await fetch(`https://api.github.com/repos/${this.options.repo}/releases/latest`, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'TTAI-updater' },
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      if (response.status === 404) throw new Error('no release has been published yet');
      if (!response.ok) throw new Error(response.status === 403 || response.status === 429 ? 'GitHub is not answering right now, try again in a while' : `GitHub answered HTTP ${response.status}`);
      const release = releaseInfo(await response.json(), this.options.repo, this.options.assetName);
      if (!release) throw new Error('the newest release could not be read');
      this.release = release;
      const newer = isNewer(release.version, this.state.current);
      this.set({ status: newer ? 'available' : 'current', latest: release.version, notes: newer ? release.notes : '', checkedAt: Date.now() });
    } catch (error) {
      const offline = error.name === 'TimeoutError' || /fetch failed|ENOTFOUND|ECONNRE|ETIMEDOUT/i.test(String(error.cause?.message || error.message));
      this.set({ status: 'error', message: offline ? 'GitHub could not be reached. Check your internet connection.' : `Could not check for updates: ${error.message}.` });
    } finally {
      this.busy = false;
    }
    return this.state;
  }

  /** Downloads the installer of the release found by check(), runs it and quits. */
  async install() {
    const release = this.release;
    if (this.busy || this.state.status !== 'available' || !release) return this.state;
    if (this.state.blocked) return this.state;
    if (!release.installer) {
      this.set({ status: 'error', message: `Version ${release.version} has no installer that can be checked. Download it from the project page.` });
      return this.state;
    }
    this.busy = true;
    try {
      this.set({ status: 'downloading', percent: 0, message: '' });
      const file = await this.download(release);
      this.set({ status: 'installing', percent: 100 });
      await this.run(file);
      this.options.quit();
    } catch (error) {
      // The release is still there: the button offers it again.
      this.set({ status: 'available', message: `The update did not go through: ${error.message}.` });
    } finally {
      this.busy = false;
    }
    return this.state;
  }

  async download({ version, installer }) {
    const { dir, assetName } = this.options;
    // Whatever an earlier attempt left behind is not trusted.
    await fs.promises.rm(dir, { recursive: true, force: true });
    await fs.promises.mkdir(dir, { recursive: true });
    const { name, ext } = path.parse(assetName);
    const target = path.join(dir, `${name}-${version}${ext}`);
    const stall = new AbortController();
    let timer = setTimeout(() => stall.abort(), STALL_MS);
    const out = fs.createWriteStream(target, { flags: 'wx' });
    try {
      const response = await fetch(installer.url, { headers: { 'user-agent': 'TTAI-updater' }, signal: stall.signal });
      if (!response.ok || !response.body) throw new Error(`the download answered HTTP ${response.status}`);
      const hash = crypto.createHash('sha256');
      let size = 0;
      let shown = 0;
      for await (const chunk of response.body) {
        clearTimeout(timer);
        timer = setTimeout(() => stall.abort(), STALL_MS);
        size += chunk.length;
        if (size > installer.size) throw new Error('the download is larger than the release says');
        hash.update(chunk);
        if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
        const percent = Math.floor((size / installer.size) * 100);
        if (percent !== shown) {
          shown = percent;
          this.set({ percent });
        }
      }
      await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));
      if (size !== installer.size || hash.digest('hex') !== installer.sha256) throw new Error('the downloaded installer does not match the release');
      return target;
    } catch (error) {
      out.destroy();
      await fs.promises.rm(target, { force: true }).catch(() => {});
      throw stall.signal.aborted ? new Error('the download stopped responding') : /fetch failed/i.test(error.message) ? new Error('the download could not be reached') : error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Starts the installer on its own, so it outlives this app. The switches are the ones the
   * installer (electron-builder NSIS) has for updating: no questions, and start the app again.
   */
  run(file) {
    return new Promise((resolve, reject) => {
      const child = spawn(file, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore' });
      child.once('error', (error) => reject(new Error(`the installer could not be started (${error.message})`)));
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
  }
}

module.exports = { Updater, parseVersion, isNewer, repoOf, releaseInfo };
