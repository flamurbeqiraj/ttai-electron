'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { splitWake, extractSpeech } = require('../../src/main/text');
const { createStderrDecoder } = require('../../src/main/shell');

test('splitWake removes the wake phrase and keeps the request', () => {
  assert.deepEqual(splitWake('Hey Joe, what time is it?', 'hey joe'), { found: true, rest: 'What time is it?' });
  assert.deepEqual(splitWake('Hey Joe.', 'hey joe'), { found: true, rest: '' });
});

test('splitWake tolerates how speech recognition spells the phrase', () => {
  for (const heard of ['Hey, Jo. Open notepad', 'Hey Joel, open notepad', 'HeyJoe open notepad', 'Joe, open notepad']) {
    assert.deepEqual(splitWake(heard, 'hey joe'), { found: true, rest: 'Open notepad' }, heard);
  }
});

test('splitWake finds the phrase after a few unrelated leading words', () => {
  assert.deepEqual(splitWake('and then later. Hey Joe, dim the screen', 'hey joe'), { found: true, rest: 'Dim the screen' });
});

test('splitWake does not accept other speech as the wake phrase', () => {
  for (const heard of ['Hey John, are you coming?', 'Hey you, come over here', 'Turn the lights off please', 'Hey show me that']) {
    assert.equal(splitWake(heard, 'hey joe').found, false, heard);
  }
});

test('extractSpeech returns the speech only once its string is complete', () => {
  assert.equal(extractSpeech('{"speech":"Hello the'), null);
  assert.equal(extractSpeech('{"speech":"She said \\"hi\\""'), 'She said "hi"');
  assert.equal(extractSpeech('{ "speech": "Done.\\nSee the screen.", "visual": {"type":"ht'), 'Done.\nSee the screen.');
  assert.equal(extractSpeech('{"visual":{"type":"none"}'), null);
});

test('PowerShell CLIXML error output is decoded even when split across chunks', () => {
  const xml =
    'native line\r\n#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">' +
    '<S S="Error">Get-Item : Cannot find path \'C:\\x\' &lt;here&gt;_x000D__x000A_</S><S S="Warning">careful &amp; slow_x000D__x000A_</S></Objs>';
  for (const size of [1, 7, xml.length]) {
    let out = '';
    const decoder = createStderrDecoder((text) => (out += text));
    for (let i = 0; i < xml.length; i += size) decoder.write(xml.slice(i, i + size));
    decoder.end();
    assert.equal(out, "native line\r\nGet-Item : Cannot find path 'C:\\x' <here>\r\ncareful & slow\r\n", `chunk size ${size}`);
  }
});

const { checkName } = require('../../src/main/text');
const { tarEntry, symbolTable } = require('../../src/main/vocab');
const { exportName, standaloneHtml } = require('../../src/main/visual');
const { parseReply } = require('../../src/main/brain');

test('checkName turns a name into the wake phrase', () => {
  const known = new Set(['nova', 'blue', 'fox', 'mcqueen']);
  assert.deepEqual(checkName('  nova ', known), { ok: true, name: 'Nova', wakePhrase: 'hey nova', checked: true });
  assert.deepEqual(checkName('blue fox', known), { ok: true, name: 'Blue Fox', wakePhrase: 'hey blue fox', checked: true });
  // Capitals the user typed are kept; without a word list nothing is checked.
  assert.deepEqual(checkName('McQueen', known), { ok: true, name: 'McQueen', wakePhrase: 'hey mcqueen', checked: true });
  assert.equal(checkName('Zxqv', null).checked, false);
});

test('checkName refuses what the wake-word listener could not hear or already listens for', () => {
  const known = new Set(['nova', 'hey', 'cancel']);
  assert.match(checkName('Zxqv', known).message, /does not know “zxqv”/);
  for (const name of ['', '   ', 'R2D2', 'a', 'nova!', 'one two three four', 'x'.repeat(31), 'hey nova', 'cancel']) {
    assert.equal(checkName(name, known).ok, false, name);
  }
});

test('the wake-word vocabulary is read out of the model archive', () => {
  const text = (value) => Buffer.concat([Buffer.from(Int32Array.of(value.length).buffer), Buffer.from(value)]);
  const key = (value) => Buffer.from(BigInt64Array.of(BigInt(value)).buffer);
  const table = Buffer.concat([Buffer.from(Int32Array.of(2125658996).buffer), text('words.txt'), key(3), key(3), text('<eps>'), key(0), text('Joe'), key(1), text('nova'), key(2)]);
  const fst = Buffer.concat([Buffer.from('header bytes'), table, Buffer.from('arcs')]);
  assert.deepEqual([...symbolTable(fst)], ['<eps>', 'joe', 'nova']);

  const header = Buffer.alloc(512);
  header.write('model/graph/Gr.fst');
  header.write(fst.length.toString(8).padStart(11, '0'), 124);
  const tar = Buffer.concat([header, fst, Buffer.alloc(512 - (fst.length % 512)), Buffer.alloc(1024)]);
  assert.deepEqual(tarEntry(tar, 'graph/Gr.fst'), fst);
  assert.equal(tarEntry(tar, 'graph/missing'), null);
});

test('a saved visual gets a safe file name and a page of its own', () => {
  assert.equal(exportName('Sales: Q1/Q2 <b>', Date.UTC(2026, 0, 2, 3, 4), 'html'), 'Sales Q1 Q2 b 2026-01-02-03-04.html');
  assert.equal(exportName('', Date.UTC(2026, 0, 2, 3, 4), 'png'), 'visual 2026-01-02-03-04.png');
  assert.match(standaloneHtml('<p>hi</p>', 'T'), /<style>html \{ background: #04050a; \}<\/style><\/head><body><p>hi<\/p>/);
});

test('a reply can ask for its visual to be saved, to a known folder only', () => {
  const reply = (save_to) => parseReply(JSON.stringify({ speech: 'ok', visual: { type: 'keep', title: '', html: '', image_prompt: '', save_to }, memory: { save: [], forget: [] } }));
  assert.equal(reply('desktop').visual.save_to, 'desktop');
  assert.equal(reply('C:\\Windows').visual.save_to, '');
  assert.equal(parseReply('just words').visual.save_to, '');
});
