'use strict';
// Electron entry used only by the end-to-end test: starts the real app with a
// throw-away profile and a fake microphone, then drives and inspects the UI.

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const DIR = process.env.JOE_E2E_DIR;
const KEY = process.env.JOE_E2E_KEY;
const SHOTS = path.join(DIR, 'shots');

app.setPath('userData', path.join(DIR, 'user'));
// "Save it to the desktop" must not write to the real one.
fs.mkdirSync(path.join(DIR, 'desktop'), { recursive: true });
app.setPath('desktop', path.join(DIR, 'desktop'));
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-file-for-fake-audio-capture', process.env.JOE_E2E_WAV);
app.commandLine.appendSwitch('mute-audio');

// The Windows check (Hello PIN / password) cannot be answered by a test, so its
// answer is scripted: refused until the test "is" the user.
let verified = false;
require('../../src/main/verify').verifyUser = async () => (verified ? { ok: true } : { ok: false, reason: 'canceled' });

require('../../src/main/main.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const log = (...parts) => console.log('[e2e]', ...parts);

function check(label, ok, detail = '') {
  results.push({ label, ok: Boolean(ok), detail: String(detail) });
  log(ok ? 'PASS' : 'FAIL', label, detail ? `- ${detail}` : '');
}

async function run() {
  fs.mkdirSync(SHOTS, { recursive: true });
  let win;
  for (let i = 0; i < 200 && !(win = BrowserWindow.getAllWindows()[0]); i++) await sleep(50);
  if (!win) throw new Error('the app window never appeared');
  const contents = win.webContents;
  contents.on('console-message', (event) => {
    if (!event.message.includes(' -> /vosk/')) log('renderer:', event.message);
  });
  contents.on('render-process-gone', (_event, details) => log('renderer gone:', details.reason));
  if (contents.isLoading()) await new Promise((resolve) => contents.once('did-finish-load', resolve));
  for (let i = 0; i < 100 && !win.isVisible(); i++) await sleep(50);

  const js = (code) => contents.executeJavaScript(code, true);
  const waitFor = async (label, code, timeout = 20000) => {
    const started = Date.now();
    for (;;) {
      const value = await js(code);
      if (value) return value;
      if (Date.now() - started > timeout) throw new Error(`timed out waiting for: ${label}`);
      await sleep(60);
    }
  };
  // Screenshots are for humans; a failed capture must not fail the run.
  const shot = async (name) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.writeFileSync(path.join(SHOTS, `${name}.png`), (await contents.capturePage()).toPNG());
        return;
      } catch (error) {
        if (attempt === 2) log(`screenshot ${name} skipped: ${error.message}`);
        await sleep(250);
      }
    }
  };
  const press = (keyCode) => {
    contents.sendInputEvent({ type: 'keyDown', keyCode });
    contents.sendInputEvent({ type: 'keyUp', keyCode });
  };
  const enterKey = (key) =>
    js(`(() => { const input = document.getElementById('key-input'); input.value = ${JSON.stringify(key)};
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  const approvalVisible = '!document.getElementById("approval").hidden';

  await js(`(() => { window.__modes = [document.body.dataset.mode];
    new MutationObserver(() => { const m = document.body.dataset.mode; if (window.__modes.at(-1) !== m) window.__modes.push(m); })
      .observe(document.body, { attributes: true, attributeFilter: ['data-mode'] }); })()`);

  // --- first start: the assistant asks for its name ----------------------------
  const type = (id, text) =>
    js(`(() => { const input = document.getElementById(${JSON.stringify(id)}); input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  await waitFor('the welcome screen', '!document.getElementById("welcome").hidden');
  check('a first start asks what to call the assistant', /What do you want to call me\?/.test(await js('document.getElementById("welcome-title").textContent')) && (await js('document.getElementById("settings").hidden')));
  await sleep(500);
  await shot('00-welcome');
  await type('welcome-input', 'Zxqv');
  const unknown = await waitFor('the unknown name to be refused', 'document.getElementById("welcome-status").className.includes("bad") && document.getElementById("welcome-status").textContent', 30000);
  check('a name the wake-word listener cannot hear is refused', /does not know “zxqv”/.test(unknown) && (await js('!document.getElementById("welcome").hidden')), unknown);
  await type('welcome-input', 'joe');
  await waitFor('the welcome screen to close', 'document.getElementById("welcome").hidden', 30000);
  check('the name is taken and shown', (await js('document.title')) === 'Joe', await js('document.title'));

  // --- settings: the key is asked for, verified and remembered ---------------
  await waitFor('settings to open without a key', '!document.getElementById("settings").hidden');
  check('with no key yet, settings open on the AI tab', await js('!document.querySelector(\'.tab-panel[data-panel="ai"]\').hidden && document.querySelector(\'.tab-panel[data-panel="name"]\').hidden'));
  await sleep(700);
  await shot('01-settings');
  await enterKey('sk-wrong-key-0000000000000000');
  await waitFor('bad key message', 'document.getElementById("key-status").className.includes("bad")');
  check('an invalid key is rejected', true, await js('document.getElementById("key-status").textContent'));
  await enterKey(KEY);
  const saved = await waitFor('key saved', 'document.getElementById("key-status").textContent.startsWith("saved") && document.getElementById("key-status").textContent');
  check('a valid key is verified and saved', /saved and verified/.test(saved), saved);
  await waitFor('settings to close', 'document.getElementById("settings").hidden', 5000);
  check('the key is stored encrypted', fs.existsSync(path.join(DIR, 'user', 'openai.key')) && !fs.readFileSync(path.join(DIR, 'user', 'openai.key')).includes(KEY));

  // --- wake word from the (fake) microphone ------------------------------------
  await waitFor('wake word engine', 'document.getElementById("line").textContent.includes("Hey Joe")', 90000);
  await shot('02-idle');
  await waitFor('wake word to trigger listening', 'document.body.dataset.mode === "listening"', 60000);
  const live = await waitFor('live transcript', 'document.getElementById("line").dataset.kind === "transcript" && document.getElementById("line").textContent', 15000);
  check('words appear while speaking, without the wake phrase', live && !/hey joe/i.test(live), live);
  await sleep(350);
  await shot('03-listening');
  await waitFor('thinking', 'document.body.dataset.mode === "thinking"', 15000);
  await sleep(600);
  await shot('03b-thinking');

  // --- a command must be approved with Enter -----------------------------------
  await waitFor('approval prompt', approvalVisible, 30000);
  press('Enter');
  await sleep(150);
  check('Enter is ignored until the prompt is armed', await js(approvalVisible));
  const command = await js('document.getElementById("approval-command").textContent');
  check('the exact command is displayed', command === 'Get-Date -Format "yyyy-MM-dd HH:mm"', command);
  await sleep(800);
  check('the window is focused and on top for the prompt', win.isFocused() && win.isAlwaysOnTop(), `focused=${win.isFocused()} top=${win.isAlwaysOnTop()}`);
  await shot('04-approval');
  press('Enter');
  await waitFor('approval to close', `!(${approvalVisible})`, 5000);
  check('always-on-top is released after the decision', !win.isAlwaysOnTop());

  const output = await waitFor('command output', '/\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}/.test(document.getElementById("console-output").textContent) && document.getElementById("console-output").textContent', 20000);
  check('the command ran and its output was streamed to the screen', true, output.trim());
  await sleep(400);
  await shot('04b-console');

  // --- the reply: spoken text + a visual in the sandboxed frame ----------------
  await waitFor('visual frame', 'Boolean(document.querySelector("iframe.visual.in"))', 20000);
  await sleep(700);
  await shot('05-visual');
  const frame = contents.mainFrame.frames.find((child) => child.url.startsWith('app://visual/'));
  check('the visual is served into a sandboxed frame', Boolean(frame) && (await js('document.querySelector("iframe.visual").getAttribute("sandbox")')) === 'allow-scripts');
  check('scripts inside the visual run', frame && (await frame.executeJavaScript('document.getElementById("js").textContent')) === 'ok');
  check('the visual cannot reach the app bridge', frame && (await frame.executeJavaScript('typeof window.joe')) === 'undefined');
  await waitFor('speech to finish', 'document.body.dataset.mode === "idle"', 20000);
  const modes = await js('window.__modes');
  check('the UI went through listening, thinking, running and speaking', ['listening', 'thinking', 'running', 'speaking'].every((mode) => modes.includes(mode)), modes.join(' > '));
  check('the visual stays on screen afterwards', await js('document.body.dataset.focus === "content"'));
  await shot('06-after');

  // Informational: what the always-listening app costs while idle.
  app.getAppMetrics();
  await sleep(4000);
  const cpu = app.getAppMetrics().map((metric) => `${metric.type}${metric.name ? `(${metric.name})` : ''} ${metric.cpu.percentCPUUsage.toFixed(1)}%`);
  log('idle CPU per process:', cpu.join(', '));

  // --- second request: asked while closed to the tray, rejected with Esc --------
  win.close();
  await sleep(300);
  check('closing the window hides it to the tray', !win.isDestroyed() && !win.isVisible());
  await waitFor('second wake', 'document.body.dataset.mode === "listening"', 60000);
  check('the wake word is heard from the tray and brings the window back', win.isVisible());
  await waitFor('second approval prompt', approvalVisible, 30000);
  await sleep(850);
  press('Escape');
  await waitFor('approval to close', `!(${approvalVisible})`, 5000);
  await waitFor('reply without a visual', 'document.body.dataset.focus === "orb" && document.body.dataset.mode === "speaking"', 20000);
  await sleep(600);
  await shot('07-speaking');
  check('a rejected command clears the frame and Joe just speaks', await js('!document.querySelector("iframe.visual.in")'), await js('document.getElementById("line").textContent'));
  await waitFor('idle', 'document.body.dataset.mode === "idle"', 20000);

  // --- third request: Esc while thinking cancels it ------------------------------
  await waitFor('third wake', 'document.body.dataset.mode === "listening"', 60000);
  await waitFor('thinking', 'document.body.dataset.mode === "thinking"', 15000);
  await sleep(300);
  press('Escape');
  await waitFor('cancelled turn to return to idle', 'document.body.dataset.mode === "idle"', 3000);
  await sleep(2500);
  check('Esc cancels a request in progress', await js(`document.body.dataset.mode === "idle" && !(${approvalVisible})`));

  // --- fourth request: the command is allowed out loud, with a phrase Joe has to learn ---
  // What the next listening turn "hears" is scripted; the name itself comes from the recording.
  const hear = (text) =>
    fetch(`${process.env.JOE_E2E_API}/mock/transcript`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
  await waitFor('fourth wake', 'document.body.dataset.mode === "listening"', 60000);
  await waitFor('voice approval prompt', approvalVisible, 30000);
  const voiceHint = await js('document.getElementById("approval-voice").textContent');
  check('the prompt says how to answer out loud', /say “Joe, confirm”, “Joe, confirm all” or “Joe, cancel”/.test(voiceHint), voiceHint);
  await hear('Joe, sounds good.');
  await waitFor('the spoken answer to close the prompt', `!(${approvalVisible})`, 60000);
  const learned = await js('document.getElementById("toast").textContent');
  check('an unknown phrase is put to the model and learned', /learned “sounds good” = confirm/.test(learned), learned);
  await waitFor('command output after the spoken answer', '/\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}/.test(document.getElementById("console-output").textContent)', 20000);
  check('a spoken answer allows the command', true);
  await waitFor('speech', 'document.body.dataset.mode === "speaking"', 20000);
  await waitFor('idle', 'document.body.dataset.mode === "idle"', 20000);
  await sleep(300);
  const cost = await js('document.getElementById("cost").textContent');
  check('the cost of the request is shown', /^≈ \$0\.\d{3,4} · [\d.]+k? in · [\d.]+k? out$/.test(cost), cost);
  await shot('07b-cost');

  // --- "never mind" after the wake word: dropped without asking a model -----------
  await hear('Hey Joe, never mind.');
  await waitFor('fifth wake', 'document.body.dataset.mode === "listening"', 60000);
  await waitFor('the request to be dropped', 'document.getElementById("toast").textContent.includes("nothing sent") && document.body.dataset.mode === "idle"', 15000);
  await sleep(2000);
  check('"never mind" ends the request without a turn', await js(`document.body.dataset.mode === "idle" && !(${approvalVisible})`));

  // --- a picture, saved to the desktop because the request said so -----------------
  await hear('Hey Joe, draw a picture of a cat and save it to the desktop.');
  await waitFor('picture wake', 'document.body.dataset.mode === "listening"', 60000);
  const savedToast = await waitFor('the picture to be saved', 'document.getElementById("toast").textContent.startsWith("saved to") && document.getElementById("toast").textContent', 40000);
  const onDesktop = fs.readdirSync(path.join(DIR, 'desktop'));
  check('"save it to the desktop" writes the picture there', /^saved to Desktop · A cat .*\.png$/.test(savedToast) && onDesktop.length === 1 && /^A cat .*\.png$/.test(onDesktop[0]), `${savedToast} | ${onDesktop.join()}`);
  await waitFor('picture frame', 'Boolean(document.querySelector("iframe.visual.in"))', 20000);
  await waitFor('idle', 'document.body.dataset.mode === "idle"', 20000);
  check('a visual on the display comes with a save button', await js('!document.getElementById("save-visual").hidden'));
  await sleep(300);
  await shot('07c-picture');

  // --- history: nothing is handed out without the Windows check -------------------
  check('there is a history button next to settings', await js('Boolean(document.getElementById("history-button")) && document.getElementById("history").hidden'));
  const locked = await js('Promise.all([window.joe.historyList(0), window.joe.historyPreview("ram:1"), window.joe.historyDownload("ram:1")])');
  check('the history is locked until Windows has verified the user', locked.every((answer) => answer.ok === false) && !locked[0].messages, JSON.stringify(locked));

  const closedSettings = await js('Promise.all([window.joe.getSettings(), window.joe.memoryList(), window.joe.setName("Nova"), window.joe.setKey("sk-another-key-0000000000000000")])');
  check('settings, memories, name and key are locked until Windows has verified the user', closedSettings[0] === null && closedSettings.slice(1).every((answer) => answer.ok === false), JSON.stringify(closedSettings));
  await js('document.getElementById("gear").click()');
  await waitFor('the refusal', 'document.getElementById("toast").textContent.includes("cancelled")', 5000);
  check('the settings panel stays closed when the Windows check is refused', await js('document.getElementById("settings").hidden'));

  // From here on the Windows check passes.
  verified = true;
  await js('document.getElementById("history-button").click()');
  await waitFor('history rows', 'document.querySelectorAll("#history-rows .h-visual").length >= 2', 10000);
  const pictureRow = '[...document.querySelectorAll("#history-rows .h-visual")].at(-1)';
  check('a generated picture is listed in the history with preview and download', /^picture · A cat/.test(await js(`${pictureRow}.querySelector(".title").textContent`)) && (await js(`[...${pictureRow}.querySelectorAll("button")].map((b) => b.textContent).join()`)) === 'preview,download');
  await js(`${pictureRow}.querySelector("button").click()`);
  await waitFor('the picture preview', '!document.getElementById("history-preview").hidden && Boolean(document.querySelector("#history-frame iframe"))', 10000);
  await sleep(600);
  const previews = contents.mainFrame.frames.filter((child) => child.url.startsWith('app://visual/'));
  check('the stored picture is shown again', (await js('document.getElementById("history-preview-title").textContent')) === 'A cat' && (await previews.at(-1).executeJavaScript('document.querySelector("img").src.startsWith("data:image/png;base64,")')));
  await shot('07d-history-picture');
  press('Escape');
  await waitFor('Esc to leave the preview', 'document.getElementById("history-preview").hidden && !document.getElementById("history").hidden', 3000);
  press('Escape');
  await waitFor('history to close', 'document.getElementById("history").hidden', 3000);

  // --- settings: masked key, model dropdowns, provider switch -------------------
  const rows = 'document.querySelectorAll("#model-rows .model-pick").length';
  const names = '[...document.querySelectorAll("#model-rows .model-pick .name")].map((n) => n.textContent)';
  const options = '[...document.querySelectorAll("#model-list .opt .id")].map((n) => n.textContent)';
  const openPicker = async (role) => {
    await js(`document.querySelector('.model-pick[data-role="${role}"]').click()`);
    await waitFor('model menu', '!document.getElementById("model-menu").hidden');
  };
  const searchFor = (text) => js(`(() => { const s = document.getElementById("model-search"); s.value = ${JSON.stringify(text)}; s.dispatchEvent(new Event("input")); })()`);
  const pick = (id) => js(`[...document.querySelectorAll("#model-list .opt")].find((n) => n.querySelector(".id").textContent === ${JSON.stringify(id)}).click()`);

  await js('document.getElementById("gear").click()');
  await waitFor('model dropdowns', `${rows} === 6`);
  check('settings open on the name tab, showing the name', (await js('document.getElementById("name-input").value')) === 'Joe' && /say “Hey Joe”/.test(await js('document.getElementById("name-status").textContent')));

  // Memories: listed, added, corrected and deleted by hand.
  const tab = (name) => js(`document.querySelector('#settings-tabs [data-tab="${name}"]').click()`);
  const memoryTexts = '[...document.querySelectorAll("#memory-list .memory p")].map((n) => n.textContent)';
  await tab('memory');
  await waitFor('the memory list', 'document.getElementById("memory-status").textContent !== ""', 10000);
  if (/offline/.test(await js('document.getElementById("memory-status").textContent'))) {
    log('memory checks skipped: MongoDB is not available');
  } else {
    check('settings list what the assistant remembers', (await js(memoryTexts)).join() === 'The user likes to ask for the current time by voice.', (await js(memoryTexts)).join(' | '));
    await js('(() => { document.getElementById("memory-new").value = "The user owns a cat called Miso."; document.getElementById("memory-add-button").click(); })()');
    await waitFor('the added memory', `${memoryTexts}.length === 2`, 10000);
    await js('[...document.querySelectorAll("#memory-list .memory")].find((n) => n.textContent.includes("Miso")).querySelectorAll("button")[0].click()');
    await js(`(() => { const area = document.querySelector("#memory-list .memory textarea"); area.value = "The user owns a dog called Miso.";
      area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
    await waitFor('the corrected memory', `${memoryTexts}.includes("The user owns a dog called Miso.")`, 10000);
    check('a memory can be added and corrected', (await js(memoryTexts)).length === 2);
    await sleep(300);
    await shot('07e-memories');
    const removeButton = '[...document.querySelectorAll("#memory-list .memory")].find((n) => n.textContent.includes("Miso")).querySelectorAll("button")[1]';
    await js(`${removeButton}.click()`);
    check('deleting a memory asks first', (await js(`${removeButton}.textContent`)) === 'really delete?' && (await js(memoryTexts)).length === 2);
    await js(`${removeButton}.click()`);
    await waitFor('the memory to be deleted', `${memoryTexts}.length === 1`, 10000);
    check('a memory can be deleted', true);
  }
  await tab('ai');
  const shownKey = await js('document.getElementById("key-input").value');
  check('settings show the stored key as stars', /^sk-\*{8,}0000$/.test(shownKey) && shownKey !== KEY, shownKey);
  check('the reveal button is offered for a stored key', await js('!document.getElementById("key-reveal").hidden'));
  check('there is a dropdown for every model in use', (await js(names)).join() === 'gpt-6.2-sol,gpt-6-luna,gpt-live-transcribe,gpt-realtime-2.1-mini,text-embedding-3-small,gpt-image-2.6-flare', (await js(names)).join());

  await openPicker('router');
  await sleep(300);
  await shot('08-model-menu');
  const groups = await js('[...document.querySelectorAll("#model-list .group")].map((n) => n.textContent)');
  check('the dropdown has suggestions above a divider and all models below', groups.length === 2 && /Suggested/.test(groups[0]) && /All models/.test(groups[1]) && (await js('document.querySelectorAll("#model-list .divider").length')) === 1, groups.join(' | '));
  const listed = await js(options);
  check('suggestions fit the task and the full list is sorted by version', listed[0] === 'gpt-6-luna' && listed.slice(-6).join() === 'text-embedding-3-small,gpt-realtime-2.1-mini,gpt-live-transcribe,gpt-image-2.6-flare,gpt-6.2-sol,gpt-6-luna', listed.join());
  await searchFor('sol');
  check('typing filters the list', (await js(options)).every((id) => id.includes('sol')) && (await js(options)).length >= 1, (await js(options)).join());
  press('Escape');
  await waitFor('Esc to close only the dropdown', 'document.getElementById("model-menu").hidden && !document.getElementById("settings").hidden', 3000);
  await openPicker('router');
  await pick('gpt-6.2-sol');
  await waitFor('the picked model to show', `${names}[1] === "gpt-6.2-sol"`);
  await openPicker('router');
  await pick('gpt-6-luna');
  await waitFor('the model to change back', `${names}[1] === "gpt-6-luna"`);
  check('a picked model is applied', true);

  await js('[...document.querySelectorAll("#provider-switch button")].find((b) => b.textContent === "LM Studio").click()');
  await waitFor('LM Studio to be selected', 'document.getElementById("provider-status").textContent.includes("LM Studio is not running")');
  const borrowed = await js('[...document.querySelectorAll("#model-rows small.borrowed")].map((n) => n.parentNode.firstChild.textContent)');
  check('tasks a local server cannot do stay on OpenAI and say so', borrowed.join() === 'Listening,Pictures', borrowed.join());
  await openPicker('main');
  check('suggested local models are listed even when nothing is downloaded', (await js(options)).length >= 3 && (await js('document.querySelectorAll("#model-list .opt.missing").length')) >= 3, (await js(options)).join());
  press('Escape');

  await js('[...document.querySelectorAll("#provider-switch button")].find((b) => b.textContent === "Ollama").click()');
  await waitFor('Ollama to be online', 'document.getElementById("provider-status").textContent.includes("Ollama is running")');
  await openPicker('main');
  await sleep(300);
  await shot('09-ollama-menu');
  const ollama = await js(options);
  check('downloaded local models are listed newest first under the suggestions', ollama.slice(-3).join() === 'qwen3:8b,nomic-embed-text:latest,old-model:1b', ollama.join());
  await pick('qwen3:8b');
  await waitFor('the local model to show', `${names}[0] === "qwen3:8b"`);
  await shot('10-settings-ollama');
  press('Escape');
  await waitFor('settings to close', 'document.getElementById("settings").hidden', 3000);
  check('the key leaves the page when settings close', (await js('document.getElementById("key-input").value')) === '');

  // --- sixth request: answered by the local server ------------------------------
  await waitFor('sixth wake', 'document.body.dataset.mode === "listening"', 60000);
  await waitFor('local approval prompt', approvalVisible, 40000);
  await sleep(850);
  press('Enter');
  await waitFor('local visual frame', 'Boolean(document.querySelector("iframe.visual.in"))', 20000);
  await waitFor('local speech', 'document.body.dataset.mode === "speaking"', 20000);
  check('a local model answers with a command, a visual and speech', /current time is on screen/.test(await js('document.getElementById("line").textContent')), await js('document.getElementById("line").textContent'));
  await waitFor('idle', 'document.body.dataset.mode === "idle"', 20000);

  // --- input fields are driven by the same request, through the real preload and IPC ---
  await js('document.getElementById("gear").click()');
  await waitFor('settings for input tests', '!document.getElementById("settings").hidden');
  await tab('ai');
  await js('[...document.querySelectorAll("#provider-switch button")].find((b) => b.textContent === "OpenAI").click()');
  await waitFor('OpenAI model rows', `${names}[0] === "gpt-6.2-sol"`);
  press('Escape');
  await waitFor('settings close for input tests', 'document.getElementById("settings").hidden');
  const inputOpen = 'document.getElementById("user-input").open';
  const askForInput = async () => {
    await hear('I want to paste my notes.');
    await js('document.getElementById("orb-wrap").click()');
    await waitFor('paste field', `${inputOpen} && !document.getElementById("input-text").hidden`, 30000);
  };
  await askForInput();
  check('a request for pasted text opens a focused multiline field', await js('document.activeElement.id === "input-text" && document.getElementById("input-send").disabled'));
  await type('input-text', 'first line\nsecond line');
  await js('document.getElementById("input-send").click()');
  await waitFor('file picker in the same turn', `${inputOpen} && !document.getElementById("input-file").hidden`);
  await js(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['name,value\\nalpha,7'], 'sample.csv', { type: 'text/csv' }));
    const input = document.getElementById('input-file');
    input.files = transfer.files;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('input-send').click();
  })()`);
  await waitFor('answer using the submitted file', `!${inputOpen} && document.getElementById("line").textContent.includes("I received your notes and CSV.")`);
  await waitFor('idle before testing cancellation', 'document.body.dataset.mode === "idle"');
  await askForInput();
  await type('input-text', 'unsent draft');
  press('Escape');
  await waitFor('Esc cancels input', `!${inputOpen} && document.body.dataset.mode === "idle"`);
  check('cancelling input clears the draft', await js('document.getElementById("input-text").value === ""'));
  await js('document.getElementById("gear").click()');
  await waitFor('settings to restore Ollama', '!document.getElementById("settings").hidden');
  await tab('ai');
  await js('[...document.querySelectorAll("#provider-switch button")].find((b) => b.textContent === "Ollama").click()');
  await waitFor('Ollama restored', 'document.getElementById("provider-status").textContent.includes("Ollama is running")');
  press('Escape');
  await waitFor('settings closed again', 'document.getElementById("settings").hidden');

  // --- another name: the wake phrase follows it -----------------------------------
  await js('document.getElementById("gear").click()');
  await waitFor('settings', '!document.getElementById("settings").hidden', 5000);
  await type('name-input', 'nova');
  const renamed = await waitFor('the new name', 'document.getElementById("name-status").className.includes("ok") && document.getElementById("name-status").textContent', 30000);
  check('the assistant can be renamed in settings', /say “Hey Nova”/.test(renamed) && (await js('document.title')) === 'Nova', renamed);
  await sleep(300);
  await shot('11-renamed');
  press('Escape');
  await waitFor('settings to close', 'document.getElementById("settings").hidden', 3000);
  await sleep(1500);
  check('the wake-word listener keeps running under the new name', await js('document.body.dataset.mode === "idle"'));
}

app.whenReady().then(async () => {
  let failure = null;
  try {
    await run();
  } catch (error) {
    failure = error;
    log('ERROR', error.stack || error.message);
  }
  fs.writeFileSync(path.join(DIR, 'result.json'), JSON.stringify({ results, error: failure ? failure.message : null }, null, 2));
  app.exit(failure || results.some((result) => !result.ok) ? 1 : 0);
});
