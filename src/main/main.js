'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { app, BrowserWindow, ipcMain, protocol, session, Menu, Tray, nativeImage, screen, dialog } = require('electron');
const OpenAI = require('openai');

const { Config, DEFAULTS } = require('./config');
const { ROLES, PROVIDERS, buildOptions, installedId, builtinVoice, geminiPaidOnly } = require('./providers');
const { GeminiSttSession, listGeminiModels, keyRejected } = require('./gemini');
const { verifyUser } = require('./verify');
const { LocalSttSession } = require('./local-speech');
const { BuiltinVoice } = require('./builtin-voice');
const { Updater, repoOf } = require('./updater');
const { Store } = require('./db');
const { Memory } = require('./memory');
const { Brain, SAVE_FOLDERS } = require('./brain');
const { submittedInput } = require('./user-input');
const { Media } = require('./media');
const { readVocabulary } = require('./vocab');
const { SttSession } = require('./stt');
const { Speaker } = require('./tts');
const { SHELL_DESCRIPTION } = require('./shell');
const { VisualRegistry, VISUAL_CSP, htmlDocument, imageDocument, messageDocument, exportName, standaloneHtml } = require('./visual');
const { Phrases, readPresets } = require('./phrases');
const { Meter, readPricing, realtimeUsage, interactionUsage } = require('./cost');
const { Focuser } = require('./focus');
const { matchDismiss, matchApproval, phraseKey, checkName } = require('./text');

const ROOT = path.join(__dirname, '..', '..');
const RENDERER_DIR = path.join(ROOT, 'src', 'renderer');
const ASSETS_DIR = path.join(ROOT, 'assets');
const VOSK_SCRIPT = path.join(ROOT, 'node_modules', 'vosk-browser', 'dist', 'vosk.js');
const WAKE_MODEL = 'models/vosk-model-small-en-us-0.15.tar.gz';
const APP_ORIGIN = 'app://joe';
const PACKAGE = require(path.join(ROOT, 'package.json'));

// A new version is looked for shortly after the start and then twice a day.
const UPDATE_FIRST_CHECK_MS = 20_000;
const UPDATE_CHECK_EVERY_MS = 12 * 60 * 60_000;

// A command can only be allowed this long after it appeared, so a key that was
// already on its way down when the window took focus cannot approve anything.
const APPROVAL_ARM_MS = 700;

const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  'frame-src app:',
  "object-src 'none'",
  "base-uri 'none'",
].join('; ');

// The wake-word engine (Vosk, WebAssembly) needs eval inside its worker. It
// runs in its own hidden frame so the main page can keep the strict policy.
const WAKE_FRAME = 'wake.html';
const WAKE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' blob:",
  "worker-src 'self' blob:",
  "connect-src 'self' blob: data:",
  "object-src 'none'",
  "base-uri 'none'",
].join('; ');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.gz': 'application/gzip',
};

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true } },
]);

// Passed by the login item so Joe starts straight into the tray.
const START_HIDDEN = process.argv.includes('--hidden');

let win = null;
let tray = null;
let quitting = false;
let config = null;
let store = null;
let brain = null;
let speaker = null;
const clients = new Map();
const modelLists = new Map();
let revealing = false;
let stt = null;
let turn = null;
let turnSeq = 0;
let inputSeq = 0;
let approval = null;
let approvalSeq = 0;
let phrases = null;
let pricing = null;
// The cost of the latest request (listening, thinking, speaking).
let meter = null;
let meterSeq = 0;
// Audio sent for wake-ups that turned out to be nothing; counted into the next request.
let strayCalls = [];
const focuser = new Focuser();
// The history panel is readable only after Windows has confirmed who is asking, and only while it is open.
let historyUnlocked = false;
const HISTORY_PAGE = 40;
const visuals = new VisualRegistry();
// Settings (name, key, models, memories) open only after the same Windows check, and only while the panel is open.
let settingsUnlocked = false;
// The first start: until the assistant has a name and something to listen with, setting it up needs no check.
let setupSession = false;
let media = null;
// The page or picture on the display right now, so it can be saved as a file: { type, title, ts, html | data }.
let currentVisual = null;
let vocabulary = null;
// The voice that runs inside the app, used when the models run on a local server.
let voiceEngine = null;
let updater = null;
const MEMORY_MAX_LENGTH = 2000;

function send(type, payload = {}) {
  if (win && !win.isDestroyed()) win.webContents.send('joe:event', { type, ...payload });
}

/**
 * Where a task ('main', 'router', 'stt', 'tts', 'embedding', 'image') runs right
 * now, with a client for it. The OpenAI key is never sent to a local server.
 */
function endpoint(role) {
  const target = config.resolve(role);
  if (!target.apiKey) {
    const label = ROLES.find((entry) => entry.id === role)?.label.toLowerCase();
    const active = PROVIDERS[config.provider()];
    if (target.provider === active.id) throw new Error(`No ${active.label} API key is set. Open settings and add your key.`);
    throw new Error(
      active.id === 'gemini'
        ? `Gemini's free tier does not include ${label}. Switch to the paid tier in settings, or add an OpenAI key (choose OpenAI there to enter it).`
        : `${active.label} cannot do ${label}, so it uses OpenAI. Open settings and add your key.`,
    );
  }
  const id = `${target.baseURL}|${target.apiKey}`;
  if (!clients.has(id)) clients.set(id, new OpenAI({ apiKey: target.apiKey, baseURL: target.baseURL, maxRetries: 1, timeout: 180_000 }));
  return { ...target, client: clients.get(id) };
}

function friendlyError(error) {
  const status = error?.status;
  const provider = PROVIDERS[config.provider()];
  const cloud = provider.local ? 'OpenAI' : provider.label;
  const name = provider.local ? `${provider.label} or OpenAI` : cloud;
  if (status === 401 || (provider.id === 'gemini' && keyRejected(error))) return `${cloud} rejected the API key. Open settings and enter a valid key.`;
  if (status === 429) {
    // "limit: 0 requests per day on Free Tier": the model is not part of the free tier at all.
    if (provider.id === 'gemini' && /limit: 0\b/i.test(String(error?.message))) return "That model is not part of Gemini's free tier. Pick another one in settings, or use the paid tier.";
    return provider.id === 'gemini' && config.geminiTier() === 'free'
      ? "Gemini's free tier limit is reached. Wait a minute, pick a lighter model, or switch to the paid tier in settings."
      : `${cloud} reports a rate limit or exhausted quota. Check your plan and billing.`;
  }
  if (status === 503) return `${cloud} is overloaded right now. Try again in a moment, or pick another model in settings.`;
  if (status === 404 || status === 400 || status === 403) return `${name} rejected the request: ${error.message}`;
  if (error?.name === 'APIConnectionError' || /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT/i.test(String(error?.message))) {
    return provider.local ? `${name} could not be reached. Is ${provider.label} running?` : `${cloud} could not be reached. Check your internet connection.`;
  }
  return error?.message || 'Something went wrong.';
}

