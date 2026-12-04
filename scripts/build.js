'use strict';
// Packages the app into dist/Joe-win32-x64/Joe.exe. Run with: npm run build
// Quit a running Joe first (tray icon > Quit), or its files cannot be replaced.
// Another output folder can be given as the first argument (npm run installer does).

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const OUT = path.resolve(ROOT, process.argv[2] || 'dist');
const MODEL = path.join(ROOT, 'assets', 'models', 'vosk-model-small-en-us-0.15.tar.gz');

(async () => {
  if (!fs.existsSync(MODEL)) throw new Error('the wake-word model is missing; run: npm run setup');
  const module = await import('@electron/packager');
  const packager = module.packager || module.default;
  const [out] = await packager({
    dir: ROOT,
    name: 'Joe',
    platform: 'win32',
    arch: 'x64',
    out: OUT,
    overwrite: true,
    prune: true,
    // Plain files, the same layout the app is developed and tested with.
    asar: false,
    icon: path.join(ROOT, 'assets', 'icon.ico'),
    ignore: [/^\/dist($|\/)/, /^\/test($|\/)/, /^\/docs($|\/)/, /^\/scripts($|\/)/, /^\/\.claude($|\/)/, /^\/\.git($|\/)/, /\.download$/],
  });
  console.log(`[build] ${path.join(out, 'Joe.exe')}`);
})().catch((error) => {
  console.error(`[build] ${error.message}`);
  process.exitCode = 1;
});
