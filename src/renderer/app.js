import { Mic, toPcm16, FRAME_MS } from './mic.js';
import { WakeWord } from './wake.js';
import { Player } from './player.js';
import { Orb } from './orb.js';
import { createSettings, wakeWords } from './settings.js';
import { createWelcome } from './welcome.js';
import { createHistory } from './history.js';
import { createHelp } from './help.js';
import { createUpdate } from './update.js';
import { createUserInput } from './user-input.js';

const joe = window.joe;
const $ = (id) => document.getElementById(id);
const userInput = createUserInput(joe, stopEverything);

const PREROLL_MS = 1800; // audio from just before the wake word, so nothing said right after it is lost
const SEND_BATCH_FRAMES = 5;
const MIN_SPEECH_MS = 200;
const DELTA_QUIET_MS = 450;
const WORDS_ONLY_QUIET_MS = 1600;
const STALLED_MS = 3200; // noisy room: no new words for this long ends the turn
const MAX_LISTEN_MS = 45_000;
const UNVERIFIED_LISTEN_MS = 6000;
const APPROVAL_LISTEN_MS = 5000;
const MAX_HELD_FRAMES = 500;
const CAPTION_LINGER_MS = 2600;
const CONSOLE_LIMIT = 200_000;

const STAGE_LABELS = {
  routing: 'understanding',
  recalling: 'recalling',
  searching: 'searching the web',
  thinking: 'thinking',
  running: 'running',
  painting: 'painting',
};

const state = {
  info: null,
  micReady: false,
  wake: 'loading',
  listening: false,
  transcript: '',
  said: '',
  turnId: null,
  turnActive: false,
  stage: '',
  running: false,
  consoleActive: false,
  speaking: false,
  caption: '',
  captionUntil: 0,
  hasContent: false,
  // The display shows a page or picture that can be saved as a file.
  saveable: false,
  approval: false,
  approvalAt: 0,
  approvalNote: '',
  // The user allowed every command of the request being worked on.
  autoConfirm: false,
  windowFocused: document.hasFocus(),
  notice: '',
};

let listen = null;
let lineKey = '';
let toastTimer = 0;

const mic = new Mic();
const player = new Player(() => {
  state.speaking = false;
  state.captionUntil = performance.now() + CAPTION_LINGER_MS;
  setTimeout(render, CAPTION_LINGER_MS + 50);
  render();
});
const orb = new Orb($('orb'), {
  micLevel: () => mic.level,
  micWave: () => mic.waveform(),
  voiceLevel: () => player.level(),
  voiceSpectrum: () => player.frequencies(),
});
let wake = null;
let settings = null;
let history = null;
let welcome = null;
let help = null;
let update = null;
// When there was last something going on, or the user last touched the window.
let quietSince = performance.now();

// ---------------------------------------------------------------------------
// Rendering

function currentMode() {
  if (state.listening) return 'listening';
  if (state.running) return 'running';
  if (state.speaking) return 'speaking';
  if (state.turnActive) return 'thinking';
  return 'idle';
}

function idleHint() {
  if (state.hasContent || !state.info || !state.info.named) return '';
  if (!state.info.canListen) return `add your ${state.info.keyLabel || 'OpenAI'} key in settings`;
  if (!state.micReady) return 'waiting for the microphone';
  if (state.wake === 'ready') return `say “${wakeWords(state.info.wakePhrase)}”`;
  if (state.wake === 'loading') return 'waking up…';
  if (state.wake === 'missing') return 'wake word model missing (npm run setup) · click the orb to talk';
  return 'wake word unavailable · click the orb to talk';
}

function setLine(kind, text) {
  const line = $('line');
  const key = `${kind}|${text}`;
  if (key === lineKey) return;
  const previous = lineKey.startsWith(`${kind}|`) ? lineKey.slice(kind.length + 1) : null;
  lineKey = key;
  line.dataset.kind = kind;
  const animate = kind === 'transcript';
  if (animate && previous && text.startsWith(previous) && line.firstElementChild) {
    // Only the new words fade in.
    const span = document.createElement('span');
    span.className = 'w';
    span.textContent = text.slice(previous.length);
    line.firstElementChild.appendChild(span);
    return;
  }
  const holder = document.createElement('div');
  const span = document.createElement('span');
  if (animate) span.className = 'w';
  span.textContent = text;
  holder.appendChild(span);
  line.replaceChildren(holder);
}