// ---------------------------------------------------------------------------
// Settings: which models exist, and what each dropdown offers

const MODEL_LIST_TTL_MS = 60_000;
const LOCAL_LIST_TIMEOUT_MS = 2500;

/** The models a provider lists right now: { online, error, models: [{ id, created }] }. */
async function listModels(provider, refresh) {
  const cached = modelLists.get(provider);
  if (cached && !refresh && Date.now() - cached.at < MODEL_LIST_TTL_MS) return cached;
  const result = { at: Date.now(), online: false, error: '', models: [] };
  try {
    if (provider === 'openai') {
      const apiKey = config.getKey();
      if (!apiKey) throw new Error('add your API key to list its models');
      const probe = new OpenAI({ apiKey, baseURL: config.values.apiBaseUrl, maxRetries: 0, timeout: 15_000 });
      for await (const model of probe.models.list()) result.models.push({ id: model.id, created: Number(model.created) || 0 });
    } else if (provider === 'gemini') {
      const apiKey = config.getKey('gemini');
      if (!apiKey) throw new Error('add your API key to list its models');
      result.models = await listGeminiModels(String(config.values.gemini.baseUrl).replace(/\/+$/, ''), apiKey);
    } else {
      const base = String(config.values.local[provider].baseUrl).replace(/\/+$/, '');
      const response = await fetch(`${base}/models`, { signal: AbortSignal.timeout(LOCAL_LIST_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      for (const model of body.data || []) result.models.push({ id: String(model.id), created: Number(model.created) || 0 });
    }
    result.online = true;
  } catch (error) {
    result.error = PROVIDERS[provider].local ? 'not running' : provider === 'gemini' && keyRejected(error) ? 'Gemini rejected the API key' : friendlyError(error);
  }
  // A failure is not remembered, so starting the server and reopening settings is enough.
  if (result.online) modelLists.set(provider, result);
  else modelLists.delete(provider);
  return result;
}

async function settingsPayload(refresh = false) {
  const active = config.provider();
  const targets = ROLES.map((role) => ({ role, target: config.resolve(role.id) }));
  const lists = {};
  await Promise.all(
    [...new Set([active, ...targets.map((entry) => entry.target.provider)])].map(async (id) => {
      lists[id] = await listModels(id, refresh);
    }),
  );
  const tier = config.geminiTier();
  return {
    provider: active,
    ...keyState(),
    // Tasks the chosen provider cannot do are borrowed from OpenAI, which needs its own key.
    openaiKey: Boolean(config.getKey('openai')),
    // Gemini only: whether the key's project is on the free or the paid tier.
    tier: active === 'gemini' ? tier : '',
    canListen: canListen(),
    providers: Object.values(PROVIDERS).map((provider) => ({
      id: provider.id,
      label: provider.label,
      local: provider.local,
      address: provider.local ? config.values.local[provider.id].baseUrl : '',
      online: lists[provider.id]?.online ?? null,
      error: lists[provider.id]?.error || '',
      count: lists[provider.id]?.models.length ?? 0,
    })),
    roles: targets.map(({ role, target }) => {
      const ids = lists[target.provider].models.map((model) => model.id);
      // A local server: its models are downloaded by hand, and it lists them under its own names.
      const server = PROVIDERS[target.provider].local;
      const fallback = server ? DEFAULTS.local[target.provider].models[role.id] : target.provider === 'gemini' ? DEFAULTS.gemini.models[role.id] : DEFAULTS.models[role.id];
      // The app's own voice, which needs no server.
      const builtin = Boolean(target.local && role.id === 'tts' && builtinVoice(target.model));
      return {
        role: role.id,
        label: role.label,
        hint: role.hint,
        provider: target.provider,
        providerLabel: builtin ? 'Built in' : PROVIDERS[target.provider].label,
        // The chosen provider cannot do this task, so it stays on OpenAI.
        borrowed: target.provider !== active,
        cloud: !server,
        // Chosen on Gemini's free tier, which cannot call it.
        paidOnly: target.provider === 'gemini' && !builtin && tier === 'free' && geminiPaidOnly(target.model),
        value: target.model,
        // Set when the server is reachable and does not have the chosen model.
        missing: builtin
          ? !voiceEngine.ready()
          : lists[target.provider].online && !(server ? installedId(target.provider, target.model, ids) : ids.includes(target.model)),
        allTitle: server ? 'Downloaded' : 'All models',
        ...buildOptions(target.provider, role.id, lists[target.provider].models, fallback, voiceEngine.ready(), tier),
      };
    }),
  };
}

/** The API key the settings show: OpenAI's, or Gemini's while Gemini is chosen. */
function keyState() {
  const provider = config.keyProvider();
  return {
    keyProvider: provider,
    keyLabel: PROVIDERS[provider].label,
    hasKey: Boolean(config.getKey(provider)),
    keyHint: config.keyHint(provider),
    keyMask: config.keyMask(provider),
  };
}

/** Fetches the built-in voice when it is the chosen one and not on this PC yet; the window hears how it goes. */
function prepareVoice() {
  const target = config.resolve('tts');
  if (target.local && builtinVoice(target.model)) voiceEngine.prepare().catch((error) => console.warn(`[voice] ${error.message}`));
}

/** Listening needs somewhere to send the audio: a local server or an API key. */
function canListen() {
  return Boolean(config.resolve('stt').apiKey);
}

// ---------------------------------------------------------------------------
// app:// protocol - app files from app://joe, visual frame documents from app://visual

function fileResponse(file) {
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = { 'content-type': type, 'cache-control': 'no-cache' };
  if (type.startsWith('text/html')) headers['content-security-policy'] = path.basename(file) === WAKE_FRAME ? WAKE_CSP : APP_CSP;
  return new Response(Readable.toWeb(fs.createReadStream(file)), { headers });
}

function resolveAppFile(pathname) {
  let relative;
  try {
    relative = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (relative === '/' || relative === '') relative = '/index.html';
  if (relative === '/vendor/vosk.js') return VOSK_SCRIPT;
  const [base, rest] = relative.startsWith('/assets/') ? [ASSETS_DIR, relative.slice('/assets/'.length)] : [RENDERER_DIR, relative.slice(1)];
  const resolved = path.resolve(base, rest);
  return resolved.startsWith(base + path.sep) ? resolved : null;
}

function handleAppRequest(request) {
  const url = new URL(request.url);
  if (url.host === 'visual') {
    const document = visuals.get(url.pathname.slice(1));
    if (document === null) return new Response('Not found', { status: 404 });
    return new Response(document, {
      headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': VISUAL_CSP, 'cache-control': 'no-store' },
    });
  }
  if (url.host !== 'joe') return new Response('Not found', { status: 404 });
  const file = resolveAppFile(url.pathname);
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) return new Response('Not found', { status: 404 });
  return fileResponse(file);
}

// ---------------------------------------------------------------------------
// Window

function surfaceWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.showInactive();
  win.moveTop();
}

function focusWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.setAlwaysOnTop(true, 'screen-saver');
  win.moveTop();
  app.focus({ steal: true });
  win.focus();
  win.webContents.focus();
  if (process.platform !== 'win32') return;
  // From the background Windows only raises the window; the helper also gives it the keyboard.
  const target = win;
  focuser.focus(target.getNativeWindowHandle()).then((moved) => {
    if (target.isDestroyed() || !approval) return;
    if (moved) {
      target.focus();
      target.webContents.focus();
    }
    if (!target.isFocused()) console.warn(`[focus] the window did not get the keyboard (helper ${moved ? 'moved it to the front' : 'failed'})`);
  });
}

function openWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// ---------------------------------------------------------------------------
// Tray and start with Windows

// Unpackaged, the executable is Electron itself and needs the app path.
function loginItem() {
  return app.isPackaged ? { args: ['--hidden'] } : { path: process.execPath, args: [app.getAppPath(), '--hidden'] };
}

function setAutostart(enabled) {
  app.setLoginItemSettings({ openAtLogin: enabled, ...loginItem() });
}

/** The packaged app registers itself once; after that the tray checkbox decides. */
function initAutostart() {
  if (!app.isPackaged) return;
  const marker = path.join(app.getPath('userData'), 'autostart-initialized');
  if (fs.existsSync(marker)) return;
  try {
    setAutostart(true);
    fs.writeFileSync(marker, '');
  } catch (error) {
    console.warn(`[autostart] ${error.message}`);
  }
}

/** The tray shows the assistant's name, so it is filled in again when the name changes. */
function refreshTray() {
  const name = config.values.assistantName;
  tray.setToolTip(`${name} - listening for "${config.values.wakePhrase}"`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `Open ${name}`, click: openWindow },
      {
        label: updater.state.status === 'available' ? `Update to ${updater.state.latest}…` : 'Check for updates…',
        click: () => {
          openWindow();
          send('update:open');
        },
      },
      {
        label: 'Start with Windows',
        type: 'checkbox',
        checked: app.getLoginItemSettings(loginItem()).openAtLogin,
        click: (item) => setAutostart(item.checked),
      },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]),
  );
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(ASSETS_DIR, 'tray.png')));
  refreshTray();
  tray.on('click', openWindow);
}

