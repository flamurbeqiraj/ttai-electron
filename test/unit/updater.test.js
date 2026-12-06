'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseVersion, isNewer, repoOf, releaseInfo } = require('../../src/main/updater');

const REPO = 'someone/app';
const SHA = 'a'.repeat(64);
const release = (overrides = {}) => ({
  tag_name: 'v1.2.0',
  draft: false,
  prerelease: false,
  body: 'What is new',
  assets: [{ name: 'App-Setup.exe', size: 1234, digest: `sha256:${SHA}`, browser_download_url: `https://github.com/${REPO}/releases/download/v1.2.0/App-Setup.exe` }],
  ...overrides,
});

test('versions are compared number by number', () => {
  assert.deepEqual(parseVersion('v1.10.3'), [1, 10, 3]);
  assert.equal(parseVersion('1.2'), null);
  assert.equal(parseVersion('v1.2.0-beta.1'), null);
  assert.equal(isNewer('v1.10.0', '1.9.9'), true);
  assert.equal(isNewer('1.2.0', '1.2.0'), false);
  assert.equal(isNewer('1.1.9', '1.2.0'), false);
  assert.equal(isNewer('nonsense', '1.2.0'), false);
});

test('the repository is read from the package address', () => {
  assert.equal(repoOf('git+https://github.com/someone/app.git'), REPO);
  assert.equal(repoOf('https://github.com/someone/app'), REPO);
  assert.equal(repoOf('https://example.com/x'), null);
});

test('a release names its version, notes and checkable installer', () => {
  assert.deepEqual(releaseInfo(release(), REPO, 'App-Setup.exe'), {
    version: '1.2.0',
    notes: 'What is new',
    installer: { url: `https://github.com/${REPO}/releases/download/v1.2.0/App-Setup.exe`, size: 1234, sha256: SHA },
  });
});

test('drafts, pre-releases and odd tags are not offered', () => {
  assert.equal(releaseInfo(release({ draft: true }), REPO, 'App-Setup.exe'), null);
  assert.equal(releaseInfo(release({ prerelease: true }), REPO, 'App-Setup.exe'), null);
  assert.equal(releaseInfo(release({ tag_name: 'nightly' }), REPO, 'App-Setup.exe'), null);
  assert.equal(releaseInfo(null, REPO, 'App-Setup.exe'), null);
});

test('an installer is only taken from the project itself, and only with a hash to check it against', () => {
  const elsewhere = release();
  elsewhere.assets[0].browser_download_url = 'https://github.com/other/app/releases/download/v1.2.0/App-Setup.exe';
  assert.equal(releaseInfo(elsewhere, REPO, 'App-Setup.exe').installer, null);

  const unhashed = release();
  delete unhashed.assets[0].digest;
  assert.equal(releaseInfo(unhashed, REPO, 'App-Setup.exe').installer, null);

  assert.equal(releaseInfo(release({ assets: [] }), REPO, 'App-Setup.exe').installer, null);
  assert.equal(releaseInfo(release(), REPO, 'Other.exe').installer, null);
});