function render() {
  const mode = currentMode();
  const contentTurn = state.consoleActive || state.running;
  let focus = 'orb';
  if (state.hasContent) {
    if (mode === 'idle' || mode === 'speaking' || mode === 'running') focus = 'content';
    else if (mode === 'thinking' && contentTurn) focus = 'content';
  }
  document.body.dataset.mode = mode;
  document.body.dataset.focus = focus;
  orb.setMode(mode === 'running' ? 'thinking' : mode);

  if (mode === 'listening') setLine('transcript', state.transcript);
  else if (mode === 'speaking') setLine('caption', state.caption);
  else if (mode === 'thinking' || mode === 'running') setLine('said', state.said);
  else if (state.notice) setLine('notice', state.notice);
  else if (state.caption && performance.now() < state.captionUntil) setLine('caption', state.caption);
  else setLine('hint', idleHint());

  $('status').textContent = mode === 'thinking' || mode === 'running' ? STAGE_LABELS[state.stage] || '' : mode === 'listening' ? 'listening' : '';

  const flags = [];
  if (state.info && !state.info.dbOnline) flags.push('memory offline');
  if (state.autoConfirm) flags.push('confirming all commands');
  $('flags').textContent = flags.join(' · ');
  $('save-visual').hidden = !(state.saveable && focus === 'content');
  // The command prompt has its own keys; everything else that is going on can be stopped.
  $('stop').hidden = mode === 'idle' || state.approval;
}

function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

// ---------------------------------------------------------------------------
// The visual frame: one sandboxed iframe that is replaced for every new visual

function showFrame(url, saveable) {
  state.saveable = Boolean(saveable);
  const frames = $('frames');
  const frame = document.createElement('iframe');
  frame.className = 'visual';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.src = url;
  const previous = [...frames.children];
  frames.appendChild(frame);
  frame.addEventListener('load', () => frame.classList.add('in'), { once: true });
  for (const old of previous) {
    old.classList.remove('in');
    setTimeout(() => old.remove(), 500);
  }
  $('console').hidden = true;
  state.consoleActive = false;
  state.hasContent = true;
}

function clearContent() {
  for (const old of [...$('frames').children]) {
    old.classList.remove('in');
    setTimeout(() => old.remove(), 500);
  }
  $('console').hidden = true;
  state.consoleActive = false;
  state.hasContent = false;
  state.saveable = false;
}

function showConsole(command) {
  for (const old of [...$('frames').children]) old.remove();
  $('console-command').textContent = command;
  $('console-output').textContent = '';
  $('console-state').textContent = 'running';
  $('console-state').className = '';
  $('console').hidden = false;
  state.consoleActive = true;
  state.hasContent = true;
  state.saveable = false;
}

async function saveVisual() {
  const result = await joe.saveVisual();
  if (result?.ok) toast(`saved ${result.file}`.slice(0, 80));
  else if (!result?.canceled) toast(result?.message || 'it could not be saved');
}

function appendConsole(chunk) {
  const output = $('console-output');
  const stick = output.scrollTop + output.clientHeight >= output.scrollHeight - 30;
  let text = output.textContent + chunk;
  if (text.length > CONSOLE_LIMIT) text = `… ${text.slice(-CONSOLE_LIMIT)}`;
  output.textContent = text;
  if (stick) output.scrollTop = output.scrollHeight;
}

// ---------------------------------------------------------------------------
// Listening
//
// `listen` is the audio session with the main process. There are three kinds:
//   wake     - the offline detector thinks it heard the wake phrase. Audio is
//              transcribed, but nothing shows and nothing is interrupted until
//              the transcript confirms the phrase ('stt:verified').
//   manual   - the orb was clicked; listening shows at once.
//   approval - a spoken answer to the command prompt; only the prompt shows it.

function canWake() {
  return state.micReady && state.info.named && !listen && !state.approval && !userInput.isOpen() && !state.running && !settings?.isOpen() && !history?.isOpen() && (!state.turnActive || state.speaking);
}

// ---------------------------------------------------------------------------
// Back to the tray when nothing is going on

/** Nothing is happening and nothing on screen needs the user. */
function isQuiet() {
  return (
    currentMode() === 'idle' &&
    !listen?.verified &&
    !state.approval &&
    !state.notice &&
    !welcome?.isOpen() &&
    !settings?.isOpen() &&
    !settings?.isBusy() &&
    !history?.isOpen() &&
    !history?.isBusy() &&
    !help?.isOpen() &&
    !update?.isOpen() &&
    !update?.isBusy() &&
    // Without the wake word the window is the only way to talk to Joe.
    state.wake === 'ready' &&
    state.info.canListen
  );
}

