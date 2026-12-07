'use strict';
// The short spoken phrases Joe understands without asking a model:
//   dismiss - "never mind" after the wake word: the request is dropped
//   confirm / cancel - the spoken answer to a command prompt
//   confirm_all - allows that command and every further one of the same request
// The shipped presets (assets/phrases.json) are copied into the `phrases`
// collection, and phrases learned later are added there.

const fs = require('node:fs');
const { phraseKey } = require('./text');

const KINDS = ['dismiss', 'confirm', 'cancel', 'confirm_all'];
// An answer to a command prompt means one thing only.
const APPROVAL_KINDS = ['confirm', 'cancel', 'confirm_all'];
const MAX_WORDS = 6;

function readPresets(file) {
  const presets = [];
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const kind of KINDS) {
      for (const phrase of Array.isArray(data[kind]) ? data[kind] : []) {
        const text = phraseKey(phrase);
        if (text && !presets.some((entry) => entry.kind === kind && entry.text === text)) presets.push({ kind, text });
      }
    }
  } catch (error) {
    console.warn(`[phrases] presets could not be read: ${error.message}`);
  }
  return presets;
}

class Phrases {
  /**
   * @param {{ kind: string, text: string }[]} presets
   * @param {import('./db').Store} store
   */
  constructor(presets, store) {
    this.presets = presets;
    this.store = store;
    this.sets = Object.fromEntries(KINDS.map((kind) => [kind, new Set()]));
    // Learned while the database was away; written once it is back.
    this.unsaved = [];
    for (const { kind, text } of presets) this.sets[kind].add(text);
  }

  /** @returns {Set<string>} */
  set(kind) {
    return this.sets[kind];
  }

  /** Copies new presets into the database and reads the table back (call when it comes online). */
  async load() {
    await this.store.seedPhrases([...this.presets, ...this.unsaved.map((entry) => ({ ...entry, source: 'learned' }))]);
    const rows = await this.store.phrases();
    if (!rows) return;
    this.unsaved = [];
    const sets = Object.fromEntries(KINDS.map((kind) => [kind, new Set()]));
    // A row with `disabled: true` switches a phrase off, presets included.
    for (const row of rows) if (sets[row.kind] && !row.disabled && row.text) sets[row.kind].add(row.text);
    this.sets = sets;
  }

  /** Remembers a new phrase. @returns {Promise<boolean>} false when it was known or unusable */
  async learn(kind, phrase) {
    const text = phraseKey(phrase);
    if (!this.sets[kind] || !text || text.split(' ').length > MAX_WORDS || this.sets[kind].has(text)) return false;
    // One phrase cannot both allow and deny a command, or allow one command and all of them.
    if (APPROVAL_KINDS.includes(kind) && APPROVAL_KINDS.some((other) => other !== kind && this.sets[other].has(text))) return false;
    this.sets[kind].add(text);
    if (!(await this.store.addPhrase(kind, text))) this.unsaved.push({ kind, text });
    return true;
  }
}

module.exports = { Phrases, readPresets, KINDS };