function createWindow() {
  win = new BrowserWindow({
    icon: path.join(ASSETS_DIR, 'icon.png'),
    width: 1280,
    height: 800,
    minWidth: 760,
    minHeight: 520,
    show: false,
    backgroundColor: '#04050a',
    title: config.values.assistantName,
    titleBarStyle: 'hidden',
    ...(process.platform === 'darwin' ? {} : { titleBarOverlay: { color: '#00000000', symbolColor: '#6f7896', height: 36 } }),
    webPreferences: {
      preload: path.join(ROOT, 'src', 'preload', 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // The wake word must keep working while the window is in the background.
      backgroundThrottling: false,
    },
  });
  Menu.setApplicationMenu(null);

  const contents = win.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('will-frame-navigate', (event) => {
    const allowed = event.url.startsWith('app://visual/') || event.url === `${APP_ORIGIN}/${WAKE_FRAME}`;
    if (!event.isMainFrame && !allowed) event.preventDefault();
  });

  // Allow/deny is decided here, from real keyboard input, never by page script.
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const plain = !input.control && !input.alt && !input.meta && !input.shift;
    if (approval) {
      if (input.key === 'Enter' || input.key === 'Escape') {
        event.preventDefault();
        const armed = Date.now() >= approval.armedAt;
        // Shift+Enter allows this command and the rest of the request.
        const all = input.key === 'Enter' && input.shift && !input.control && !input.alt && !input.meta;
        if ((plain || all) && armed && !input.isAutoRepeat && win.isFocused()) approval.finish(input.key === 'Enter', all ? 'Shift+Enter' : `${input.key} key`, all);
      }
      return;
    }
    if (input.key === 'Escape' && plain) send('key:escape');
    else if (input.key === 'F12') contents.toggleDevTools();
  });

  // Without a name or a key there is nothing to listen for, so the window must be seen.
  win.once('ready-to-show', () => {
    if (!START_HIDDEN || !canListen() || !config.named()) win.show();
  });
  // Closing only hides the window: Joe keeps listening from the tray.
  win.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    approval?.finish(false, 'window closed');
    if (turn?.input) {
      cancelTurn('input window closed');
      speaker.stop();
    }
    win.hide();
  });
  contents.on('did-finish-load', () => {
    if (turn?.input) {
      cancelTurn('input window reloaded');
      speaker.stop();
    }
  });
  win.on('closed', () => {
    win = null;
  });
  // The command prompt says so when keys would not reach it.
  win.on('show', () => send('window:show'));
  win.on('hide', () => {
    historyUnlocked = false;
    lockSettings();
    send('window:hide');
  });
  win.on('focus', () => send('window:focus', { focused: true }));
  win.on('blur', () => send('window:focus', { focused: false }));
  win.loadURL(`${APP_ORIGIN}/index.html`);
}

// ---------------------------------------------------------------------------
// Command approval

/**
 * Asks the user whether a command may run. `owner` is the request it belongs to:
 * once the user has allowed all of its commands ("confirm all", Shift+Enter),
 * the rest run without a prompt. The next request asks again.
 */