async function checkQuiet() {
  const now = performance.now();
  if (!state.info?.idleHideMs || !isQuiet()) {
    quietSince = now;
    return;
  }
  if (now - quietSince < state.info.idleHideMs) return;
  quietSince = now;
  // Refused while the mouse is over the window; asked again after another wait.
  await joe.idleHide();
}

function canHearApproval() {
  return state.micReady && !listen && state.approval && state.info.voiceApproval && state.info.canListen;
}

function showListening() {
  state.listening = true;
  state.transcript = '';
  state.notice = '';
  state.caption = '';
  help?.close();
  update?.close();
  player.stop();
  state.speaking = false;
  render();
}

async function startListening(mode) {
  // A click takes over from a wake-up that is still being checked.
  if (mode === 'manual' && listen?.mode === 'wake' && !listen.verified) stopListening();
  if (mode === 'approval' ? !canHearApproval() : !canWake()) return;
  if (!state.info.canListen) {
    if (mode === 'manual') settings.open();
    return;
  }
  const wokeAt = performance.now();
  const session = { mode, verified: mode !== 'wake', ready: false, startedAt: wokeAt, lastDeltaAt: 0, words: false, speechMark: mic.speechFrames, committed: false, batch: [] };
  listen = session;
  if (mode === 'manual') showListening();
  else if (mode === 'approval') setApprovalNote('listening…');

  const result = await joe.startListening({ manual: mode === 'manual', approval: mode === 'approval' });
  if (listen !== session) return;
  if (!result?.ok) {
    stopListening(false);
    return;
  }
  const now = performance.now();
  // Nothing said before the command prompt appeared may count as its answer.
  const preroll = mode === 'manual' ? 0 : mode === 'approval' ? Math.min(PREROLL_MS, wokeAt - state.approvalAt) : PREROLL_MS;
  session.startedAt = now;
  session.batch = mic.recent(Math.max(0, preroll) + (now - wokeAt));
  session.ready = true;
  flushAudio();
}

function flushAudio() {
  if (!listen || listen.committed || !listen.batch.length) return;
  joe.sendAudio(toPcm16(listen.batch));
  listen.batch = [];
}

function stopListening(notify = true) {
  if (notify) joe.stopListening();
  if (listen?.mode === 'approval' && state.approval) setApprovalNote('');
  listen = null;
  state.listening = false;
  render();
}

function commitListening() {
  listen.committed = true;
  joe.commit();
}

function onMicFrame(frame) {
  wake?.feed(frame);
  if (!listen?.ready) return;
  listen.batch.push(frame);
  if (listen.committed) {
    // Held back until the transcript says whether there was a request.
    if (listen.batch.length > MAX_HELD_FRAMES) stopListening();
    return;
  }
  if (listen.batch.length >= SEND_BATCH_FRAMES) flushAudio();

  const now = performance.now();
  const elapsed = now - listen.startedAt;
  const speechHeard = (mic.speechFrames - listen.speechMark) * FRAME_MS >= MIN_SPEECH_MS;
  const heard = speechHeard || listen.words;
  // With a very quiet microphone only the incoming words show that the user is still talking.
  const quietFor = speechHeard ? DELTA_QUIET_MS : WORDS_ONLY_QUIET_MS;
  const wordsSettled = !listen.lastDeltaAt || now - listen.lastDeltaAt >= quietFor;
  // An unconfirmed wake-up or a spoken yes/no is short; never stream a noisy room for long.
  const limit = listen.mode === 'approval' ? APPROVAL_LISTEN_MS : listen.verified ? MAX_LISTEN_MS : UNVERIFIED_LISTEN_MS;
  if (heard && elapsed > 600 && mic.silenceMs() >= state.info.endSilenceMs && wordsSettled) commitListening();
  else if (listen.words && elapsed > 3500 && now - listen.lastDeltaAt >= STALLED_MS) commitListening();
  else if (elapsed > limit) commitListening();
  else if (!heard && elapsed > state.info.listenTimeoutMs) stopListening();
}

// ---------------------------------------------------------------------------
// The command prompt: how it can be answered, and what was heard

function setApprovalNote(text) {
  state.approvalNote = text;
  renderApprovalHint();
}

