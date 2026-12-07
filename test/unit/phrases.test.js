'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { matchDismiss, matchApproval, phraseKey } = require('../../src/main/text');
const { Phrases, readPresets } = require('../../src/main/phrases');

const presets = readPresets(path.join(__dirname, '..', '..', 'assets', 'phrases.json'));
const offline = { seedPhrases: async () => false, phrases: async () => null, addPhrase: async () => false };
const book = () => new Phrases(presets, offline);
const sets = (phrases = book()) => ({ confirm: phrases.set('confirm'), cancel: phrases.set('cancel') });
const approval = (text) => matchApproval(text, 'hey joe', sets()).intent;

test('the presets cover all three kinds and are stored without punctuation', () => {
  for (const kind of ['dismiss', 'confirm', 'cancel']) assert.ok(presets.filter((entry) => entry.kind === kind).length > 20, kind);
  assert.ok(presets.every((entry) => entry.text === phraseKey(entry.text)));
  assert.ok(book().set('cancel').has('dont do it'));
});

test('a request that only takes the wake-up back is a dismissal', () => {
  const dismiss = book().set('dismiss');
  for (const text of ['Nothing.', 'Never mind!', 'cancel', 'Oh, nothing, Joe.', 'Sorry, never mind', 'No, nothing.', 'Forget it please']) {
    assert.equal(matchDismiss(text, 'hey joe', dismiss), true, text);
  }
  for (const text of ['Cancel my three o\'clock meeting', 'Nothing compares to you, play it', 'Stop the music', 'What is nothing?', '', 'Joe']) {
    assert.equal(matchDismiss(text, 'hey joe', dismiss), false, text);
  }
});

test('a command is allowed by voice only with the name and a confirm phrase', () => {
  for (const text of ['Joe, confirm.', 'Joe confirm', 'Hey Joe, go ahead', 'Continue, Joe.', 'Joe accept', 'joe execute', 'Joel, continue', 'Joe, yes please', 'and then we... Joe, do it', 'okay continue Joe']) {
    assert.equal(approval(text), 'confirm', text);
  }
  // No name, or more than the phrase: not an answer.
  for (const text of ['confirm', 'continue', 'yes go ahead', 'Joe, go to the store', 'Joe, run it again tomorrow', 'Joe, can you confirm that the file exists', 'I told Joe to continue working on it']) {
    assert.notEqual(approval(text), 'confirm', text);
  }
});

test('a command is denied by voice, and denying wins', () => {
  for (const text of ['Joe, cancel.', 'Joe cancel', 'Cancel, Joe', 'Joe, no', "Joe, don't do it", 'Hey Joe stop', "Joe, don't confirm", 'Joe, no, wait, what is that']) {
    assert.equal(approval(text), 'cancel', text);
  }
  assert.equal(approval('cancel'), null);
});

test('a short unknown phrase said with the name is offered for learning', () => {
  assert.deepEqual(matchApproval('Joe, sounds good.', 'hey joe', sets()), { intent: null, named: true, candidate: 'sounds good' });
  assert.deepEqual(matchApproval('Fire away, Joe', 'hey joe', sets()), { intent: null, named: true, candidate: 'fire away' });
  assert.equal(matchApproval('Joe, could you first tell me what that command will actually do', 'hey joe', sets()).candidate, null);
  assert.deepEqual(matchApproval('what a nice day', 'hey joe', sets()), { intent: null, named: false, candidate: null });
});

test('learned phrases are used at once and kept for the database', async () => {
  const phrases = book();
  assert.equal(await phrases.learn('confirm', 'Sounds good!'), true);
  assert.equal(matchApproval('Joe, sounds good', 'hey joe', sets(phrases)).intent, 'confirm');
  assert.equal(await phrases.learn('confirm', 'sounds good'), false, 'already known');
  assert.equal(await phrases.learn('cancel', 'sounds good'), false, 'cannot mean both');
  assert.equal(await phrases.learn('confirm', 'one two three four five six seven'), false, 'too long');
  assert.deepEqual(phrases.unsaved, [{ kind: 'confirm', text: 'sounds good' }]);
});

test('the table in the database decides: learned rows are added, disabled rows are off', async () => {
  const rows = [
    { kind: 'confirm', text: 'confirm' },
    { kind: 'confirm', text: 'engage' },
    { kind: 'confirm', text: 'go', disabled: true },
    { kind: 'dismiss', text: 'nothing' },
  ];
  let seeded = null;
  const phrases = new Phrases(presets, { seedPhrases: async (list) => (seeded = list), phrases: async () => rows, addPhrase: async () => true });
  await phrases.load();
  assert.equal(seeded.length, presets.length);
  assert.equal(matchApproval('Joe, engage', 'hey joe', sets(phrases)).intent, 'confirm');
  assert.equal(matchApproval('Joe, go', 'hey joe', sets(phrases)).intent, null);
});

test('"confirm all" allows the rest of the request, and is told apart from a single confirm', () => {
  const all = (text) => matchApproval(text, 'hey joe', { ...sets(), confirm_all: book().set('confirm_all') }).intent;
  for (const text of ['Joe, confirm all.', 'Joe confirm everything', 'Hey Joe, yes to all', 'Allow all, Joe', 'Joe, run them all please', 'Nova... Joe, accept all']) {
    assert.equal(all(text), 'confirm_all', text);
  }
  assert.equal(all('Joe, confirm'), 'confirm');
  assert.equal(all('Joe, yes'), 'confirm');
  // Denying still wins, and more than the phrase is not an answer.
  assert.equal(all("Joe, don't confirm all"), 'cancel');
  assert.equal(all('Joe, cancel all'), 'cancel');
  assert.equal(all('Joe, confirm all the meetings for tomorrow'), null);
  assert.equal(all('confirm all'), null, 'the name is needed');
  // Without the list (older callers) the phrase is simply unknown.
  assert.equal(approval('Joe, confirm all'), null);
});

test('one phrase cannot mean both one command and all of them', async () => {
  const phrases = book();
  assert.equal(await phrases.learn('confirm_all', 'the whole lot'), true);
  assert.equal(await phrases.learn('confirm', 'the whole lot'), false);
  assert.equal(await phrases.learn('confirm_all', 'go ahead'), false, 'already a single confirm');
  assert.equal(await phrases.learn('confirm_all', 'cancel'), false);
});
