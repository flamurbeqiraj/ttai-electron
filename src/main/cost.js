'use strict';
// What a request cost: every API call reports its usage to a Meter, which
// prices it from the table in assets/pricing.json. Pure (no Electron imports).

const fs = require('node:fs');

function readPricing(file, overrides) {
  let table = { models: {} };
  try {
    table = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    console.warn(`[cost] the price table could not be read: ${error.message}`);
  }
  const extra = overrides && typeof overrides === 'object' ? overrides : {};
  return {
    webSearchCall: Number(extra.webSearchCall ?? table.webSearchCall) || 0,
    models: { ...(table.models || {}), ...(extra.models || {}) },
  };
}

/** The price entry for a model id; a dated snapshot ("name-2026-10-01") uses its base model's. */
function priceEntry(pricing, model) {
  const id = String(model || '');
  if (pricing.models[id]) return pricing.models[id];
  let best = null;
  for (const name of Object.keys(pricing.models)) {
    if (id.startsWith(`${name}-`) && /^-\d/.test(id.slice(name.length)) && (!best || name.length > best.length)) best = name;
  }
  return best ? pricing.models[best] : null;
}

const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

/** Usage as the Responses API reports it. */
function responsesUsage(usage, searches = 0) {
  const cached = number(usage?.input_tokens_details?.cached_tokens);
  return { input: Math.max(0, number(usage?.input_tokens) - cached), cachedInput: cached, output: number(usage?.output_tokens), searches };
}

/** Usage of a chat completion or an embeddings call. */
function chatUsage(usage) {
  const cached = number(usage?.prompt_tokens_details?.cached_tokens);
  return { input: Math.max(0, number(usage?.prompt_tokens) - cached), cachedInput: cached, output: number(usage?.completion_tokens) };
}

/** Usage as Gemini's Interactions API reports it (speech, transcription, web lookups). */
function interactionUsage(usage) {
  const audio = (list) => (Array.isArray(list) ? list : []).filter((entry) => entry?.modality === 'audio').reduce((sum, entry) => sum + number(entry.tokens), 0);
  const cached = number(usage?.total_cached_tokens);
  const audioInput = audio(usage?.input_tokens_by_modality);
  const audioOutput = audio(usage?.output_tokens_by_modality);
  const searches = (Array.isArray(usage?.grounding_tool_count) ? usage.grounding_tool_count : []).reduce((sum, entry) => sum + number(entry?.count), 0);
  return {
    input: Math.max(0, number(usage?.total_input_tokens) - cached - audioInput),
    cachedInput: cached,
    audioInput,
    // Thinking is billed as output.
    output: Math.max(0, number(usage?.total_output_tokens) - audioOutput) + number(usage?.total_thought_tokens),
    audioOutput,
    searches,
  };
}

/** Usage of a realtime response (text and audio tokens are priced differently). */
function realtimeUsage(usage) {
  const input = usage?.input_token_details || {};
  const output = usage?.output_token_details || {};
  const cached = input.cached_tokens_details || {};
  const cachedAudio = number(cached.audio_tokens);
  const cachedText = cached.text_tokens === undefined ? Math.max(0, number(input.cached_tokens) - cachedAudio) : number(cached.text_tokens);
  return {
    input: Math.max(0, number(input.text_tokens) - cachedText),
    cachedInput: cachedText,
    audioInput: Math.max(0, number(input.audio_tokens) - cachedAudio),
    cachedAudioInput: cachedAudio,
    output: number(output.text_tokens),
    audioOutput: number(output.audio_tokens),
  };
}

const TOKEN_RATES = [
  // [usage field, price field, fallback price field]
  ['input', 'input'],
  ['cachedInput', 'cachedInput', 'input'],
  ['output', 'output'],
  ['audioInput', 'audioInput'],
  ['cachedAudioInput', 'cachedAudioInput', 'audioInput'],
  ['audioOutput', 'audioOutput'],
];

/** Dollars for one call, or null when the table has no price for something it used. */
function priceUsage(pricing, model, usage) {
  const entry = priceEntry(pricing, model);
  if (!entry) return null;
  let usd = 0;
  for (const [field, rate, fallback] of TOKEN_RATES) {
    const amount = number(usage[field]);
    if (!amount) continue;
    const price = entry[rate] ?? (fallback ? entry[fallback] : undefined);
    if (price === undefined) return null;
    usd += (amount * price) / 1e6;
  }
  if (usage.seconds) {
    if (entry.perMinute === undefined) return null;
    usd += (usage.seconds / 60) * entry.perMinute;
  }
  if (usage.images) {
    // Image models are billed by tokens when they report them, otherwise per picture.
    const tokens = TOKEN_RATES.some(([field]) => number(usage[field]));
    if (!tokens) {
      if (entry.perImage === undefined) return null;
      usd += usage.images * entry.perImage;
    }
  }
  if (usage.searches) usd += usage.searches * (entry.searchCall ?? pricing.webSearchCall);
  return usd;
}

/** Adds up the calls made for one request. */
class Meter {
  constructor(pricing) {
    this.pricing = pricing;
    this.parts = [];
  }

  /**
   * @param {{ role: string, label?: string, model: string, local?: boolean, free?: boolean, usage: object }} call
   *   `local`: ran on this PC. `free`: not billed (this PC, or a free tier).
   */
  add({ role, label, model, local, free, usage }) {
    const tokensIn = number(usage.input) + number(usage.cachedInput) + number(usage.audioInput) + number(usage.cachedAudioInput);
    const tokensOut = number(usage.output) + number(usage.audioOutput);
    const unbilled = Boolean(local || free);
    const usd = unbilled ? 0 : priceUsage(this.pricing, model, usage);
    const name = label || role;
    let part = this.parts.find((entry) => entry.label === name && entry.model === model);
    if (!part) {
      part = { label: name, model, local: Boolean(local), free: unbilled, usd: 0, tokensIn: 0, tokensOut: 0, seconds: 0 };
      this.parts.push(part);
    }
    part.usd = part.usd === null || usd === null ? null : part.usd + usd;
    part.tokensIn += tokensIn;
    part.tokensOut += tokensOut;
    part.seconds += number(usage.seconds);
  }

  get empty() {
    return !this.parts.length;
  }

  summary() {
    return {
      usd: this.parts.reduce((sum, part) => sum + (part.usd || 0), 0),
      // Calls whose price is not in the table: the total is a lower bound.
      unpriced: this.parts.filter((part) => part.usd === null).map((part) => part.label),
      free: this.parts.length > 0 && this.parts.every((part) => part.free),
      local: this.parts.length > 0 && this.parts.every((part) => part.local),
      tokensIn: this.parts.reduce((sum, part) => sum + part.tokensIn, 0),
      tokensOut: this.parts.reduce((sum, part) => sum + part.tokensOut, 0),
      parts: this.parts.map((part) => ({ ...part })),
    };
  }
}

module.exports = { Meter, readPricing, priceEntry, priceUsage, responsesUsage, chatUsage, realtimeUsage, interactionUsage };
