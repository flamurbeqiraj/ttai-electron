'use strict';
// One-time setup: makes sure the Electron binary exists and downloads the
// offline wake-word model (Vosk, ~40 MB). Safe to re-run.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const ROOT = path.join(__dirname, '..');

const MODEL = {
  url: 'https://ccoreilly.github.io/vosk-browser/models/vosk-model-small-en-us-0.15.tar.gz',
  file: path.join(ROOT, 'assets', 'models', 'vosk-model-small-en-us-0.15.tar.gz'),
  sha256: 'f0b24bb92a48ca575b6a96500d6b543f0f079c573dfe85bbe16001fc0404e1d8',
};

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

function ensureElectron() {
  const dir = path.join(ROOT, 'node_modules', 'electron');
  if (!fs.existsSync(dir)) return;
  if (fs.existsSync(path.join(dir, 'path.txt')) && fs.existsSync(path.join(dir, 'dist'))) return;
  console.log('[setup] downloading the Electron binary...');
  const result = spawnSync(process.execPath, [path.join(dir, 'install.js')], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error('Electron binary download failed');
}

async function ensureModel() {
  if (fs.existsSync(MODEL.file) && (await sha256(MODEL.file)) === MODEL.sha256) {
    console.log('[setup] wake-word model is present');
    return;
  }
  console.log('[setup] downloading the wake-word model (~40 MB)...');
  fs.mkdirSync(path.dirname(MODEL.file), { recursive: true });
  const tmp = `${MODEL.file}.download`;
  const response = await fetch(MODEL.url);
  if (!response.ok || !response.body) throw new Error(`model download failed: HTTP ${response.status}`);
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(tmp));
  const actual = await sha256(tmp);
  if (actual !== MODEL.sha256) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`model checksum mismatch (got ${actual})`);
  }
  fs.renameSync(tmp, MODEL.file);
  console.log('[setup] wake-word model downloaded and verified');
}

(async () => {
  try {
    ensureElectron();
    await ensureModel();
  } catch (error) {
    console.error(`[setup] ${error.message}`);
    console.error('[setup] fix the problem above, then run: npm run setup');
    process.exitCode = 1;
  }
})();
