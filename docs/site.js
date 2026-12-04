// The page's two live parts: the name you type is used everywhere on the page,
// and the orb (the app's own drawing code) plays through a made-up request.

import { Orb } from './orb.js';

const $ = (id) => document.getElementById(id);
const DEFAULT_NAME = 'Nova';
let name = DEFAULT_NAME;

// ---------------------------------------------------------------------------
// Made-up sound for the orb: there is no microphone and no voice here.

let mode = 'idle';
const wave = new Float32Array(256);
const spectrum = new Uint8Array(64);
const now = () => performance.now() / 1000;
/** A level that rises and falls like speech. */
const talk = (t) => Math.max(0, 0.45 + 0.3 * Math.sin(t * 7.3) + 0.25 * Math.sin(t * 2.9 + 1) + 0.15 * Math.sin(t * 13.7));

const orb = new Orb($('orb'), {
  micLevel: () => (mode === 'listening' ? talk(now()) : 0),
  micWave: () => {
    const t = now();
    const level = talk(t);
    for (let i = 0; i < wave.length; i++) wave[i] = level * 0.35 * (Math.sin(i * 0.21 + t * 9) + 0.6 * Math.sin(i * 0.53 - t * 14) + 0.3 * Math.sin(i * 1.1 + t * 23));
    return wave;
  },
  voiceLevel: () => (mode === 'speaking' ? talk(now() + 4) : 0),
  voiceSpectrum: () => {
    const t = now();
    const level = talk(t + 4);
    for (let i = 0; i < spectrum.length; i++) {
      const shape = Math.exp(-i / 14) * (0.55 + 0.45 * Math.sin(i * 0.7 + t * 6 + Math.sin(t * 2.3 + i)));
      spectrum[i] = Math.max(0, Math.min(255, 255 * level * shape * 1.5));
    }
    return spectrum;
  },
});

// ---------------------------------------------------------------------------
// The words under the orb

const HINTS = {
  idle: () => `say “Hey ${name}”`,
  listening: () => 'your voice, as a ring',
  thinking: () => 'working on the answer',
  speaking: () => 'its voice, as a spectrum',
};

function setLine(kind, text, append = false) {
  const line = $('line');
  line.dataset.kind = kind;
  const span = document.createElement('span');
  span.textContent = text;
  if (kind === 'transcript') span.className = 'w';
  if (append && line.firstElementChild) {
    line.firstElementChild.appendChild(span);
    return;
  }
  const holder = document.createElement('div');
  holder.appendChild(span);
  line.replaceChildren(holder);
}

function show(next, status = '') {
  mode = next;
  orb.setMode(next);
  $('status').textContent = status;
}

/** Puts a stand-in for a picture or a page on the screen, or takes it away. */
function setVisual(kind) {
  $('screen').dataset.focus = kind ? 'content' : 'orb';
  for (const id of ['image', 'page']) {
    const el = $(`v-${id}`);
    el.classList.remove('done');
    // Hiding and showing starts its animations again.
    el.hidden = true;
    if (id === kind) {
      void el.offsetWidth;
      el.hidden = false;
    }
  }
}

// ---------------------------------------------------------------------------
// The demo: three requests from wake word to answer, over and over

let run = 0;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SCENES = [
  {
    ask: () => `Hey ${name}, how many days are left until New Year?`,
    stages: [['understanding', 900], ['thinking', 1900]],
    caption: () => {
      const days = daysToNewYear();
      return days === 1 ? 'Just one day. Tomorrow is New Year.' : `${days} days. Enough time to make a plan.`;
    },
    cost: '≈ $0.004 · 1.2k in · 60 out',
  },
  {
    ask: () => `Hey ${name}, draw me a cat sitting in the sun.`,
    stages: [['understanding', 800], ['thinking', 1100]],
    visual: 'image',
    caption: () => 'Here is your cat, enjoying the sun.',
    cost: '≈ $0.042 · 1.4k in · 90 out',
  },
  {
    ask: () => `Hey ${name}, compare the three biggest planets.`,
    stages: [['understanding', 800], ['searching the web', 1500], ['thinking', 1300]],
    visual: 'page',
    caption: () => 'Here they are side by side: Jupiter, Saturn and Uranus.',
    cost: '≈ $0.021 · 3.3k in · 1.0k out',
  },
];

async function demo() {
  const mine = ++run;
  const alive = () => mine === run;
  const pause = async (ms) => {
    await wait(ms);
    return alive();
  };

  setVisual(null);
  $('demo-cost').textContent = '';
  show('idle');
  setLine('hint', HINTS.idle());
  if (!(await pause(2400))) return;

  for (let i = 0; alive(); i = (i + 1) % SCENES.length) {
    const scene = SCENES[i];

    // Listening: whatever was shown gives the screen back to the orb.
    setVisual(null);
    show('listening', 'listening');
    const words = scene.ask().split(' ');
    setLine('transcript', '');
    for (const word of words) {
      setLine('transcript', `${word} `, true);
      if (!(await pause(190 + Math.random() * 130))) return;
    }
    if (!(await pause(900))) return;

    setLine('said', words.join(' '));
    for (const [stage, ms] of scene.stages) {
      show('thinking', stage);
      if (!(await pause(ms))) return;
    }

    if (scene.visual === 'image') {
      // The picture takes a moment; then it is drawn in.
      setVisual('image');
      show('thinking', 'painting');
      if (!(await pause(2600))) return;
      $('v-image').classList.add('done');
    } else if (scene.visual === 'page') {
      // A page is written while the answer is already being spoken.
      setVisual('page');
    }

    show('speaking');
    setLine('caption', scene.caption());
    if (!(await pause(4400))) return;

    $('demo-cost').textContent = scene.cost;
    show('idle');
    setLine('hint', scene.visual ? '' : HINTS.idle());
    if (!(await pause(scene.visual ? 3200 : 2400))) return;
    $('demo-cost').textContent = '';
  }
}

function daysToNewYear() {
  const today = new Date();
  const next = new Date(today.getFullYear() + 1, 0, 1);
  return Math.max(1, Math.ceil((next - today) / 86_400_000));
}

function choose(picked) {
  for (const button of $('demo-modes').children) button.setAttribute('aria-checked', String(button.dataset.mode === picked));
  if (picked === 'auto') {
    demo();
    return;
  }
  run++;
  setVisual(null);
  $('demo-cost').textContent = '';
  show(picked, picked === 'idle' ? '' : picked);
  setLine('hint', HINTS[picked]());
}

$('demo-modes').addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (button) choose(button.dataset.mode);
});

// ---------------------------------------------------------------------------
// The name

function applyName(typed) {
  // Like the app: one to three words.
  const clean = typed.trim().replace(/\s+/g, ' ').split(' ').slice(0, 3).join(' ');
  name = clean || DEFAULT_NAME;
  for (const el of document.querySelectorAll('[data-name]')) el.textContent = name;
  const status = $('name-status');
  status.className = clean ? 'status ok' : 'status';
  status.textContent = clean ? `You will wake me by saying “Hey ${name}”.` : 'This is the first thing the app asks. Try it: this page will use the name too.';
  if (mode === 'idle' && $('screen').dataset.focus === 'orb') setLine('hint', HINTS.idle());
}

$('name-input').addEventListener('input', (event) => applyName(event.target.value));

// Someone who asked for less motion gets a still orb and picks a state themselves.
choose(window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'idle' : 'auto');
