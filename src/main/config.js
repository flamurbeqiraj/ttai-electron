'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { app, safeStorage } = require('electron');
const { PROVIDERS, OPENAI_MODELS, LOCAL_DEFAULTS, GEMINI_DEFAULTS, builtinVoice } = require('./providers');

// Every value can be overridden in <userData>/config.json (see README).
const DEFAULTS = {
  assistantName: 'Joe',
  wakePhrase: 'hey joe',
  // Where the models run: 'openai', 'gemini', 'ollama' or 'lmstudio'.
  provider: 'openai',
  models: { ...OPENAI_MODELS },
  // Local servers: their address and the model per task they can serve.
  local: LOCAL_DEFAULTS,
  // Google Gemini: `tier` is what the key's project is on ('free' or 'paid'), `voice` the speaking voice.
  gemini: { ...GEMINI_DEFAULTS, models: { ...GEMINI_DEFAULTS.models } },
  reasoning: { main: 'low', router: 'none' },
  voice: 'cedar',
  languages: [],
  mongoUri: 'mongodb://127.0.0.1:27017',
  mongoDb: 'joe',
  historyMessages: 12,
  endSilenceMs: 900,
  listenTimeoutMs: 8000,
  commandTimeoutSec: 120,
  // The window goes back to the tray after this many seconds with nothing going on; 0 keeps it open.
  idleHideSec: 10,
  // A command prompt can also be answered out loud ("Joe, confirm" / "Joe, cancel").
  voiceApproval: true,
  // Whether GitHub is asked for a newer version after the start and twice a day. The update button works either way.
  updateCheck: true,
  // Overrides for the price table in assets/pricing.json: { models: { "<id>": { input, output, ... } } }.
  pricing: {},
  apiBaseUrl: 'https://api.openai.com/v1',
};

const MASK_STARS = 36;

function merge(base, override) {
  const result = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    const isObject = value && typeof value === 'object' && !Array.isArray(value);
    const baseIsObject = base[key] && typeof base[key] === 'object' && !Array.isArray(base[key]);
    result[key] = isObject && baseIsObject ? merge(base[key], value) : value;
  }
  return result;
}

class Config {
  constructor() {
    this.dir = app.getPath('userData');
    this.configPath = path.join(this.dir, 'config.json');
    // One encrypted file per cloud provider.
    this.keyPaths = { openai: path.join(this.dir, 'openai.key'), gemini: path.join(this.dir, 'gemini.key') };
    this.values = DEFAULTS;
    this.overrides = {};
    this.keys = { openai: null, gemini: null };
    this.loadError = null;
  }

  async load() {
    try {
      if (fs.existsSync(this.configPath)) {
        this.overrides = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
        this.values = merge(DEFAULTS, this.overrides);
      }
    } catch (error) {
      this.loadError = `config.json is not valid JSON (${error.message}); using defaults`;
      console.warn(`[config] ${this.loadError}`);
    }
    for (const [provider, file] of Object.entries(this.keyPaths)) {
      try {
        if (fs.existsSync(file) && (await safeStorage.isAsyncEncryptionAvailable())) {
          const { result } = await safeStorage.decryptStringAsync(fs.readFileSync(file));
          this.keys[provider] = result;
        }
      } catch (error) {
        console.warn(`[config] the stored ${provider} API key could not be decrypted: ${error.message}`);
      }
    }
  }

  /** Merges `patch` into config.json, keeping everything else the user wrote there. */
  save(patch) {
    if (this.loadError) throw new Error('config.json is not valid JSON; fix or delete it before changing settings here.');
    this.overrides = merge(this.overrides, patch);
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.configPath, `${JSON.stringify(this.overrides, null, 2)}\n`);
    this.values = merge(DEFAULTS, this.overrides);
  }

  /** False until the user has said what the assistant is called (asked on first start). */
  named() {
    return typeof this.overrides.assistantName === 'string' && this.overrides.assistantName.trim() !== '';
  }

  provider() {
    return PROVIDERS[this.values.provider] ? this.values.provider : 'openai';
  }

  /** Gemini: the tier the key's project is on. */
  geminiTier() {
    return this.values.gemini.tier === 'paid' ? 'paid' : 'free';
  }

  /** The cloud provider whose API key the settings show: Gemini when it is chosen, otherwise OpenAI. */
  keyProvider() {
    return this.provider() === 'gemini' ? 'gemini' : 'openai';
  }

  /**
   * Where a task runs right now. Tasks the chosen provider cannot serve (a local
   * server without that API, pictures on Gemini's free tier) stay on OpenAI.
   * `chat`: spoken to with chat completions instead of OpenAI's Responses API.
   * `free`: costs nothing (this PC, or Gemini's free tier).
   * @returns {{ provider: string, local: boolean, chat: boolean, free: boolean, baseURL: string, apiKey: string | null, model: string }}
   */
  resolve(role) {
    const provider = this.provider();
    const spec = PROVIDERS[provider];
    if (spec.local && spec.roles.includes(role)) {
      const local = this.values.local[provider];
      return { provider, local: true, chat: true, free: true, baseURL: String(local.baseUrl).replace(/\/+$/, ''), apiKey: 'local', model: local.models[role] };
    }
    if (provider === 'gemini') {
      const gemini = this.values.gemini;
      const tier = this.geminiTier();
      const model = gemini.models[role];
      // The app's own voice runs on this PC and needs no key.
      if (role === 'tts' && builtinVoice(model)) return { provider, local: true, chat: true, free: true, baseURL: '', apiKey: 'local', model };
      if (tier === 'paid' || spec.freeRoles.includes(role)) {
        const nativeURL = String(gemini.baseUrl).replace(/\/+$/, '');
        return { provider, local: false, chat: true, free: tier === 'free', tier, baseURL: `${nativeURL}/openai`, nativeURL, apiKey: this.keys.gemini, model, voice: gemini.voice };
      }
    }
    return { provider: 'openai', local: false, chat: false, free: false, baseURL: this.values.apiBaseUrl, apiKey: this.keys.openai, model: this.values.models[role] };
  }

  setModel(provider, role, model) {
    const models = { models: { [role]: model } };
    this.save(provider === 'openai' ? models : provider === 'gemini' ? { gemini: models } : { local: { [provider]: models } });
  }

  getKey(provider = 'openai') {
    return this.keys[provider] || null;
  }

  /**
   * Stores the key encrypted with the OS credential protection (DPAPI on Windows).
   * @returns {Promise<boolean>} false when it could only be kept in memory
   */
  async setKey(key, provider = 'openai') {
    this.keys[provider] = key;
    if (!(await safeStorage.isAsyncEncryptionAvailable())) return false;
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.keyPaths[provider], await safeStorage.encryptStringAsync(key));
    return true;
  }

  keyHint(provider = 'openai') {
    const key = this.keys[provider];
    return key ? `${key.slice(0, 3)}…${key.slice(-4)}` : '';
  }

  /** The key as shown in settings: only its first and last characters are real. */
  keyMask(provider = 'openai') {
    const key = this.keys[provider];
    if (!key) return '';
    return `${key.slice(0, 3)}${'*'.repeat(Math.min(MASK_STARS, Math.max(8, key.length - 7)))}${key.slice(-4)}`;
  }
}

module.exports = { Config, DEFAULTS };
