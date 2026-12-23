'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Brain } = require('../../src/main/brain');
const { inputOptions, submittedInput } = require('../../src/main/user-input');

const file = (name, text) => ({ file: { name, data: new TextEncoder().encode(text).buffer } });

test('pasted text keeps its formatting and must fit the field', () => {
  const options = inputOptions('text', false);
  assert.deepEqual(JSON.parse(submittedInput(options, { text: '  hello\nworld\n' })), { text: '  hello\nworld\n' });
  assert.throws(() => submittedInput(options, { text: ' ' }), /paste some text/);
  assert.throws(() => submittedInput(options, { text: 'x'.repeat(options.textLimit + 1) }), /at most/);
});

test('file submissions use UTF-8 by default and rich inputs on the Responses API', () => {
  const textOptions = inputOptions('file', false);
  const richOptions = inputOptions('file', true);
  assert.deepEqual(JSON.parse(submittedInput(textOptions, file('private/folder/report.csv', 'city\nZürich'))), {
    filename: 'report.csv', text: 'city\nZürich',
  });
  const binary = { file: { name: 'page.PDF', data: Uint8Array.of(0, 255, 128).buffer } };
  assert.throws(() => submittedInput(textOptions, binary), /unsupported/);
  assert.deepEqual(submittedInput(richOptions, binary), [
    { type: 'input_file', filename: 'page.PDF', file_data: 'data:application/pdf;base64,AP+A' },
  ]);
  assert.throws(() => submittedInput(richOptions, file('report.csv', 'x'.repeat(textOptions.textFileLimit + 1))), /96 KB/);
});

test('chat providers receive the submitted text as the matching tool result', async () => {
  const brain = Object.create(Brain.prototype);
  let messages;
  brain.respondChat = async (_target, transcript) => {
    messages = transcript;
    if (transcript.at(-1).role === 'tool') return { text: '{"speech":"Thanks."}', calls: [] };
    return {
      text: '',
      calls: [{ id: 'paste', name: 'request_user_input', arguments: '{"kind":"text","prompt":"Paste the notes."}' }],
    };
  };
  const reply = await brain.converseChat({}, { instructions: '', input: [{ role: 'user', content: 'Use my notes' }] }, {
    requestInput(options) {
      assert.equal(options.prompt, 'Paste the notes.');
      assert.equal(options.kind, 'text');
      return submittedInput(options, { text: 'one\ntwo' });
    },
  }, new AbortController().signal, []);
  assert.equal(reply.reply.speech, 'Thanks.');
  assert.deepEqual(messages.at(-1), { role: 'tool', tool_call_id: 'paste', content: '{"text":"one\\ntwo"}' });
});
