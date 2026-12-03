'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startMock } = require('../e2e/mock-openai');
const { SttSession } = require('../../src/main/stt');

const SECOND_OF_AUDIO = Buffer.alloc(48000);

async function session(transcripts, requireWake) {
  const mock = await startMock({ transcripts });
  const stt = new SttSession({
    apiKey: mock.key,
    apiBaseUrl: `http://127.0.0.1:${mock.port}/v1`,
    model: 'gpt-live-transcribe',
    languages: [],
    wakePhrase: 'hey joe',
    requireWake,
  });
  const events = [];
  const next = (...names) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ${names.join('/')} event; saw ${JSON.stringify(events)}`)), 5000);
      for (const name of names) {
        stt.once(name, (value) => {
          clearTimeout(timer);
          resolve({ name, value });
        });
      }
    });
  for (const name of ['verified', 'text', 'final', 'empty', 'rejected', 'error']) stt.on(name, (value) => events.push([name, value instanceof Error ? value.message : value]));
  stt.start();
  return { stt, next, events, close: () => (stt.close(), mock.close()) };
}

test('a wake phrase on its own keeps the session open for the request', async () => {
  const { stt, next, events, close } = await session(['Hey Joe.', 'open the downloads folder'], true);
  try {
    stt.append(SECOND_OF_AUDIO);
    stt.commit();
    assert.equal((await next('empty', 'final', 'rejected', 'error')).name, 'empty');
    stt.append(SECOND_OF_AUDIO);
    stt.append(SECOND_OF_AUDIO);
    stt.commit();
    assert.deepEqual(await next('final', 'empty', 'rejected', 'error'), { name: 'final', value: 'open the downloads folder' });
    assert.ok(!events.some(([name, value]) => name === 'text' && /hey joe/i.test(value)), 'the wake phrase is never shown');
    assert.equal(events.filter(([name]) => name === 'verified').length, 1, 'the wake phrase is confirmed once');
    assert.equal(events[0][0], 'verified', 'and before anything is shown');
    assert.equal(stt.seconds(), 3, 'the audio sent is counted for the cost');
  } finally {
    await close();
  }
});

test('speech without the wake phrase is rejected as a false wake-up', async () => {
  const { stt, next, events, close } = await session(['so anyway I told him we should leave early'], true);
  try {
    stt.append(SECOND_OF_AUDIO);
    stt.commit();
    assert.equal((await next('rejected', 'final', 'empty', 'error')).name, 'rejected');
    assert.deepEqual(events.map(([name]) => name), ['rejected'], 'nothing else is reported for a false wake-up');
  } finally {
    await close();
  }
});

test('a manual wake-up needs no wake phrase', async () => {
  const { stt, next, close } = await session(['what is on my calendar'], false);
  try {
    stt.append(SECOND_OF_AUDIO);
    stt.commit();
    assert.deepEqual(await next('final', 'rejected', 'empty', 'error'), { name: 'final', value: 'what is on my calendar' });
  } finally {
    await close();
  }
});
