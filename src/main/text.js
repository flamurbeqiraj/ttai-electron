'use strict';
// Pure text helpers shared by the main-process modules (no Electron imports).

function normalizeWord(word) {
  return word
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = row;
  }
  return prev[b.length];
}

function similarity(a, b) {
  const longest = Math.max(a.length, b.length);
  return longest === 0 ? 1 : 1 - levenshtein(a, b) / longest;
}

const WAKE_MATCH_THRESHOLD = 0.75;
// The audio sent for transcription starts slightly before the wake word, so a
// few unrelated words may precede it.
const WAKE_SEARCH_WORDS = 6;

/**
 * Looks for the wake phrase near the start of a transcript, tolerating small
 * transcription differences ("Hey, Jo." / "Hey Joel"), and returns the text
 * that follows it.
 */
function splitWake(text, phrase) {
  const tokens = String(text || '').trim().split(/\s+/).filter(Boolean);
  const words = tokens.map(normalizeWord);
  const target = String(phrase || '').split(/\s+/).map(normalizeWord).filter(Boolean);
  if (!tokens.length || !target.length) return { found: false, rest: tokens.join(' ') };

  const joined = target.join('');
  const name = target[target.length - 1];
  let best = null;
  const lastStart = Math.min(WAKE_SEARCH_WORDS, words.length - 1);
  for (let start = 0; start <= lastStart; start++) {
    for (let count = 1; count <= target.length + 1 && start + count <= words.length; count++) {
      const candidate = words.slice(start, start + count).join('');
      if (!candidate) continue;
      let score = similarity(candidate, joined);
      // The first word of the phrase can be clipped off the audio; the name alone still counts.
      if (start === 0 && count === 1 && target.length > 1 && similarity(candidate, name) >= WAKE_MATCH_THRESHOLD) {
        score = Math.max(score, WAKE_MATCH_THRESHOLD);
      }
      if (score < WAKE_MATCH_THRESHOLD) continue;
      if (!best || score > best.score || (score === best.score && start === best.start && count > best.count)) {
        best = { score, start, count };
      }
    }
  }
  if (!best) return { found: false, rest: tokens.join(' ') };

  const rest = tokens
    .slice(best.start + best.count)
    .join(' ')
    .replace(/^[\s,.;:!?\-–—]+/, '');
  return { found: true, rest: rest ? rest[0].toUpperCase() + rest.slice(1) : '' };
}

