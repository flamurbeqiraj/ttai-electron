'use strict';
// End-to-end test: runs the real app against a local mock of the OpenAI API,
// with a synthesized "Hey Joe, what time is it?" recording as the microphone.
//   npm run test:e2e            (set JOE_E2E_KEEP=1 to keep screenshots)
// Uses a throw-away profile and database; your settings and data are untouched.

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { MongoClient } = require('mongodb');
const { startMock, startLocalMock } = require('./mock-openai');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function synthesize(wav) {
  const script = `
Add-Type -AssemblyName System.Speech
$voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(48000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$voice.SetOutputToWaveFile('${wav.replace(/'/g, "''")}', $format)
$prompt = New-Object System.Speech.Synthesis.PromptBuilder
$prompt.AppendBreak([TimeSpan]::FromSeconds(3))
$prompt.AppendText('Hey Joe, what time is it?')
$prompt.AppendBreak([TimeSpan]::FromSeconds(15))
$voice.Speak($prompt)
$voice.Dispose()`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  if (result.status !== 0 || !fs.existsSync(wav)) throw new Error(`speech synthesis failed: ${result.stderr || result.stdout}`);
}

function canConnect(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.setTimeout(800);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(false));
  });
}

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function findMongod() {
  if (process.env.MONGOD_PATH) return process.env.MONGOD_PATH;
  const base = 'C:\\Program Files\\MongoDB\\Server';
  if (!fs.existsSync(base)) return null;
  const versions = fs.readdirSync(base).sort((a, b) => parseFloat(b) - parseFloat(a));
  for (const version of versions) {
    const exe = path.join(base, version, 'bin', 'mongod.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

/** Uses a running local MongoDB, or starts a private temporary one. */
async function startMongo(dir) {
  if (await canConnect(27017)) return { uri: 'mongodb://127.0.0.1:27017', stop: async () => {} };
  const exe = findMongod();
  if (!exe) return null;
  const port = await freePort();
  const dbpath = path.join(dir, 'mongo');
  fs.mkdirSync(dbpath, { recursive: true });
  const child = spawn(exe, ['--dbpath', dbpath, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    if (await canConnect(port)) {
      return {
        uri: `mongodb://127.0.0.1:${port}`,
        stop: () =>
          new Promise((resolve) => {
            child.once('exit', resolve);
            child.kill();
          }),
      };
    }
    await sleep(200);
  }
  child.kill();
  return null;
}

async function main() {
  if (process.platform !== 'win32') throw new Error('this test uses Windows speech synthesis and PowerShell');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'joe-e2e-'));
  const wav = path.join(dir, 'hey-joe.wav');
  synthesize(wav);

  const mock = await startMock();
  const local = await startLocalMock();
  const mongo = await startMongo(dir);
  if (!mongo) console.warn('[e2e] MongoDB is not available - storage checks are skipped');
  const dbName = `joe_e2e_${Date.now()}`;
  fs.mkdirSync(path.join(dir, 'user'), { recursive: true });
  // The voice is a model on the mock server, not the built-in one (which would download 90 MB),
  // and GitHub is not asked for a newer version: the test stays on this PC.
  fs.writeFileSync(
    path.join(dir, 'user', 'config.json'),
    JSON.stringify({ apiBaseUrl: `http://127.0.0.1:${mock.port}/v1`, local: { ollama: { baseUrl: `http://127.0.0.1:${local.port}/v1`, models: { tts: 'phonon' } }, lmstudio: { models: { tts: 'server-voice' } } }, updateCheck: false, mongoUri: mongo ? mongo.uri : 'mongodb://127.0.0.1:9', mongoDb: dbName, idleHideSec: 0 }),
  );

  const env = { ...process.env, JOE_E2E_DIR: dir, JOE_E2E_WAV: wav, JOE_E2E_KEY: mock.key, JOE_E2E_API: `http://127.0.0.1:${mock.port}/v1` };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), [path.join(__dirname, 'driver.js')], { env, stdio: 'inherit' });
  const code = await new Promise((resolve) => child.once('exit', resolve));

  const failures = [];
  const expect = (label, ok, detail = '') => {
    console.log('[e2e]', ok ? 'PASS' : 'FAIL', label, detail ? `- ${detail}` : '');
    if (!ok) failures.push(label);
  };
  const result = fs.existsSync(path.join(dir, 'result.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')) : null;
  if (!result) failures.push('the app did not report results');
  else {
    if (result.error) failures.push(result.error);
    failures.push(...result.results.filter((entry) => !entry.ok).map((entry) => entry.label));
  }

  // What the app asked the "model" for.
  const routed = mock.calls.responses.filter((body) => body.text?.format?.name === 'route');
  const mains = mock.calls.responses.filter((body) => body.text?.format?.name === 'assistant_reply');
  const text = (body) => JSON.stringify(body.input);
  const intents = mock.calls.responses.filter((body) => body.text?.format?.name === 'approval_intent');
  expect('every OpenAI request is routed first, except the one taken back with "never mind"', routed.length === 7, `${routed.length} routing calls`);
  expect('only the unknown spoken answer is put to the model', intents.length === 1 && /sounds good/.test(text(intents[0])), `${intents.length} calls`);
  expect('main requests offer commands, input fields, and a strict reply schema', mains.length === 12 && mains.every((body) => ['run_command', 'request_user_input'].every((name) => body.tools.some((tool) => tool.name === name)) && body.text.format.strict), `${mains.length} main calls`);
  expect('web search is only offered when the router asks for it', mains.every((body) => !body.tools.some((tool) => tool.type === 'web_search')));
  expect('command results continue the same response chain', Boolean(mains[1]?.previous_response_id) && /function_call_output/.test(text(mains[1] || {})));
  expect('memory saved in the first request is recalled in the second', /likes to ask for the current time/.test(text(mains[2] || {})), mains[2] ? '' : 'no second request');
  expect('earlier turns are sent as history', /Here you go, the current time is on screen/.test(text(mains[2] || {})));
  expect('a rejected command is reported to the model, not run', /rejected this command/.test(text(mains[3] || {})));
  expect('transcription uses the live model with manual turns', mock.calls.sttConfig?.type === 'transcription' && mock.calls.sttConfig.audio.input.transcription.model === 'gpt-live-transcribe' && mock.calls.sttConfig.audio.input.turn_detection === null);
  expect('speech is generated verbatim through the realtime voice', mock.calls.voiceScripts[0]?.includes('Here you go, the current time is on screen.') && mock.calls.voiceScripts.some((script) => script.includes('I received your notes and CSV.')), mock.calls.voiceScripts.join(' | '));
  expect('the voice falls back when a session option is refused', mock.calls.voiceConfig && !mock.calls.voiceConfig.reasoning && mock.calls.voiceConfig.audio.output.voice === 'cedar');

  expect('a picture is asked of the image model, and the reply format can ask for a file', mock.calls.images.length === 1 && mock.calls.images[0].model === 'gpt-image-2.6-flare' && mains[0].text.format.schema.properties.visual.required.includes('save_to'), `${mock.calls.images.length} image calls`);

  const inputOutputs = mains.slice(8).flatMap((body) => (body.input || []).filter((item) => item.type === 'function_call_output').map((item) => JSON.parse(item.output)));
  expect('submitted text and files resume the original turn, and cancelled input stays local', inputOutputs.length === 2 && inputOutputs[0].text === 'first line\nsecond line' && inputOutputs[1].filename === 'sample.csv' && inputOutputs[1].text === 'name,value\nalpha,7' && mains.slice(9, 11).every((body) => body.previous_response_id));

  // The clock request after switching to Ollama went to the local server.
  const localMains = local.calls.chats.filter((body) => body.stream);
  const system = String(localMains[0]?.messages?.[0]?.content || '');
  expect('with Ollama selected, routing and answers go to the local server', local.calls.chats.length === 3 && localMains.length === 2, `${local.calls.chats.length} local chats`);
  expect('the local models are the ones picked in settings', local.calls.chats.find((body) => !body.stream)?.model === 'qwen3.5:4b' && localMains[0]?.model === 'qwen3:8b');
  expect('the local model gets run_command and the written-out reply format', localMains[0]?.tools?.[0]?.function?.name === 'run_command' && /Reply format \(strict\)/.test(system));
  expect('the command result goes back as a tool message', localMains[1]?.messages?.some((message) => message.role === 'tool' && /exit_code/.test(message.content)));
  expect('listening used the local transcription endpoint', local.calls.transcriptions.length >= 1 && local.calls.transcriptions.every((call) => call.wav && call.model === 'lfm3-audio'), JSON.stringify(local.calls.transcriptions));
  expect('the voice used the local speech endpoint', local.calls.speech.length === 1 && local.calls.speech[0].model === 'phonon' && local.calls.speech[0].input.includes('Here you go'));
  expect('the OpenAI key is never sent to the local server', ![...local.calls.authorizations].some((value) => value.includes(mock.key)), [...local.calls.authorizations].join(' | '));
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'user', 'config.json'), 'utf8'));
  expect('choices are saved to config.json next to the existing settings', saved.provider === 'ollama' && saved.models.router === 'gpt-6-luna' && saved.local.ollama.models.main === 'qwen3:8b' && saved.mongoDb === dbName && saved.assistantName === 'Nova' && saved.wakePhrase === 'hey nova', JSON.stringify(saved));

  if (mongo) {
    const client = new MongoClient(mongo.uri, { serverSelectionTimeoutMS: 4000 });
    try {
      await client.connect();
      const db = client.db(dbName);
      const messages = await db.collection('messages').find({}).sort({ ts: 1 }).toArray();
      const memories = await db.collection('memories').find({}).toArray();
      const assistants = messages.filter((message) => message.role === 'assistant');
      const stored = await db.collection('phrases').find({}).toArray();
      const kinds = (kind) => stored.filter((phrase) => phrase.kind === kind);
      expect('chat history is stored in MongoDB', messages.length === 14 && messages[0].text === 'What time is it?', messages.map((m) => m.role).join(','));
      expect('a cancelled or dismissed request leaves no assistant reply', assistants.length === 6);
      expect('the local reply is stored like any other', assistants[4]?.visual?.type === 'html' && assistants[4].commands[0].approved === true);
      const picture = assistants[3]?.visual;
      expect('a generated picture is kept as a file next to the history', picture?.type === 'image' && /\.png$/.test(picture.file || '') && fs.existsSync(path.join(dir, 'user', 'media', picture.file)), JSON.stringify(picture));
      expect('the command allowed by voice is recorded as approved', assistants[2]?.commands?.[0]?.approved === true && assistants[2].commands[0].exitCode === 0);
      expect('each reply is stored with what it cost', assistants[0]?.cost?.usd > 0 && assistants[0].cost.unpriced.length === 0 && assistants[4]?.cost?.usd === 0, JSON.stringify(assistants[0]?.cost));
      expect('the preset phrases are copied into the database', kinds('dismiss').length > 20 && kinds('confirm').length > 20 && kinds('cancel').length > 20 && stored.some((phrase) => phrase.kind === 'confirm' && phrase.text === 'go ahead' && phrase.source === 'preset'), `${stored.length} phrases`);
      expect('the learned phrase is added to the table', stored.some((phrase) => phrase.kind === 'confirm' && phrase.text === 'sounds good' && phrase.source === 'learned'));
      expect('the reply, its visual and the commands are stored', assistants[0]?.visual?.type === 'html' && assistants[0].commands[0].approved === true && assistants[0].commands[0].exitCode === 0);
      expect('the rejected command is recorded as not approved', assistants[1]?.commands?.[0]?.approved === false);
      expect('only the worthwhile fact went into the side memory', memories.length === 1 && memories[0].embedding.length === 32, memories.map((m) => m.content).join(' | '));
      await db.dropDatabase();
    } finally {
      await client.close();
    }
  }

  await mock.close();
  await local.close();
  if (mongo) await mongo.stop();
  if (process.env.JOE_E2E_KEEP) console.log(`[e2e] artifacts kept in ${dir}`);
  else fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });

  if (failures.length || code !== 0) {
    console.error(`[e2e] FAILED (${failures.length} problem(s))`);
    process.exit(1);
  }
  console.log('[e2e] all checks passed');
}

main().catch((error) => {
  console.error('[e2e]', error);
  process.exit(1);
});