function requestApproval({ command, reason }, signal, owner) {
  return new Promise((resolve) => {
    if (owner.autoApprove && !signal.aborted) {
      console.log(`[approval] allowed (all commands of this request): ${command.slice(0, 120)}`);
      resolve(true);
      return;
    }
    approval?.finish(false, 'replaced by another command');
    const id = ++approvalSeq;
    const onAbort = () => {
      if (approval?.id === id) approval.finish(false, 'request cancelled');
    };
    approval = {
      id,
      armedAt: Date.now() + APPROVAL_ARM_MS,
      /** `all`: also allow every further command of this request. */
      finish(allowed, how, all = false) {
        approval = null;
        const everything = allowed && all;
        if (everything) owner.autoApprove = true;
        console.log(`[approval] ${allowed ? 'allowed' : 'denied'}${everything ? ', and all further commands of this request' : ''} (${how}): ${command.slice(0, 120)}`);
        signal.removeEventListener('abort', onAbort);
        if (win && !win.isDestroyed()) win.setAlwaysOnTop(false);
        send('approval:hide', { id, allowed, all: everything });
        resolve(allowed);
      },
    };
    signal.addEventListener('abort', onAbort, { once: true });
    send('approval:show', { id, command, reason, cwd: os.homedir(), shell: SHELL_DESCRIPTION, armMs: APPROVAL_ARM_MS });
    focusWindow();
  });
}

/**
 * A spoken answer to the command prompt. Known phrases decide at once; a short
 * unknown one said with the assistant's name is put to the routing model, and
 * remembered when it turns out to mean allow or deny.
 */
async function hearApproval(text, pending, ui, signal) {
  const sets = { confirm: phrases.set('confirm'), cancel: phrases.set('cancel'), confirm_all: phrases.set('confirm_all') };
  const heard = matchApproval(text, config.values.wakePhrase, sets);
  let intent = heard.intent;
  let learned = false;
  if (!intent && heard.candidate) {
    send('approval:voice', { id: pending.id, text, intent: 'checking' });
    intent = await brain.approvalIntent(heard.candidate, ui, signal);
    if (intent && approval === pending) learned = await phrases.learn(intent, heard.candidate);
  }
  if (approval !== pending) return;
  send('approval:voice', { id: pending.id, text, intent: intent || 'none', named: heard.named, learned: learned ? heard.candidate : '' });
  if (!intent) return;
  // Like a key press, a spoken answer only counts once the prompt has been up for a moment.
  const wait = pending.armedAt - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  if (approval === pending) pending.finish(intent !== 'cancel', `voice: "${text}"`, intent === 'confirm_all');
}

// ---------------------------------------------------------------------------
// Cost of a request

function newMeter() {
  const created = new Meter(pricing);
  created.id = ++meterSeq;
  for (const call of strayCalls.splice(0)) created.add(call);
  return created;
}

function charge(target, call) {
  if (!target) return;
  target.add(call);
  if (target === meter) send('cost', { id: target.id, ...target.summary() });
}

// ---------------------------------------------------------------------------
// Turns

function presentVisual(visual) {
  switch (visual.type) {
    case 'html':
      currentVisual = { type: 'html', title: visual.title || 'Visual', ts: Date.now(), html: visual.html };
      return { kind: 'frame', saveable: true, title: visual.title, url: visuals.add(htmlDocument(visual.html, visual.title)) };
    case 'image':
      currentVisual = { type: 'image', title: visual.title || 'Picture', ts: Date.now(), data: visual.data };
      return { kind: 'frame', saveable: true, title: visual.title, url: visuals.add(imageDocument(visual.dataUrl, visual.title)) };
    case 'message':
      currentVisual = null;
      return { kind: 'frame', title: visual.title, url: visuals.add(messageDocument(visual.title, visual.message)) };
    case 'keep':
      return { kind: 'keep' };
    default:
      currentVisual = null;
      return { kind: 'none' };
  }
}

// ---------------------------------------------------------------------------
// Saving a visual as a file: a page as .html, a picture as .png

const FOLDER_LABELS = { desktop: 'Desktop', downloads: 'Downloads', documents: 'Documents', pictures: 'Pictures' };

/** @param {{ type: 'html' | 'image', title: string, ts: number, html?: string, data?: Buffer }} item */
function exportFile(item) {
  return item.type === 'image'
    ? { name: exportName(item.title, item.ts, 'png'), filters: [{ name: 'Picture', extensions: ['png'] }], data: item.data }
    : { name: exportName(item.title, item.ts, 'html'), filters: [{ name: 'Web page', extensions: ['html'] }], data: standaloneHtml(item.html, item.title) };
}

/** A path in `dir` that is not taken yet: "name.png", "name (2).png", ... */
function freePath(dir, name) {
  const { name: base, ext } = path.parse(name);
  let target = path.join(dir, name);
  for (let count = 2; fs.existsSync(target); count++) target = path.join(dir, `${base} (${count})${ext}`);
  return target;
}

/** Asks where to save, then writes the file. */
async function saveWithDialog(item) {
  const file = exportFile(item);
  const choice = await dialog.showSaveDialog(win, { title: 'Save', defaultPath: path.join(app.getPath('downloads'), file.name), filters: file.filters });
  if (choice.canceled || !choice.filePath) return { ok: false, canceled: true };
  try {
    await fs.promises.writeFile(choice.filePath, file.data);
    return { ok: true, file: path.basename(choice.filePath) };
  } catch (error) {
    return { ok: false, message: `Could not save: ${error.message}` };
  }
}

/** "Save it to the desktop": writes what the display shows into one of the user's folders, never over an existing file. */
async function saveCurrentVisual(folder) {
  if (!currentVisual) return { ok: false, message: 'There is nothing on screen to save.' };
  if (!SAVE_FOLDERS.includes(folder)) return { ok: false, message: 'That folder cannot be saved to.' };
  try {
    const file = exportFile(currentVisual);
    const dir = app.getPath(folder);
    await fs.promises.mkdir(dir, { recursive: true });
    const target = freePath(dir, file.name);
    await fs.promises.writeFile(target, file.data, { flag: 'wx' });
    console.log(`[save] ${target}`);
    return { ok: true, file: path.basename(target), folder: FOLDER_LABELS[folder] };
  } catch (error) {
    return { ok: false, message: `Could not save: ${error.message}` };
  }
}

/** Ends the listening session, if any, without a request coming out of it. */
function closeStt() {
  const current = stt;
  stt = null;
  current?.close();
  current?.settle?.(false);
}

function cancelTurn(why = '') {
  if (!turn) return;
  if (why) console.log(`[turn] cancelled: ${why}`);
  const { id, abort } = turn;
  turn = null;
  abort.abort();
  send('turn:end', { turnId: id, cancelled: true });
}