function renderApprovalHint() {
  const name = state.info.assistantName;
  const voice = state.info.voiceApproval && state.info.canListen && state.micReady;
  const spoken = voice ? `say “${name}, confirm”, “${name}, confirm all” or “${name}, cancel”` : '';
  let text = spoken ? `or ${spoken}` : '';
  if (state.approvalNote) text = state.approvalNote;
  else if (!state.windowFocused) text = `this window does not have the keyboard · click it${spoken ? `, or ${spoken}` : ''}`;
  const hint = $('approval-voice');
  hint.textContent = text;
  hint.classList.toggle('warn', !state.approvalNote && !state.windowFocused);
}

function onApprovalVoice(event) {
  const said = `“${event.text}”`;
  if (event.intent === 'checking') setApprovalNote(`heard ${said} · checking…`);
  else if (event.intent === 'none') setApprovalNote(event.named ? `heard ${said} · not a confirm or cancel phrase` : '');
  else setApprovalNote(`heard ${said}`);
  if (event.learned) toast(`learned “${event.learned}” = ${event.intent.replace('_', ' ')}`);
}

// ---------------------------------------------------------------------------
// What the last request cost

const COST_LABELS = { main: 'Answers', router: 'Routing', stt: 'Listening', tts: 'Voice', embedding: 'Memory', image: 'Pictures' };

function money(usd) {
  if (usd >= 1) return usd.toFixed(2);
  if (usd >= 0.01) return usd.toFixed(3);
  return usd.toFixed(4);
}

function compact(count) {
  return count >= 10_000 ? `${Math.round(count / 1000)}k` : count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
}

function renderCost(cost) {
  const el = $('cost');
  if (!cost || !cost.parts.length) {
    el.textContent = '';
    return;
  }
  const bits = [];
  if (cost.free) bits.push(cost.local ? 'local · free' : 'free');
  // A "+" marks a total that misses calls whose price is not in the table.
  else if (cost.usd > 0) bits.push(`≈ $${money(cost.usd)}${cost.unpriced.length ? ' +' : ''}`);
  else bits.push(cost.unpriced.length ? 'price unknown' : '$0');
  if (cost.tokensIn || cost.tokensOut) bits.push(`${compact(cost.tokensIn)} in · ${compact(cost.tokensOut)} out`);
  el.textContent = bits.join(' · ');
  el.title = cost.parts
    .map((part) => {
      const price = part.local ? 'local' : part.free ? 'free tier' : part.usd === null ? 'price unknown' : `$${money(part.usd)}`;
      const amount = part.seconds ? `${part.seconds.toFixed(1)} s` : `${compact(part.tokensIn)} in / ${compact(part.tokensOut)} out`;
      return `${COST_LABELS[part.label] || part.label} · ${part.model} · ${amount} · ${price}`;
    })
    .join('\n');
}

// ---------------------------------------------------------------------------
// Events from the main process

function handleEscape() {
  if (userInput.isOpen()) return stopEverything();
  if (welcome.isOpen()) return;
  if (help.isOpen()) help.close();
  else if (update.isOpen()) update.close();
  else if (history.isOpen()) history.escape();
  else if (settings.isOpen()) settings.escape();
  else stopEverything();
}

/** Esc or the stop button: ends listening, the request being worked on (a running command included) and the voice. */
function stopEverything() {
  if (state.listening) stopListening();
  else if (state.turnActive || state.speaking) {
    joe.cancel();
    player.stop();
    state.speaking = false;
    state.caption = '';
    render();
  }
}

