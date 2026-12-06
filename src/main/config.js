'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { app, safeStorage } = require('electron');
const { PROVIDERS, OPENAI_MODELS, LOCAL_DEFAULTS } = require('./providers');

// Every value can be overridden in <userData>/config.json (see README).
const DEFAULTS = {
  assistantName: 'Joe',
  wakePhrase: 'hey joe',
  // Where the models run: 'openai', 'ollama' or 'lmstudio'.
  provider: 'openai',
  models: { ...OPENAI_MODELS },
  // Local servers: their address and the model per task they can serve.
  local: LOCAL_DEFAULTS,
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
    this.keyPath = path.join(this.dir, 'openai.key');
    this.values = DEFAULTS;
    this.overrides = {};
    this.key = null;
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
    try {
      if (fs.existsSync(this.keyPath) && (await safeStorage.isAsyncEncryptionAvailable())) {
        const { result } = await safeStorage.decryptStringAsync(fs.readFileSync(this.keyPath));
        this.key = result;
      }
    } catch (error) {
      console.warn(`[config] stored API key could not be decrypted: ${error.message}`);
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

  /**
   * Where a task runs right now. Tasks the chosen local server cannot serve
   * stay on OpenAI.
   * @returns {{ provider: string, local: boolean, baseURL: string, apiKey: string | null, model: string }}
   */
  resolve(role) {
    const provider = this.provider();
    if (provider !== 'openai' && PROVIDERS[provider].roles.includes(role)) {
      const local = this.values.local[provider];
      return { provider, local: true, baseURL: String(local.baseUrl).replace(/\/+$/, ''), apiKey: 'local', model: local.models[role] };
    }
    return { provider: 'openai', local: false, baseURL: this.values.apiBaseUrl, apiKey: this.key, model: this.values.models[role] };
  }

  setModel(provider, role, model) {
    this.save(provider === 'openai' ? { models: { [role]: model } } : { local: { [provider]: { models: { [role]: model } } } });
  }

  getKey() {
    return this.key;
  }

  /**
   * Stores the key encrypted with the OS credential protection (DPAPI on Windows).
   * @returns {Promise<boolean>} false when it could only be kept in memory
   */
  async setKey(key) {
    this.key = key;
    if (!(await safeStorage.isAsyncEncryptionAvailable())) return false;
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.keyPath, await safeStorage.encryptStringAsync(key));
    return true;
  }

  keyHint() {
    return this.key ? `${this.key.slice(0, 3)}…${this.key.slice(-4)}` : '';
  }

  /** The key as shown in settings: only its first and last characters are real. */
  keyMask() {
    if (!this.key) return '';
    return `${this.key.slice(0, 3)}${'*'.repeat(Math.min(MASK_STARS, Math.max(8, this.key.length - 7)))}${this.key.slice(-4)}`;
  }
}

module.exports = { Config, DEFAULTS };