async function startTurn(text, cost) {
  cancelTurn();
  const id = ++turnSeq;
  const abort = new AbortController();
  // `autoApprove`: the user allowed all commands of this request; it ends with the request.
  const request = { id, abort, meter: cost, autoApprove: false };
  turn = request;
  // The helper that hands the keyboard to a command prompt takes a second to start.
  focuser.warm();
  const active = () => turn?.id === id;
  const emit = (type, payload = {}) => {
    if (active()) send(type, { turnId: id, ...payload });
  };
  const ui = {
    status: (stage) => emit('turn:status', { stage }),
    speech: (speech) => {
      if (active()) speaker.say(speech);
    },
    visual: (visual) => emit('turn:visual', presentVisual(visual)),
    save: async (folder) => emit('turn:saved', await saveCurrentVisual(folder)),
    approve: (command) => requestApproval(command, abort.signal, request),
    requestInput: (options) => {
      abort.signal.throwIfAborted();
      closeStt();
      const inputId = ++inputSeq;
      return new Promise((resolve) => {
        const onAbort = () => finish(null);
        const finish = (output) => {
          request.input = null;
          abort.signal.removeEventListener('abort', onAbort);
          emit('turn:input-hide', { inputId });
          resolve(output);
        };
        request.input = { inputId, options, finish };
        abort.signal.addEventListener('abort', onAbort, { once: true });
        openWindow();
        emit('turn:input-show', { inputId, ...options });
        ui.speech(options.prompt);
      });
    },
    execStart: (payload) => {
      // The command's output takes the display over from whatever was shown.
      currentVisual = null;
      emit('turn:exec-start', payload);
    },
    execOutput: (chunk) => emit('turn:exec-output', { chunk }),
    execEnd: (payload) => emit('turn:exec-end', payload),
    memory: (payload) => emit('turn:memory', payload),
    usage: (call) => charge(cost, call),
    notice: (text) => emit('turn:notice', { text }),
    cost: () => {
      const { usd, unpriced, tokensIn, tokensOut } = cost.summary();
      return { usd, unpriced, tokensIn, tokensOut };
    },
  };
  turn.ui = ui;

  emit('turn:start', { text });
  try {
    const outcome = await brain.run(text, ui, abort.signal);
    if (outcome?.dismissed) {
      // The model recognised a "never mind"; next time it is caught without asking.
      const learned = await phrases.learn('dismiss', text);
      emit('turn:dismissed', { learned: learned ? phraseKey(text) : '' });
    }
  } catch (error) {
    if (!abort.signal.aborted) {
      console.error('[turn]', error);
      emit('turn:error', { message: friendlyError(error) });
    }
  } finally {
    if (active()) {
      emit('turn:end');
      turn = null;
    }
  }
}

// ---------------------------------------------------------------------------
// IPC

function trusted(event) {
  return Boolean(win) && event.sender === win.webContents && String(event.senderFrame?.url || '').startsWith(`${APP_ORIGIN}/`);
}

function toBuffer(data) {
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.alloc(0);
}

function modelWarnings(available, provider) {
  const warnings = [];
  for (const role of ROLES) {
    const target = config.resolve(role.id);
    if (target.local || target.provider !== provider) continue;
    const model = available.get(target.model);
    if (!model) warnings.push(`Model "${target.model}" (${role.label.toLowerCase()}) is not available to this key.`);
    else if (model.shutdown_date) warnings.push(`Model "${target.model}" (${role.label.toLowerCase()}) will be shut down on ${model.shutdown_date}.`);
  }
  if (warnings.length) warnings.push('Pick other models below.');
  return warnings;
}

/**
 * Asks Windows to confirm who is at the keyboard (Hello PIN / fingerprint /
 * face, or the account password). One prompt at a time.
 * @param {string} what  what the assistant wants to do, for the prompt
 * @param {{ canceled: string, unsupported: string, failed: string }} refusals
 * @returns {Promise<{ ok: boolean, message?: string, reason?: string }>}
 */
async function confirmUser(what, refusals) {
  if (revealing) return { ok: false, message: 'Answer the Windows prompt first.' };
  revealing = true;
  try {
    const result = await verifyUser(win, `${config.values.assistantName} wants to ${what}.`);
    if (result.ok) return { ok: true };
    if (result.detail) console.warn(`[verify] ${result.detail}`);
    return { ok: false, reason: result.reason, message: refusals[result.reason] || refusals.failed };
  } finally {
    revealing = false;
  }
}

/** Locks the settings again. Once the app is set up, opening them takes the Windows check. */
function lockSettings() {
  settingsUnlocked = false;
  if (config.named() && canListen()) setupSession = false;
}

/** The words the wake-word listener knows (read once, when a name is first checked). */
function wakeVocabulary() {
  vocabulary ??= readVocabulary(path.join(ASSETS_DIR, WAKE_MODEL));
  return vocabulary;
}