/** A spoken phrase reduced to what is compared: lower-case words, no punctuation. */
function phraseKey(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "Jo", "Joel" and "Joey" are all the transcriber's spelling of "Joe". */
function isName(word, name) {
  if (!word || !name) return false;
  return word === name || (word.length >= 2 && word[0] === name[0] && levenshtein(word, name) <= 1);
}

function wakeParts(wakePhrase) {
  const words = phraseKey(wakePhrase).split(' ').filter(Boolean);
  return { name: words[words.length - 1] || '', lead: words.slice(0, -1) };
}

/** How many leading (or trailing) words of `words` form a phrase of `set`; 0 for none. Longest wins. */
function edgeMatch(words, set, fromEnd) {
  for (let count = words.length; count >= 1; count--) {
    const slice = fromEnd ? words.slice(words.length - count) : words.slice(0, count);
    if (set.has(slice.join(' '))) return count;
  }
  return 0;
}

const DISMISS_FILLERS = new Set(['please', 'sorry', 'oh', 'uh', 'um', 'ah', 'actually', 'just', 'well', 'okay', 'ok', 'hey']);
const POLITE_TAIL = new Set(['please', 'now', 'thanks', 'thank', 'you']);
const LEARNABLE_WORDS = 5;

/**
 * Is a request nothing but the user taking the wake-up back ("never mind")?
 * @param {Set<string>} phrases  the dismiss phrases, as phraseKey() values
 */
function matchDismiss(text, wakePhrase, phrases) {
  const key = phraseKey(text);
  if (!key) return false;
  if (phrases.has(key)) return true;
  const { name } = wakeParts(wakePhrase);
  const words = key.split(' ').filter((word) => !isName(word, name) && !DISMISS_FILLERS.has(word));
  return words.length > 0 && phrases.has(words.join(' '));
}

/**
 * Reads a spoken answer to a command prompt. It only counts when the assistant
 * is addressed by name: "Joe, confirm", "hey Joe go ahead", "continue, Joe".
 * Denying is matched loosely; allowing needs the phrase and nothing else, so
 * background talk that merely contains the name cannot approve a command.
 * "Joe, confirm all" allows this command and the rest of the request ('confirm_all').
 * @param {{ confirm: Set<string>, cancel: Set<string>, confirm_all?: Set<string> }} phrases
 * @returns {{ intent: 'confirm' | 'confirm_all' | 'cancel' | null, named: boolean, candidate: string | null }}
 *   `candidate` is a short unknown phrase said with the name, worth asking the model about.
 */
function matchApproval(text, wakePhrase, phrases) {
  const words = phraseKey(text).split(' ').filter(Boolean);
  const { name, lead } = wakeParts(wakePhrase);
  const splits = [];
  words.forEach((word, index) => {
    if (!isName(word, name)) return;
    const before = words.slice(0, index);
    while (before.length && lead.includes(before[before.length - 1])) before.pop();
    splits.push({ before, after: words.slice(index + 1) });
  });
  if (!splits.length) return { intent: null, named: false, candidate: null };

  const politeOnly = (list) => list.every((word) => POLITE_TAIL.has(word));
  for (const { before, after } of splits) {
    if (edgeMatch(after, phrases.cancel, false)) return { intent: 'cancel', named: true, candidate: null };
    if (politeOnly(after) && edgeMatch(before, phrases.cancel, true)) return { intent: 'cancel', named: true, candidate: null };
  }
  // "confirm all" before "confirm": the longer answer is the one that was meant.
  const everything = phrases.confirm_all || new Set();
  for (const { before, after } of splits) {
    const count = edgeMatch(after, everything, false);
    if (count && politeOnly(after.slice(count))) return { intent: 'confirm_all', named: true, candidate: null };
    if (politeOnly(after) && edgeMatch(before, everything, true)) return { intent: 'confirm_all', named: true, candidate: null };
  }
  for (const { before, after } of splits) {
    const count = edgeMatch(after, phrases.confirm, false);
    if (count && politeOnly(after.slice(count))) return { intent: 'confirm', named: true, candidate: null };
    if (politeOnly(after) && edgeMatch(before, phrases.confirm, true)) return { intent: 'confirm', named: true, candidate: null };
  }

  let candidate = null;
  if (splits.length === 1) {
    const { before, after } = splits[0];
    if (!before.length && after.length >= 1 && after.length <= LEARNABLE_WORDS) candidate = after.join(' ');
    else if (!after.length && before.length >= 1 && before.length <= LEARNABLE_WORDS) candidate = before.join(' ');
  }
  return { intent: null, named: true, candidate };
}

// Words the wake-word listener and the command prompt already react to.
const RESERVED_NAMES = new Set(['hey', 'okay', 'ok', 'hello', 'yes', 'no', 'the', 'and', 'you', 'confirm', 'cancel', 'stop']);
const NAME_MAX_WORDS = 3;
const NAME_MAX_LENGTH = 30;

/**
 * Checks a name the user wants to call the assistant. The offline wake-word
 * listener only hears words it has a pronunciation for, so every word of the
 * name must be in its vocabulary.
 * @param {Set<string> | null} vocabulary  the listener's words; null when they are not known (nothing is checked then)
 * @returns {{ ok: true, name: string, wakePhrase: string, checked: boolean } | { ok: false, message: string }}
 */
function checkName(raw, vocabulary) {
  const typed = String(raw ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!typed) return { ok: false, message: 'Type a name first.' };
  const words = typed.toLowerCase().split(' ');
  if (typed.length > NAME_MAX_LENGTH || words.length > NAME_MAX_WORDS) return { ok: false, message: 'Keep it short: one to three words.' };
  if (words.some((word) => !/^[a-z]{2,}$/.test(word))) {
    return { ok: false, message: 'Use plain English letters, at least two per word, so the wake-word listener can hear it.' };
  }
  const reserved = words.find((word) => RESERVED_NAMES.has(word));
  if (reserved) return { ok: false, message: `“${reserved}” is a word I already listen for. Pick another name.` };
  const unknown = vocabulary ? words.filter((word) => !vocabulary.has(word)) : [];
  if (unknown.length) {
    return { ok: false, message: `The offline wake-word listener does not know “${unknown[0]}”. Pick an English word or a common name, like Nova, Max or Jarvis.` };
  }
  // "nova" becomes "Nova"; capitals the user typed are kept.
  const name = typed === typed.toLowerCase() ? words.map((word) => word[0].toUpperCase() + word.slice(1)).join(' ') : typed;
  return { ok: true, name, wakePhrase: `hey ${words.join(' ')}`, checked: Boolean(vocabulary) };
}

function countWords(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Pulls the completed "speech" string out of a still-streaming JSON reply so
 * speaking can start before the (often much longer) visual has been generated.
 */
function extractSpeech(partialJson) {
  const match = /^\s*\{\s*"speech"\s*:\s*("(?:[^"\\]|\\.)*")/s.exec(partialJson || '');
  if (!match) return null;
  try {
    const value = JSON.parse(match[1]);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Local models often wrap their JSON reply in reasoning tags or a markdown
 * fence. Returns the reply without them (works on a still-streaming reply too).
 */
function cleanReply(text) {
  let value = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  // Reasoning that has not finished streaming yet: nothing usable so far.
  if (/<think>/i.test(value)) return '';
  value = value.replace(/^\s*```[a-z]*\s*/i, '').replace(/\s*```\s*$/, '');
  return value.trim();
}

/** The outermost {...} of a reply that has text around its JSON, or null. */
function jsonBlock(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  return start >= 0 && end > start ? text.slice(start, end + 1) : null;
}

function truncateMiddle(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${value.slice(0, head)}\n… [${value.length - max} characters omitted] …\n${value.slice(-tail)}`;
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function wordSet(text) {
  return new Set(String(text || '').split(/\s+/).map(normalizeWord).filter((w) => w.length > 2));
}

/** Keyword-overlap score, used only when embeddings are unavailable. */
function lexicalScore(query, text) {
  const q = wordSet(query);
  if (!q.size) return 0;
  const t = wordSet(text);
  let hits = 0;
  for (const word of q) if (t.has(word)) hits++;
  return hits / q.size;
}

module.exports = { splitWake, phraseKey, matchDismiss, matchApproval, checkName, countWords, extractSpeech, cleanReply, jsonBlock, truncateMiddle, cosine, lexicalScore };
