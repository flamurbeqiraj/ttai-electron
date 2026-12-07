'use strict';
// Where models can run, which tasks each place can serve, and which models are
// worth suggesting for each task. Pure data and helpers (no Electron imports).

const ROLES = [
  { id: 'main', label: 'Answers', hint: 'The main model: thinks, writes visuals, runs commands' },
  { id: 'router', label: 'Routing', hint: 'Small, fast model that decides whether the web or memory is needed' },
  { id: 'stt', label: 'Listening', hint: 'Speech to text' },
  { id: 'tts', label: 'Voice', hint: 'Text to speech' },
  { id: 'embedding', label: 'Memory', hint: 'Embeddings for long-term memory' },
  { id: 'image', label: 'Pictures', hint: 'Image generation' },
];
const ROLE_IDS = ROLES.map((role) => role.id);

const OPENAI_MODELS = {
  main: 'gpt-6.2-sol',
  router: 'gpt-6-luna',
  stt: 'gpt-live-transcribe',
  tts: 'gpt-realtime-2.1-mini',
  embedding: 'text-embedding-3-small',
  image: 'gpt-image-2.6-flare',
};

// Google's Gemini API. Free-tier keys can use everything but pictures and web search.
const GEMINI_MODELS = {
  main: 'gemini-3.8-flash',
  router: 'gemini-3.5-flash-lite',
  stt: 'gemini-3.5-transcribe',
  tts: 'gemini-3.8-flash-tts',
  embedding: 'gemini-embedding-2',
  image: 'gemini-3.1-flash-lite-image',
};
const GEMINI_DEFAULTS = { tier: 'free', voice: 'Kore', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', models: GEMINI_MODELS };
// Tried in this order when Google answers that the chosen model is overloaded (HTTP 503).
const GEMINI_FALLBACKS = ['gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'];
// Models a free-tier key cannot call.
const GEMINI_PAID_ONLY = /carbon|neon|image|banana|(^|-)pro(-|$)/i;

// The voice that runs inside the app (Kokoro, see builtin-voice.js), so speaking
// needs no speech API on the local server. Written like a model with a tag:
// "kokoro:<voice>". Offered with every local server, and with Gemini.
const BUILTIN_VOICE_DEFAULT = 'af_heart';
const BUILTIN_VOICES = [
  { id: 'kokoro:af_heart', note: 'built in · American, female', builtin: true },
  { id: 'kokoro:af_bella', note: 'built in · American, female', builtin: true },
  { id: 'kokoro:am_michael', note: 'built in · American, male', builtin: true },
  { id: 'kokoro:am_fenrir', note: 'built in · American, male', builtin: true },
  { id: 'kokoro:bf_emma', note: 'built in · British, female', builtin: true },
  { id: 'kokoro:bm_george', note: 'built in · British, male', builtin: true },
];

/** The built-in voice a model name stands for ("kokoro:bf_emma" -> "bf_emma"), or null when it names a server's model. */
function builtinVoice(model) {
  const match = /^kokoro(?::([a-z]{2}_[a-z]+))?$/.exec(String(model || '').trim().toLowerCase());
  return match ? match[1] || BUILTIN_VOICE_DEFAULT : null;
}

/**
 * `roles` are the tasks a provider can serve; with a local server they stay on
 * this PC (the voice is the app's own) and every other task keeps using OpenAI. `suggested` lists good
 * models per task, best first.
 */
const PROVIDERS = {
  openai: { id: 'openai', label: 'OpenAI', local: false, roles: ROLE_IDS },
  // `freeRoles`: what a free-tier key can do; the rest stays on OpenAI until the tier is "paid".
  gemini: { id: 'gemini', label: 'Gemini', local: false, roles: ROLE_IDS, freeRoles: ROLE_IDS.filter((role) => role !== 'image') },
  ollama: {
    id: 'ollama',
    label: 'Ollama',
    local: true,
    baseUrl: 'http://127.0.0.1:11434/v1',
    roles: ['main', 'router', 'stt', 'tts', 'embedding'],
    pull: (id) => `ollama pull ${id}`,
    suggested: {
      main: [
        { id: 'qwen3.8:27b', note: 'strong tool use · ~20 GB' },
        { id: 'gemma4:26b', note: 'tools, vision · ~18 GB' },
        { id: 'gpt-oss:20b', note: 'tools, reasoning · ~14 GB' },
        { id: 'qwen3:8b', note: 'tools · fits 8 GB' },
        { id: 'llama3.1:8b', note: 'tools · fits 8 GB' },
      ],
      router: [
        { id: 'qwen3.5:4b', note: 'small and fast' },
        { id: 'qwen3:4b', note: 'small and fast' },
        { id: 'granite4.1:3b', note: 'small, reliable JSON' },
        { id: 'llama3.2:3b', note: 'small and fast' },
      ],
      stt: [
        { id: 'lfm3-audio', note: 'audio input · 2B' },
        { id: 'gemma4:e4b', note: 'audio input' },
      ],
      // Ollama's own speech model needs its MLX runtime, which only exists on Apple Silicon Macs.
      tts: [...BUILTIN_VOICES, { id: 'phonon', note: 'Apple Silicon Macs only' }],
      embedding: [
        { id: 'nomic-embed-text', note: 'small, most used' },
        { id: 'embeddinggemma-2', note: 'newest, multilingual' },
        { id: 'qwen3-embedding:0.6b', note: 'multilingual' },
        { id: 'mxbai-embed-large', note: 'English, accurate' },
        { id: 'bge-m3', note: 'multilingual' },
      ],
    },
  },
  lmstudio: {
    id: 'lmstudio',
    label: 'LM Studio',
    local: true,
    baseUrl: 'http://127.0.0.1:1234/v1',
    roles: ['main', 'router', 'tts', 'embedding'],
    pull: (id) => `lms get ${id}`,
    suggested: {
      main: [
        { id: 'qwen/qwen3.6-27b', note: 'strong tool use' },
        { id: 'google/gemma-4-26b-a4b', note: 'tools, vision' },
        { id: 'openai/gpt-oss-20b', note: 'tools, reasoning' },
        { id: 'qwen/qwen3-8b', note: 'tools · fits 8 GB' },
      ],
      router: [
        { id: 'qwen/qwen3-4b', note: 'small and fast' },
        { id: 'ibm/granite-4.1-3b', note: 'small, reliable JSON' },
        { id: 'google/gemma-3-4b', note: 'small and fast' },
      ],
      tts: BUILTIN_VOICES,
      embedding: [{ id: 'text-embedding-nomic-embed-text-v1.5', note: 'small, most used' }],
    },
  },
};

const LOCAL_DEFAULTS = Object.fromEntries(
  Object.values(PROVIDERS)
    .filter((provider) => provider.local)
    .map((provider) => [
      provider.id,
      {
        baseUrl: provider.baseUrl,
        models: Object.fromEntries(provider.roles.map((role) => [role, provider.suggested[role][0].id])),
      },
    ]),
);

// ---------------------------------------------------------------------------

/** What an OpenAI model id is for, judged by its name. */
function openaiKind(id) {
  const name = String(id).toLowerCase();
  if (/embed/.test(name)) return 'embedding';
  if (/image|dall-e/.test(name)) return 'image';
  if (/transcri|whisper/.test(name)) return 'stt';
  if (/realtime/.test(name)) return 'tts';
  if (/tts|audio|moderation|search|codex|computer|instruct|babbage|davinci|sora|video|guard/.test(name)) return 'other';
  return 'chat';
}

/** What a Gemini model id is for, judged by its name. */
function geminiKind(id) {
  const name = String(id).toLowerCase();
  if (/embed/.test(name)) return 'embedding';
  if (/image|imagen|banana/.test(name)) return 'image';
  if (/tts/.test(name)) return 'tts';
  if (/live|native-audio|veo|lyria|genie|omni|decision|robotics|computer|aqa|learnlm|gemma|research/.test(name)) return 'other';
  if (/transcribe/.test(name)) return 'stt';
  return /^gemini/.test(name) ? 'chat' : 'other';
}

/** True for a Gemini model that needs the paid tier. */
function geminiPaidOnly(id) {
  return GEMINI_PAID_ONLY.test(String(id));
}

const ROLE_KIND = { main: 'chat', router: 'chat', stt: 'stt', tts: 'tts', embedding: 'embedding', image: 'image' };
const SMALL_MODEL = /mini|nano|small|lite|luna|flash/i;
const SNAPSHOT = /\d{4}-\d{2}-\d{2}|preview|latest/i;
const OPENAI_SUGGESTIONS = 5;

/** Newest first; models released together are ordered by version in the name. */
function byRelease(a, b) {
  return (b.created || 0) - (a.created || 0) || b.id.localeCompare(a.id, undefined, { numeric: true });
}

function releaseDate(created) {
  return created > 0 ? new Date(created * 1000).toISOString().slice(0, 7) : '';
}

function installedId(provider, wanted, ids) {
  if (ids.includes(wanted)) return wanted;
  if (provider === 'ollama') {
    return ids.find((id) => id === `${wanted}:latest` || (!wanted.includes(':') && id.startsWith(`${wanted}:`))) || null;
  }
  const name = wanted.split('/').pop();
  return ids.find((id) => id.split('/').pop().startsWith(name)) || null;
}

function cloudSuggestions(kindOf, role, sorted, fallback) {
  const kind = ROLE_KIND[role];
  const available = new Set(sorted.map((model) => model.id));
  const fitting = sorted.filter((model) => kindOf(model.id) === kind && !SNAPSHOT.test(model.id));
  // The router wants a small model, the main model a full-size one.
  const preferSmall = role === 'router';
  const ranked = kind === 'chat' ? [...fitting.filter((m) => SMALL_MODEL.test(m.id) === preferSmall), ...fitting.filter((m) => SMALL_MODEL.test(m.id) !== preferSmall)] : fitting;
  const list = [{ id: fallback, note: 'default', installed: !sorted.length || available.has(fallback), date: '' }];
  for (const model of ranked) {
    if (list.length >= OPENAI_SUGGESTIONS) break;
    if (model.id !== fallback) list.push({ id: model.id, note: '', installed: true, date: releaseDate(model.created) });
  }
  for (const entry of list) {
    if (!entry.installed) entry.note = 'default · not available to this key';
    else if (!entry.date) entry.date = releaseDate(sorted.find((model) => model.id === entry.id)?.created);
  }
  return list;
}

/**
 * The two halves of a model dropdown.
 * @param {string} provider  where this task runs
 * @param {string} role
 * @param {{ id: string, created?: number }[]} models  what the server lists (empty when unreachable)
 * @param {string} fallback  the built-in default for this task
 * @param {boolean} [voiceReady]  whether the built-in voice has been downloaded
 * @param {string} [tier]  Gemini only: 'free' marks the models that need the paid tier
 * @returns {{ suggested: object[], all: object[] }}
 */
function buildOptions(provider, role, models, fallback, voiceReady = false, tier = 'paid') {
  const sorted = [...(models || [])].sort(byRelease);
  const all = sorted.map((model) => ({ id: model.id, note: '', installed: true, date: releaseDate(model.created) }));
  if (provider === 'openai') return { suggested: cloudSuggestions(openaiKind, role, sorted, fallback), all };
  const builtin = (entry) =>
    voiceReady
      ? { id: entry.id, note: entry.note, installed: true, date: '' }
      : { id: entry.id, note: `${entry.note} · downloads when chosen (90 MB)`, installed: false, date: '' };
  if (provider === 'gemini') {
    const suggested = cloudSuggestions(geminiKind, role, sorted, fallback);
    // The app's own voice works here too: it costs nothing and uses none of the free tier's allowance.
    if (role === 'tts') suggested.push(...BUILTIN_VOICES.map(builtin));
    if (tier === 'free') {
      for (const entry of [...suggested, ...all]) {
        if (geminiPaidOnly(entry.id)) entry.note = [entry.note, 'paid tier only'].filter(Boolean).join(' · ');
      }
    }
    return { suggested, all };
  }

  const spec = PROVIDERS[provider];
  const ids = sorted.map((model) => model.id);
  const suggested = (spec.suggested[role] || []).map((entry) => {
    if (entry.builtin) return builtin(entry);
    const found = installedId(provider, entry.id, ids);
    return found
      ? { id: found, note: entry.note, installed: true, date: '' }
      : { id: entry.id, note: `${entry.note} · not downloaded`, installed: false, date: '', pull: spec.pull(entry.id) };
  });
  return { suggested, all };
}

module.exports = { ROLES, ROLE_IDS, PROVIDERS, OPENAI_MODELS, LOCAL_DEFAULTS, GEMINI_DEFAULTS, GEMINI_FALLBACKS, buildOptions, openaiKind, geminiKind, geminiPaidOnly, byRelease, installedId, builtinVoice };