function handleEvent(event) {
  if (event.type.startsWith('turn:') && event.type !== 'turn:start' && event.turnId !== state.turnId) return;

  switch (event.type) {
    case 'stt:verified':
      // The wake phrase was really said: now it shows.
      if (listen?.mode !== 'wake' || listen.verified) break;
      listen.verified = true;
      showListening();
      break;
    case 'stt:text':
      if (!listen) break;
      state.transcript = event.text;
      listen.words = Boolean(event.text);
      listen.lastDeltaAt = performance.now();
      break;
    case 'stt:empty':
      if (!listen) break;
      if (listen.mode === 'approval') {
        stopListening();
        break;
      }
      // Only the wake phrase was said; keep listening for the request.
      listen.words = false;
      listen.committed = false;
      listen.startedAt = performance.now();
      listen.speechMark = mic.speechFrames;
      listen.lastDeltaAt = 0;
      state.transcript = '';
      flushAudio();
      break;
    case 'stt:final':
      state.said = event.text;
      state.turnActive = true;
      state.stage = 'routing';
      stopListening(false);
      break;
    case 'stt:dismissed':
      // "Never mind": nothing was asked of any model.
      stopListening(false);
      toast('okay · nothing sent');
      break;
    case 'stt:rejected':
      stopListening(false);
      break;
    case 'stt:error':
      if (listen?.mode !== 'approval') state.notice = event.message;
      stopListening(false);
      break;

    case 'turn:start':
      userInput.hide();
      state.turnId = event.turnId;
      state.turnActive = true;
      state.said = event.text;
      state.stage = 'routing';
      state.running = false;
      state.consoleActive = false;
      state.notice = '';
      // Permission for all commands never carries over to another request.
      state.autoConfirm = false;
      break;
    case 'turn:status':
      state.stage = event.stage;
      break;
    case 'turn:input-show':
      if (listen) stopListening(false);
      settings?.close();
      history?.close();
      help?.close();
      update?.close();
      userInput.show(event);
      break;
    case 'turn:input-hide':
      userInput.hide(event.inputId);
      break;
    case 'turn:exec-start':
      state.running = true;
      showConsole(event.command);
      break;
    case 'turn:exec-output':
      appendConsole(event.chunk);
      break;
    case 'turn:exec-end': {
      state.running = false;
      const failed = event.timedOut || event.exitCode !== 0;
      $('console-state').className = failed ? 'bad' : '';
      $('console-state').textContent = `${event.timedOut ? 'timed out' : `exit ${event.exitCode ?? '?'}`} · ${(event.durationMs / 1000).toFixed(1)}s`;
      break;
    }
    case 'turn:visual':
      if (event.kind === 'frame') showFrame(event.url, event.saveable);
      else if (event.kind === 'none') clearContent();
      break;
    case 'turn:saved':
      toast((event.ok ? `saved to ${event.folder} · ${event.file}` : event.message || 'it could not be saved').slice(0, 110));
      break;
    case 'turn:memory':
      toast('memory updated');
      break;
    case 'turn:dismissed':
      toast(event.learned ? `okay · learned “${event.learned}”` : 'okay');
      break;
    case 'turn:notice':
      toast(event.text.slice(0, 110));
      break;
    case 'turn:error':
      state.notice = event.message;
      break;
    case 'turn:end':
      userInput.hide();
      state.turnActive = false;
      state.running = false;
      state.stage = '';
      state.autoConfirm = false;
      break;

    case 'approval:show':
      // A wake-up that was still being checked gives way to the prompt.
      if (listen) stopListening();
      state.approval = true;
      state.approvalAt = performance.now();
      state.approvalNote = '';
      wake?.listenForName(state.info.voiceApproval);
      renderApprovalHint();
      $('approval-label').textContent = `${state.info.assistantName} wants to run`;
      settings?.close();
      help?.close();
      update?.close();
      $('approval-reason').textContent = event.reason || 'A command needs your permission.';
      $('approval-command').textContent = event.command;
      $('approval-meta').textContent = `${event.shell} · ${event.cwd}`;
      $('approval-keys').classList.add('disarmed');
      $('approval').hidden = false;
      setTimeout(() => $('approval-keys').classList.remove('disarmed'), event.armMs);
      break;
    case 'approval:hide':
      if (event.all) {
        state.autoConfirm = true;
        toast('allowed · no more questions for this request');
      }
      state.approval = false;
      $('approval').hidden = true;
      wake?.listenForName(false);
      if (listen?.mode === 'approval') stopListening();
      break;
    case 'approval:voice':
      if (listen?.mode === 'approval') stopListening(false);
      if (state.approval) onApprovalVoice(event);
      break;
    case 'window:show':
      quietSince = performance.now();
      break;
    case 'window:hide':
      // Out of sight, the history and the settings are locked again.
      history?.close();
      settings?.close();
      break;
    case 'window:focus':
      state.windowFocused = event.focused;
      if (state.approval) renderApprovalHint();
      break;
    case 'cost':
      renderCost(event);
      break;

    case 'tts:start':
      player.begin();
      state.speaking = true;
      state.caption = event.text;
      break;
    case 'tts:audio':
      player.push(event.pcm);
      break;
    case 'tts:end':
      player.finish();
      break;
    case 'tts:error': {
      player.finish();
      // No voice: leave the words on screen long enough to read them.
      const readingMs = Math.max(4000, state.caption.length * 70);
      state.captionUntil = performance.now() + readingMs;
      setTimeout(render, readingMs + 50);
      toast(`voice unavailable · ${event.message}`.slice(0, 110));
      break;
    }
    case 'tts:stop':
      player.stop();
      state.speaking = false;
      break;

    case 'update:state':
      update?.apply(event);
      break;
    case 'update:open':
      // From the tray menu.
      if (update && !update.isOpen() && !welcome.isOpen() && !state.approval && !userInput.isOpen() && !settings.isOpen() && !history.isOpen()) {
        help.close();
        update.open();
      }
      break;
    case 'voice:download':
      // The built-in voice is fetched once, when it is first chosen.
      if (event.error) toast(event.error.slice(0, 110));
      else if (event.done) toast('the voice is downloaded and ready');
      else toast(`downloading the voice · ${event.percent} %`);
      if (event.done || event.error) settings?.refresh();
      break;

    case 'db:status':
      if (state.info) state.info.dbOnline = event.online;
      break;
    case 'key:escape':
      handleEscape();
      break;
    default:
      break;
  }
  render();
}