function registerIpc() {
  ipcMain.handle('app:state', (event) => {
    if (!trusted(event)) return null;
    const cfg = config.values;
    return {
      assistantName: cfg.assistantName,
      wakePhrase: cfg.wakePhrase,
      // False on the first start: the user is asked what to call the assistant.
      named: config.named(),
      endSilenceMs: cfg.endSilenceMs,
      listenTimeoutMs: cfg.listenTimeoutMs,
      ...keyState(),
      canListen: canListen(),
      voiceApproval: cfg.voiceApproval !== false,
      idleHideMs: Math.max(0, Number(cfg.idleHideSec) || 0) * 1000,
      dbOnline: store.online,
      wakeModelUrl: fs.existsSync(path.join(ASSETS_DIR, WAKE_MODEL)) ? `${APP_ORIGIN}/assets/${WAKE_MODEL}` : null,
      configError: config.loadError,
    };
  });

  ipcMain.handle('key:set', async (event, rawKey) => {
    if (!trusted(event) || !settingsUnlocked) return { ok: false, message: 'Not allowed.' };
    const key = String(rawKey || '').trim();
    const provider = config.keyProvider();
    const label = PROVIDERS[provider].label;
    if (provider === 'openai' && !/^sk-[\w-]{16,}$/.test(key)) return { ok: false, message: 'That does not look like an OpenAI key (sk-…).' };
    if (provider === 'gemini' && (!/^[\w.-]{20,}$/.test(key) || key.startsWith('sk-'))) return { ok: false, message: 'That does not look like a Gemini API key (from aistudio.google.com/apikey).' };
    const warnings = [];
    try {
      const available = new Map();
      if (provider === 'gemini') {
        for (const model of await listGeminiModels(String(config.values.gemini.baseUrl).replace(/\/+$/, ''), key)) available.set(model.id, model);
      } else {
        const probe = new OpenAI({ apiKey: key, baseURL: config.values.apiBaseUrl, maxRetries: 0, timeout: 15_000 });
        for await (const model of probe.models.list()) available.set(model.id, model);
      }
      modelLists.set(provider, { at: Date.now(), online: true, error: '', models: [...available.values()].map((model) => ({ id: model.id, created: Number(model.created) || 0 })) });
      warnings.push(...modelWarnings(available, provider));
    } catch (error) {
      if (error?.status === 401 || (provider === 'gemini' && keyRejected(error))) return { ok: false, message: `${label} rejected this key.` };
      warnings.push(`The key could not be verified right now (${friendlyError(error)})`);
    }
    const remembered = await config.setKey(key, provider);
    clients.clear();
    if (!remembered) warnings.push('Secure storage is unavailable, so the key is kept for this session only.');
    return { ok: true, ...keyState(), canListen: canListen(), warnings };
  });

  // The stored key only leaves the main process after Windows has confirmed
  // (Hello PIN / fingerprint / face, or the account password) who is asking.
  ipcMain.handle('key:reveal', async (event) => {
    if (!trusted(event)) return { ok: false, message: 'Not allowed.' };
    const provider = config.keyProvider();
    const key = config.getKey(provider);
    if (!key) return { ok: false, message: 'No key is stored.' };
    const result = await confirmUser(`show your ${PROVIDERS[provider].label} API key`, {
      canceled: 'Not shown: the Windows check was cancelled.',
      unsupported: 'Showing the key needs Windows Hello or a Windows password, which this system does not offer.',
      failed: 'Not shown: Windows could not verify it is you.',
    });
    return result.ok ? { ok: true, key } : result;
  });

  // Nothing has been going on for a while: back to the tray, unless the user is at the window.
  ipcMain.handle('turn:input-submit', (event, inputId, submission) => {
    if (!trusted(event) || event.senderFrame !== win.webContents.mainFrame) return { ok: false };
    const pending = turn?.input;
    if (!pending || inputId !== pending.inputId) return { ok: false, message: 'This input request has ended.' };
    try {
      pending.finish(submittedInput(pending.options, submission));
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  });

  ipcMain.handle('window:idle', (event) => {
    if (!trusted(event) || !win || !win.isVisible()) return true;
    if (approval || turn || revealing || win.webContents.isDevToolsOpened()) return false;
    if (!win.isMinimized()) {
      const cursor = screen.getCursorScreenPoint();
      const bounds = win.getBounds();
      const over = cursor.x >= bounds.x && cursor.x < bounds.x + bounds.width && cursor.y >= bounds.y && cursor.y < bounds.y + bounds.height;
      if (over) return false;
    }
    win.hide();
    return true;
  });

  // --- history: every conversation, behind the same Windows check as the API key ---
  ipcMain.handle('history:unlock', async (event) => {
    if (!trusted(event)) return { ok: false, message: 'Not allowed.' };
    const result = await confirmUser('show your conversation history', {
      canceled: 'Not opened: the Windows check was cancelled.',
      unsupported: 'The history needs Windows Hello or a Windows password, which this system does not offer.',
      failed: 'Not opened: Windows could not verify it is you.',
    });
    historyUnlocked = result.ok;
    return result;
  });

  ipcMain.on('history:lock', (event) => {
    if (trusted(event)) historyUnlocked = false;
  });

  ipcMain.handle('history:list', async (event, before) => {
    if (!trusted(event) || !historyUnlocked) return { ok: false };
    const page = await store.messagesPage(Number(before) || 0, HISTORY_PAGE);
    return {
      ok: true,
      more: page.length === HISTORY_PAGE,
      stored: store.online,
      // Oldest first, the way a conversation reads.
      messages: page.reverse().map((message) => ({
        id: message.id,
        role: message.role,
        ts: new Date(message.ts).getTime(),
        text: message.role === 'user' ? String(message.text || '') : String(message.speech || ''),
        visual:
          message.visual && message.visual.type !== 'none' && message.visual.type !== 'keep'
            ? {
                type: message.visual.type,
                title: String(message.visual.title || ''),
                prompt: String(message.visual.image_prompt || ''),
                // Whether it can be shown again and saved. Pictures made before they were kept have only their description.
                stored: message.visual.type === 'html' || media.exists(message.visual.file),
              }
            : null,
        commands: (message.commands || []).map((entry) => ({ command: String(entry.command || ''), approved: Boolean(entry.approved), exitCode: entry.exitCode ?? null, timedOut: Boolean(entry.timedOut) })),
        cost: message.cost ? { usd: Number(message.cost.usd) || 0, unpriced: (message.cost.unpriced || []).length > 0 } : null,
      })),
    };
  });

  // The stored page or picture of one reply: shown again in a sandboxed frame, or saved as a file.
  const storedVisual = async (id) => {
    const message = historyUnlocked ? await store.message(String(id || '')) : null;
    const visual = message?.visual;
    const ts = message ? new Date(message.ts).getTime() : 0;
    if (visual?.type === 'html' && visual.html) return { type: 'html', title: String(visual.title || 'Visual'), ts, html: String(visual.html) };
    if (visual?.type === 'image') {
      const data = await media.read(visual.file);
      if (data) return { type: 'image', title: String(visual.title || 'Picture'), ts, data };
    }
    return null;
  };

  ipcMain.handle('history:preview', async (event, id) => {
    if (!trusted(event)) return { ok: false };
    const found = await storedVisual(id);
    if (!found) return { ok: false, message: 'The visual is no longer stored.' };
    const document = found.type === 'image' ? imageDocument(`data:image/png;base64,${found.data.toString('base64')}`, found.title) : htmlDocument(found.html, found.title);
    return { ok: true, title: found.title, url: visuals.add(document) };
  });

  ipcMain.handle('history:download', async (event, id) => {
    if (!trusted(event)) return { ok: false };
    const found = await storedVisual(id);
    if (!found) return { ok: false, message: 'The visual is no longer stored.' };
    return saveWithDialog(found);
  });

  // The save button on the display: what is shown right now, as a file.
  ipcMain.handle('visual:save', async (event) => {
    if (!trusted(event)) return { ok: false };
    if (!currentVisual) return { ok: false, message: 'There is nothing on screen to save.' };
    return saveWithDialog(currentVisual);
  });

  // --- the assistant's name: asked on first start, changed in settings ---
  ipcMain.handle('name:set', async (event, raw) => {
    if (!trusted(event) || (config.named() && !settingsUnlocked)) return { ok: false, message: 'Not allowed.' };
    const checked = checkName(raw, await wakeVocabulary());
    if (!checked.ok) return checked;
    try {
      config.save({ assistantName: checked.name, wakePhrase: checked.wakePhrase });
    } catch (error) {
      return { ok: false, message: error.message };
    }
    // Whatever is being heard was started under the old name.
    closeStt();
    refreshTray();
    win.setTitle(checked.name);
    // Nothing left to set up (a key was already there): from now on the settings are protected.
    if (!settingsUnlocked) lockSettings();
    return { ok: true, assistantName: checked.name, wakePhrase: checked.wakePhrase, checked: checked.checked };
  });

  // --- settings: behind the Windows check, like the history ---
  ipcMain.handle('settings:unlock', async (event) => {
    if (!trusted(event)) return { ok: false, message: 'Not allowed.' };
    if (!setupSession) {
      const result = await confirmUser('open its settings', {
        canceled: 'Not opened: the Windows check was cancelled.',
        failed: 'Not opened: Windows could not verify it is you.',
      });
      // Where the system has no such check, the settings cannot be protected (and must stay reachable).
      if (!result.ok && result.reason !== 'unsupported') return result;
    }
    settingsUnlocked = true;
    return { ok: true };
  });

  ipcMain.on('settings:lock', (event) => {
    if (trusted(event)) lockSettings();
  });

  // --- memories: what the assistant has kept, to read, correct, add and delete ---
  ipcMain.handle('memory:list', async (event) => {
    if (!trusted(event) || !settingsUnlocked) return { ok: false };
    const memories = await brain.memory.list();
    return { ok: true, online: store.online, memories };
  });

  ipcMain.handle('memory:save', async (event, change) => {
    if (!trusted(event) || !settingsUnlocked) return { ok: false, message: 'Not allowed.' };
    const content = String(change?.content ?? '').replace(/\s+/g, ' ').trim();
    if (!content) return { ok: false, message: 'Write what should be remembered.' };
    if (content.length > MEMORY_MAX_LENGTH) return { ok: false, message: `Keep it under ${MEMORY_MAX_LENGTH} characters.` };
    const saved = change?.id ? await brain.memory.update(String(change.id), content) : await brain.memory.add(content);
    return saved ? { ok: true } : { ok: false, message: 'Not saved: the memory database (MongoDB) is not reachable.' };
  });

  ipcMain.handle('memory:delete', async (event, id) => {
    if (!trusted(event) || !settingsUnlocked) return { ok: false, message: 'Not allowed.' };
    const deleted = await brain.memory.forget([String(id || '')]);
    return deleted ? { ok: true } : { ok: false, message: 'Not deleted: it is gone already, or the memory database is not reachable.' };
  });

  ipcMain.handle('settings:get', async (event, options) => {
    if (!trusted(event) || !settingsUnlocked) return null;
    return settingsPayload(Boolean(options?.refresh));
  });

  ipcMain.handle('settings:provider', async (event, provider) => {
    if (!trusted(event) || !settingsUnlocked) return null;
    try {
      if (!PROVIDERS[provider]) throw new Error('Unknown provider.');
      config.save({ provider });
    } catch (error) {
      return { ...(await settingsPayload()), error: error.message };
    }
    // Whatever was being heard or said belonged to the previous provider.
    closeStt();
    speaker.stop();
    prepareVoice();
    return settingsPayload();
  });

  // Gemini: the key's project is on the free tier (no cost, no pictures or web search) or the paid one.
  ipcMain.handle('settings:tier', async (event, tier) => {
    if (!trusted(event) || !settingsUnlocked) return null;
    try {
      if (tier !== 'free' && tier !== 'paid') throw new Error('Unknown tier.');
      config.save({ gemini: { tier } });
    } catch (error) {
      return { ...(await settingsPayload()), error: error.message };
    }
    return settingsPayload();
  });

  ipcMain.handle('settings:model', async (event, change) => {
    if (!trusted(event) || !settingsUnlocked) return null;
    try {
      const provider = PROVIDERS[change?.provider];
      const model = String(change?.model || '').trim();
      if (!provider || !provider.roles.includes(change.role) || !model || model.length > 200) throw new Error('That model cannot be used here.');
      config.setModel(provider.id, change.role, model);
    } catch (error) {
      return { ...(await settingsPayload()), error: error.message };
    }
    if (change.role === 'tts') prepareVoice();
    return settingsPayload();
  });

  // --- updates: the newest release on GitHub, installed at the press of a button ---
  ipcMain.handle('update:state', (event) => (trusted(event) ? updater.state : null));
  ipcMain.handle('update:check', (event) => (trusted(event) ? updater.check() : null));
  ipcMain.handle('update:install', (event) => {
    if (!trusted(event)) return null;
    // Not in the middle of a command that waits for an answer.
    if (approval) return { ...updater.state, message: 'Answer the command prompt first.' };
    return updater.install();
  });

  // Three ways to listen:
  //   wake     - the offline detector heard the wake phrase. Nothing visible happens and
  //              nothing is interrupted until the transcript confirms it was really said.
  //   manual   - the orb was clicked.
  //   approval - a spoken answer ("Joe, confirm") while a command waits for permission.
  ipcMain.handle('stt:start', (event, options) => {
    if (!trusted(event)) return { ok: false };
    const mode = options?.approval ? 'approval' : options?.manual ? 'manual' : 'wake';
    const cfg = config.values;
    if (turn?.input || (mode === 'approval' ? !approval || !turn || cfg.voiceApproval === false : Boolean(approval))) return { ok: false };
    const target = config.resolve('stt');
    if (!target.apiKey) return { ok: false, reason: 'no-key' };
    closeStt();

    // Waking the assistant interrupts whatever it was saying or doing.
    const interrupt = () => {
      cancelTurn(mode === 'manual' ? 'the orb was clicked' : 'the wake phrase was said');
      speaker.stop();
      surfaceWindow();
    };
    if (mode === 'manual') interrupt();

    // A spoken answer is judged on everything that was said, the name included.
    const session = { languages: cfg.languages, wakePhrase: cfg.wakePhrase, requireWake: mode === 'wake', verbatim: mode === 'approval', model: target.model };
    let current;
    if (target.local) current = new LocalSttSession({ ...session, baseURL: target.baseURL });
    else if (target.provider === 'gemini') current = new GeminiSttSession({ ...session, nativeURL: target.nativeURL, apiKey: target.apiKey });
    else current = new SttSession({ ...session, apiKey: target.apiKey, apiBaseUrl: target.baseURL });
    stt = current;
    const pending = approval;
    const owner = turn;
    const cost = mode === 'approval' ? owner.meter : newMeter();
    let settled = false;
    // Called once, when the session is over: what the listening cost and who pays for it.
    current.settle = (wanted) => {
      if (settled) return;
      settled = true;
      if (stt === current) stt = null;
      const call = { role: 'stt', label: wanted ? 'Listening' : 'False wake-ups', model: target.model, local: target.local, free: target.free, usage: { seconds: current.seconds() } };
      if (wanted || mode === 'approval') charge(cost, call);
      else if (!target.free && current.seconds() > 0) strayCalls.push(call);
    };

    current.on('verified', () => {
      if (mode !== 'wake') return;
      interrupt();
      send('stt:verified');
    });
    current.on('text', (text) => {
      if (mode !== 'approval') send('stt:text', { text });
    });
    current.on('empty', () => send('stt:empty'));
    current.on('rejected', () => {
      current.settle(false);
      send('stt:rejected');
    });
    current.on('error', (error) => {
      current.settle(false);
      send('stt:error', { message: error.message });
    });
    current.on('final', (text) => {
      current.settle(true);
      if (mode === 'approval') {
        if (approval === pending && turn === owner) hearApproval(text, pending, owner.ui, owner.abort.signal);
        return;
      }
      meter = cost;
      send('cost', { id: cost.id, ...cost.summary() });
      // "Never mind": dropped here, without asking any model.
      if (matchDismiss(text, cfg.wakePhrase, phrases.set('dismiss'))) {
        send('stt:dismissed', { text });
        return;
      }
      send('stt:final', { text });
      startTurn(text, cost);
    });
    current.start();
    return { ok: true };
  });

  ipcMain.on('stt:audio', (event, data) => {
    if (trusted(event)) stt?.append(toBuffer(data));
  });
  ipcMain.on('stt:commit', (event) => {
    if (!trusted(event) || !stt) return;
    // Open the voice connection now so the answer can be spoken without delay.
    speaker.prewarm();
    stt.commit();
  });
  ipcMain.on('stt:cancel', (event) => {
    if (!trusted(event)) return;
    closeStt();
  });
  ipcMain.on('turn:cancel', (event) => {
    if (!trusted(event)) return;
    cancelTurn('Esc');
    speaker.stop();
  });
}

// ---------------------------------------------------------------------------
// Startup

async function start() {
  config = new Config();
  await config.load();
  setupSession = !config.named();
  media = new Media(path.join(app.getPath('userData'), 'media'));
  voiceEngine = new BuiltinVoice({ dir: path.join(app.getPath('userData'), 'voice'), onDownload: (state) => send('voice:download', state) });
  updater = new Updater({
    current: app.getVersion(),
    repo: repoOf(PACKAGE.repository?.url),
    assetName: PACKAGE.build?.nsis?.artifactName || 'TTAI-Setup.exe',
    dir: path.join(app.getPath('temp'), 'ttai-update'),
    // Only the installed Windows app can be replaced by the installer.
    blocked: !app.isPackaged ? 'This copy runs from source: update it with git pull.' : process.platform !== 'win32' ? 'Updates from inside the app are for Windows only.' : '',
    onChange: (state) => {
      send('update:state', state);
      if (tray) refreshTray();
    },
    quit: () => app.quit(),
  });

  pricing = readPricing(path.join(ASSETS_DIR, 'pricing.json'), config.values.pricing);
  store = new Store(
    () => config.values,
    (status) => {
      send('db:status', { online: status.online });
      // The phrase table lives in the database: read it (and add new presets) whenever it is reachable.
      if (status.online) phrases.load().catch((error) => console.warn(`[phrases] ${error.message}`));
    },
  );
  phrases = new Phrases(readPresets(path.join(ASSETS_DIR, 'phrases.json')), store);
  const memory = new Memory(store, async (texts) => {
    const target = endpoint('embedding');
    // Local servers and Gemini answer with plain numbers; asking for them avoids the SDK's base64 decoding.
    const result = await target.client.embeddings.create({ model: target.model, input: texts, ...(target.chat ? { encoding_format: 'float' } : {}) });
    charge(turn?.meter, { role: 'embedding', model: target.model, local: target.local, free: target.free, usage: { input: Number(result.usage?.prompt_tokens) || 0 } });
    return result.data.map((entry) => entry.embedding);
  });
  brain = new Brain({ config: () => config.values, endpoint, store, memory, media, toPng: (data) => nativeImage.createFromBuffer(data).toPNG() });
  speaker = new Speaker(
    () => {
      const target = endpoint('tts');
      const voice = target.provider === 'gemini' ? target.voice : config.values.voice;
      return { provider: target.provider, local: target.local, free: target.free, apiKey: target.apiKey, apiBaseUrl: target.baseURL, baseURL: target.baseURL, nativeURL: target.nativeURL, model: target.model, voice, engine: voiceEngine };
    },
    (type, payload) => send(type, payload),
    // Speaking continues after the turn has ended; it still belongs to that request.
    (call) => {
      const usage = !call.usage ? {} : call.provider === 'gemini' ? interactionUsage(call.usage) : realtimeUsage(call.usage);
      charge(meter, { role: 'tts', model: call.model, local: call.local, free: call.free, usage });
    },
  );

  protocol.handle('app', handleAppRequest);

  // Only the app's own page may use the microphone; the visual frame may not.
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const fromApp = String(details.requestingUrl || '').startsWith(`${APP_ORIGIN}/`);
    callback(permission === 'media' && Boolean(win) && contents === win.webContents && fromApp);
  });
  session.defaultSession.setPermissionCheckHandler(
    (_contents, permission, origin) => permission === 'media' && String(origin || '').startsWith(APP_ORIGIN),
  );

  registerIpc();
  createWindow();
  createTray();
  initAutostart();
  store.db();
  // The voice may have been chosen before it could be downloaded (no connection, app closed).
  prepareVoice();
  if (config.values.updateCheck !== false) {
    setTimeout(() => updater.check(), UPDATE_FIRST_CHECK_MS).unref();
    setInterval(() => !['downloading', 'installing'].includes(updater.state.status) && updater.check(), UPDATE_CHECK_EVERY_MS).unref();
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', openWindow);
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    quitting = true;
    cancelTurn();
    closeStt();
    speaker?.stop();
    focuser.dispose();
    voiceEngine?.dispose();
    store?.close();
  });
  app.whenReady().then(start);
}
