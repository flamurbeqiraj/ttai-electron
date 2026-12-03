'use strict';
// Runs inside the hidden wake-word frame: offline keyword spotting with Vosk
// (WebAssembly in a worker). Talks to the app page with postMessage only.

(() => {
  const REARM_MS = 1500;
  // The phrase has to survive this long in the recogniser's running guess. A
  // noise that only looked like it for one step is revised away and ignored.
  const SETTLE_MS = 220;
  // Other things the recogniser may hear. Without them every sound has to be
  // either the wake phrase or "unknown", and near-misses land on the phrase.
  const DECOYS = ['okay', 'hello', 'yes', 'the', 'and', 'you'];

  let model = null;
  let rate = 0;
  let recognizer = null;
  let phrase = '';
  let name = '';
  let nameMode = false;
  let lastHitAt = 0;
  let latest = '';
  let settleTimer = 0;

  const post = (message) => window.parent.postMessage(message, window.location.origin);
  const words = (text) => ` ${text} `;

  function hit(type) {
    clearTimeout(settleTimer);
    settleTimer = 0;
    const now = performance.now();
    if (now - lastHitAt < REARM_MS) return;
    lastHitAt = now;
    latest = '';
    recognizer.retrieveFinalResult();
    post({ type });
  }

  function check(text, final) {
    latest = text || '';
    // While a command waits for an answer, the name alone ("Joe, confirm") is enough to listen.
    if (nameMode) {
      if (words(latest).includes(` ${name} `)) hit('name');
      return;
    }
    if (!words(latest).includes(` ${phrase} `)) return;
    if (final) hit('wake');
    else if (!settleTimer) {
      settleTimer = setTimeout(() => {
        settleTimer = 0;
        if (!nameMode && words(latest).includes(` ${phrase} `)) hit('wake');
      }, SETTLE_MS);
    }
  }

  /** (Re)builds the recogniser for a wake phrase; the model is loaded once. */
  function listenFor(wakePhrase) {
    clearTimeout(settleTimer);
    settleTimer = 0;
    latest = '';
    phrase = wakePhrase;
    const parts = phrase.split(/\s+/).filter(Boolean);
    name = parts[parts.length - 1];
    recognizer?.remove();
    // Restricting the grammar to the phrase, its words and a few decoys (plus
    // "unknown") turns the recogniser into a keyword spotter.
    const grammar = [...new Set([phrase, ...parts, ...DECOYS, '[unk]'])];
    recognizer = new model.KaldiRecognizer(rate, JSON.stringify(grammar));
    recognizer.on('partialresult', (message) => check(message.result.partial, false));
    recognizer.on('result', (message) => check(message.result.text, true));
  }

  async function init({ modelUrl, sampleRate, wakePhrase }) {
    rate = sampleRate;
    model = await window.Vosk.createModel(modelUrl, -1);
    listenFor(wakePhrase);
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.origin !== window.location.origin) return;
    const message = event.data;
    if (message.type === 'init') {
      init(message).then(
        () => post({ type: 'ready' }),
        (error) => post({ type: 'error', message: String((error && error.message) || error) }),
      );
    } else if (message.type === 'audio' && recognizer) {
      recognizer.acceptWaveformFloat(message.samples, message.sampleRate);
    } else if (message.type === 'phrase' && model) {
      // The assistant was given another name.
      try {
        listenFor(message.wakePhrase);
      } catch (error) {
        post({ type: 'error', message: String((error && error.message) || error) });
      }
    } else if (message.type === 'mode') {
      nameMode = Boolean(message.name);
    }
  });

  post({ type: 'loaded' });
})();