// ---------------------------------------------------------------------------
// Startup

/** The assistant got its name (first start) or another one (settings). */
function applyName({ assistantName, wakePhrase }) {
  Object.assign(state.info, { assistantName, wakePhrase, named: true });
  document.title = assistantName;
  if (wake && wake.phrase !== wakePhrase) wake.setPhrase(wakePhrase);
  render();
}

async function init() {
  joe.onEvent(handleEvent);
  state.info = await joe.getState();
  document.title = state.info.assistantName;
  if (state.info.configError) state.notice = state.info.configError;
  render();

  settings = createSettings({
    joe,
    info: () => state.info,
    toast,
    onChange: () => {
      if (state.info.canListen) state.notice = '';
      render();
    },
    onName: applyName,
  });
  welcome = createWelcome({
    joe,
    onName: (name) => {
      applyName(name);
      // Next on a first start: the key.
      if (!state.info.canListen) settings.open();
    },
  });
  history = createHistory({ joe, name: () => state.info.assistantName, toast, onChange: render });
  help = createHelp({ name: () => state.info.assistantName });
  update = createUpdate({ joe, name: () => state.info.assistantName, onChange: render });
  $('help-button').addEventListener('click', () => {
    if (help.isOpen()) help.close();
    else if (!welcome.isOpen() && !state.approval && !settings.isOpen() && !history.isOpen()) {
      update.close();
      help.open();
    }
  });
  $('update-button').addEventListener('click', () => {
    if (update.isOpen()) update.close();
    else if (!welcome.isOpen() && !state.approval && !settings.isOpen() && !history.isOpen()) {
      help.close();
      update.open();
    }
  });
  $('gear').addEventListener('click', () => {
    help.close();
    update.close();
    history.close();
    if (settings.isOpen()) settings.close();
    else if (!welcome.isOpen() && !state.approval) settings.open();
  });
  $('history-button').addEventListener('click', () => {
    if (history.isOpen()) history.close();
    else if (!state.approval && !state.listening && !welcome.isOpen()) {
      help.close();
      update.close();
      settings.close();
      history.open();
    }
  });
  for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel']) {
    window.addEventListener(type, () => (quietSince = performance.now()), { passive: true, capture: true });
  }
  setInterval(checkQuiet, 1000);
  $('orb-wrap').addEventListener('click', () => startListening('manual'));
  $('save-visual').addEventListener('click', saveVisual);
  $('stop').addEventListener('click', stopEverything);

  // A first start asks for a name, then for the key. Later the settings are behind
  // the Windows check, so they are not opened unasked; the hint says what is missing.
  if (!state.info.named) welcome.open();

  try {
    await mic.start();
    mic.onFrame(onMicFrame);
    state.micReady = true;
  } catch (error) {
    state.notice = `microphone unavailable: ${error.message}`;
  }
  render();

  if (!state.micReady) {
    state.wake = 'failed';
  } else if (!state.info.wakeModelUrl) {
    state.wake = 'missing';
  } else {
    try {
      const detector = new WakeWord({
        modelUrl: state.info.wakeModelUrl,
        phrase: state.info.wakePhrase,
        onWake: () => startListening('wake'),
        onName: () => startListening('approval'),
      });
      await detector.load();
      // The name may have been given while the engine was loading.
      if (detector.phrase !== state.info.wakePhrase.trim().toLowerCase()) detector.setPhrase(state.info.wakePhrase);
      wake = detector;
      state.wake = 'ready';
    } catch (error) {
      state.wake = 'failed';
      console.error('wake word failed to load', error);
    }
  }
  render();
}

init();
