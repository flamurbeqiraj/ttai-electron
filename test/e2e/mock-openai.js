'use strict';
// A small local stand-in for the OpenAI endpoints the app uses, so the whole
// flow can be exercised without an API key or network access.

const http = require('node:http');
const { WebSocketServer } = require('ws');

const MODELS = ['gpt-6.2-sol', 'gpt-6-luna', 'gpt-live-transcribe', 'gpt-realtime-2.1-mini', 'text-embedding-3-small', 'gpt-image-2.6-flare'];
const VALID_KEY = 'sk-e2e-test-key-0000000000';
// A 1x1 PNG, standing in for a generated picture.
const PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

function embed(text) {
  const vector = new Array(32).fill(0);
  for (const word of String(text).toLowerCase().split(/\W+/).filter(Boolean)) {
    let hash = 0;
    for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    vector[hash % 32] += 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0)) || 1;
  return vector.map((v) => v / norm);
}

function tone(seconds) {
  const samples = Math.floor(24000 * seconds);
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const envelope = Math.min(1, i / 1200, (samples - i) / 1200) * (0.6 + 0.4 * Math.sin(i / 900));
    pcm.writeInt16LE(Math.round(Math.sin((i / 24000) * 2 * Math.PI * (180 + 60 * Math.sin(i / 3000))) * 9000 * envelope), i * 2);
  }
  return pcm;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function lastUserText(input) {
  if (typeof input === 'string') return input;
  const users = (input || []).filter((item) => item.role === 'user');
  return users.length ? String(users[users.length - 1].content) : '';
}

/** Decides what the "model" does for a main request. */
function plan(body) {
  const outputs = (Array.isArray(body.input) ? body.input : []).filter((item) => item.type === 'function_call_output');
  if (outputs.length) {
    const output = outputs[outputs.length - 1].output;
    if (/rejected/i.test(output)) {
      return { reply: { speech: 'No problem, I left it alone.', visual: { type: 'none', title: '', html: '', image_prompt: '' }, memory: { save: [], forget: [] } } };
    }
    const result = JSON.parse(output);
    if (result.text === 'first line\nsecond line') {
      return { name: 'request_user_input', call: { kind: 'file', prompt: 'Choose the CSV to compare with your notes.' } };
    }
    if (result.filename === 'sample.csv') {
      return { reply: { speech: 'I received your notes and CSV.', visual: { type: 'keep' }, memory: { save: [], forget: [] } } };
    }
    return {
      reply: {
        speech: 'Here you go, the current time is on screen.',
        visual: {
          type: 'html',
          title: 'Current time',
          html: `<div class="center"><h3>system clock</h3><h1 id="clock">${result.output.trim()}</h1><p class="muted">exit code ${result.exit_code}</p><div class="grid" style="width:min(720px,80vw)"><div class="card kpi"><b>1</b><span>command run</span></div><div class="card kpi"><b id="js">–</b><span>script check</span></div></div></div><script>document.getElementById('js').textContent='ok'</script>`,
          image_prompt: '',
        },
        memory: { save: ['The user likes to ask for the current time by voice.'], forget: [] },
      },
    };
  }
  if (/paste my notes/i.test(lastUserText(body.input))) {
    return { name: 'request_user_input', call: { kind: 'text', prompt: 'Paste the notes you want me to use.' } };
  }
  if (/time/i.test(lastUserText(body.input))) {
    return {
      call: {
        command: 'Get-Date -Format "yyyy-MM-dd HH:mm"',
        reason: 'Read the current date and time from the system clock.',
        timeout_seconds: 30,
      },
    };
  }
  if (/picture/i.test(lastUserText(body.input))) {
    return { reply: { speech: 'Here is your cat. I am saving it to your desktop.', visual: { type: 'image', title: 'A cat', html: '', image_prompt: 'A friendly cat, studio light.', save_to: 'desktop' }, memory: { save: [], forget: [] } } };
  }
  return { reply: { speech: 'Hello! I am right here.', visual: { type: 'none', title: '', html: '', image_prompt: '' }, memory: { save: [], forget: [] } } };
}

async function streamResponse(res, body, id) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  let sequence = 0;
  const emit = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: sequence++ })}\n\n`);
  const shell = { id, object: 'response', model: body.model, status: 'in_progress', output: [] };
  emit({ type: 'response.created', response: shell });
  await sleep(1100); // model "thinking" time

  const step = plan(body);
  let item;
  if (step.call) {
    const args = JSON.stringify(step.call);
    item = { id: 'fc_1', type: 'function_call', call_id: `call_${id}`, name: step.name || 'run_command', arguments: args, status: 'completed' };
    emit({ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } });
    emit({ type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: args });
    emit({ type: 'response.function_call_arguments.done', item_id: item.id, output_index: 0, arguments: args });
  } else {
    const text = JSON.stringify(step.reply);
    item = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
    emit({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } });
    for (let offset = 0; offset < text.length; offset += 24) {
      emit({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text.slice(offset, offset + 24) });
      await sleep(25);
    }
    emit({ type: 'response.output_text.done', item_id: item.id, output_index: 0, content_index: 0, text });
  }
  emit({ type: 'response.output_item.done', output_index: 0, item });
  const usage = { input_tokens: 1500, input_tokens_details: { cached_tokens: 500 }, output_tokens: 300, total_tokens: 1800 };
  emit({ type: 'response.completed', response: { ...shell, status: 'completed', output: [item], usage } });
  res.end();
}

function startMock({ transcripts = ['Hey Joe, what time is it?'] } = {}) {
  const calls = { responses: [], images: [], embeddings: 0, voiceScripts: [], transcriptionSessions: 0, sttConfig: null, voiceConfig: null };
  let responseSeq = 0;
  let transcriptIndex = 0;
  // Set by a test (POST /v1/mock/transcript): what the next listening turn "hears", once.
  let forced = null;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : {};
    const json = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.headers.authorization !== `Bearer ${VALID_KEY}`) {
      return json(401, { error: { message: 'Incorrect API key provided.', type: 'invalid_request_error', code: 'invalid_api_key' } });
    }
    const route = `${req.method} ${req.url.split('?')[0]}`;
    if (route === 'GET /v1/models') {
      return json(200, { object: 'list', data: MODELS.map((id) => ({ id, object: 'model', created: 0, owned_by: 'openai' })) });
    }
    if (route === 'POST /v1/mock/transcript') {
      forced = String(body.text || '') || null;
      return json(200, { ok: true });
    }
    if (route === 'POST /v1/embeddings') {
      calls.embeddings++;
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return json(200, { object: 'list', model: body.model, data: inputs.map((text, index) => ({ object: 'embedding', index, embedding: embed(text) })), usage: { prompt_tokens: 12, total_tokens: 12 } });
    }
    if (route === 'POST /v1/images/generations') {
      calls.images.push(body);
      return json(200, { created: 0, data: [{ b64_json: PIXEL_PNG }], usage: { input_tokens: 20, output_tokens: 1000, total_tokens: 1020 } });
    }
    if (route === 'POST /v1/responses') {
      calls.responses.push(body);
      const id = `resp_${++responseSeq}`;
      const small = body.text?.format?.name;
      if (small === 'route' || small === 'approval_intent') {
        const text = small === 'route'
          ? JSON.stringify({ needs_web: false, needs_memory: true, memory_query: lastUserText(body.input).slice(-80), dismiss: false })
          : JSON.stringify({ intent: /sounds good/i.test(lastUserText(body.input)) ? 'confirm' : 'none' });
        return json(200, {
          id,
          object: 'response',
          status: 'completed',
          model: body.model,
          output: [{ id: 'msg_r', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
          usage: { input_tokens: 200, output_tokens: 20, total_tokens: 220 },
        });
      }
      return streamResponse(res, body, id);
    }
    return json(404, { error: { message: `mock: no route for ${route}` } });
  });

  const sockets = new WebSocketServer({ server, path: '/v1/realtime' });
  sockets.on('connection', (ws, req) => {
    const send = (event) => ws.readyState === 1 && ws.send(JSON.stringify(event));
    if (req.headers.authorization !== `Bearer ${VALID_KEY}`) {
      ws.close(1008, 'unauthorized');
      return;
    }
    const query = new URL(req.url, 'http://mock').searchParams;

    if (query.get('intent') === 'transcription') {
      calls.transcriptionSessions++;
      let bytes = 0;
      let committedBytes = 0;
      let emitted = 0;
      let itemSeq = 0;
      let itemId = `item_${++itemSeq}`;
      const words = () => (forced ?? transcripts[Math.min(transcriptIndex, transcripts.length - 1)] ?? '').split(' ');
      ws.on('message', (data) => {
        const event = JSON.parse(data.toString());
        if (event.type === 'session.update') {
          calls.sttConfig = event.session;
          send({ type: 'session.updated', session: event.session });
        } else if (event.type === 'input_audio_buffer.append') {
          bytes += Buffer.from(event.audio, 'base64').length;
          // one word for every ~0.3 s of audio, like live captions
          const due = Math.min(words().length, Math.floor((bytes - committedBytes) / 14400));
          while (emitted < due) {
            send({ type: 'conversation.item.input_audio_transcription.delta', item_id: itemId, content_index: 0, delta: `${emitted ? ' ' : ''}${words()[emitted]}` });
            emitted++;
          }
        } else if (event.type === 'input_audio_buffer.commit') {
          if (bytes === committedBytes) {
            send({ type: 'error', error: { type: 'invalid_request_error', code: 'input_audio_buffer_commit_empty', message: 'buffer is empty' } });
            return;
          }
          committedBytes = bytes;
          send({ type: 'input_audio_buffer.committed', item_id: itemId });
          send({ type: 'conversation.item.input_audio_transcription.completed', item_id: itemId, content_index: 0, transcript: words().join(' ') });
          if (forced !== null) forced = null;
          else transcriptIndex++;
          emitted = 0;
          itemId = `item_${++itemSeq}`;
        }
      });
      return;
    }

    let script = '';
    ws.on('message', async (data) => {
      const event = JSON.parse(data.toString());
      if (event.type === 'session.update') {
        // Reject the first attempt's reasoning setting to exercise the app's fallback.
        if (event.session.reasoning) {
          send({ type: 'error', error: { type: 'invalid_request_error', code: 'unknown_parameter', message: 'reasoning is not supported (mock)' } });
        } else {
          calls.voiceConfig = event.session;
          send({ type: 'session.updated', session: event.session });
        }
      } else if (event.type === 'conversation.item.create') {
        script = event.item?.content?.[0]?.text || '';
      } else if (event.type === 'response.create') {
        calls.voiceScripts.push(script);
        send({ type: 'response.created', response: { id: 'resp_voice', status: 'in_progress' } });
        const audio = tone(2.2);
        for (let offset = 0; offset < audio.length; offset += 4800) {
          send({ type: 'response.output_audio.delta', response_id: 'resp_voice', item_id: 'item_voice', output_index: 0, content_index: 0, delta: audio.subarray(offset, offset + 4800).toString('base64') });
          await sleep(15);
        }
        send({ type: 'response.output_audio.done', response_id: 'resp_voice', item_id: 'item_voice' });
        const usage = { input_tokens: 60, output_tokens: 400, input_token_details: { text_tokens: 60, audio_tokens: 0, cached_tokens: 0 }, output_token_details: { text_tokens: 0, audio_tokens: 400 } };
        send({ type: 'response.done', response: { id: 'resp_voice', status: 'completed', usage } });
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        calls,
        key: VALID_KEY,
        close: () => new Promise((done) => {
          for (const socket of sockets.clients) socket.terminate();
          server.close(done);
        }),
      });
    });
  });
}

function wav(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

const LOCAL_MODELS = [
  { id: 'qwen3:8b', created: 1790000000 },
  { id: 'nomic-embed-text:latest', created: 1780000000 },
  { id: 'old-model:1b', created: 1700000000 },
];

/**
 * A stand-in for a local model server (Ollama, LM Studio): chat completions with
 * streamed tool calls, embeddings and whole-recording speech. No API key.
 */
function startLocalMock({ transcript = 'Hey Joe, what time is it?' } = {}) {
  const calls = { chats: [], embeddings: 0, transcriptions: [], speech: [], authorizations: new Set() };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const isJson = String(req.headers['content-type'] || '').includes('json');
    const body = isJson && raw.length ? JSON.parse(raw.toString('utf8')) : {};
    const json = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    calls.authorizations.add(req.headers.authorization || '');
    const route = `${req.method} ${req.url.split('?')[0]}`;

    if (route === 'GET /v1/models') {
      return json(200, { object: 'list', data: LOCAL_MODELS.map((model) => ({ ...model, object: 'model', owned_by: 'library' })) });
    }
    if (route === 'POST /v1/embeddings') {
      calls.embeddings++;
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return json(200, { object: 'list', model: body.model, data: inputs.map((text, index) => ({ object: 'embedding', index, embedding: embed(text) })) });
    }
    if (route === 'POST /v1/audio/transcriptions') {
      const text = raw.toString('latin1');
      calls.transcriptions.push({ bytes: raw.length, model: /name="model"\r\n\r\n([^\r]+)/.exec(text)?.[1], wav: text.includes('RIFF') });
      return json(200, { text: transcript });
    }
    if (route === 'POST /v1/audio/speech') {
      calls.speech.push(body);
      res.writeHead(200, { 'content-type': 'audio/wav' });
      return res.end(wav(tone(2.5)));
    }
    if (route === 'POST /v1/chat/completions') {
      calls.chats.push(body);
      if (!body.stream) {
        const content = JSON.stringify({ needs_web: false, needs_memory: true, memory_query: 'current time' });
        return json(200, { id: 'chat_route', object: 'chat.completion', model: body.model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] });
      }
      const tools = body.messages.filter((message) => message.role === 'tool');
      const users = body.messages.filter((message) => message.role === 'user');
      const step = plan({ input: tools.length ? [{ type: 'function_call_output', output: tools[tools.length - 1].content }] : [{ role: 'user', content: users[users.length - 1].content }] });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const emit = (delta, finish = null) =>
        res.write(`data: ${JSON.stringify({ id: 'chat_main', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      emit({ role: 'assistant', content: '' });
      await sleep(600);
      if (step.call) {
        const args = JSON.stringify(step.call);
        emit({ tool_calls: [{ index: 0, id: 'call_local_1', type: 'function', function: { name: 'run_command', arguments: '' } }] });
        for (let offset = 0; offset < args.length; offset += 30) emit({ tool_calls: [{ index: 0, function: { arguments: args.slice(offset, offset + 30) } }] });
        emit({}, 'tool_calls');
      } else {
        // Local models like to think out loud and fence their JSON.
        const text = '<think>The user wants the time.</think>\n' + '\x60'.repeat(3) + 'json\n' + JSON.stringify(step.reply) + '\n' + '\x60'.repeat(3);
        for (let offset = 0; offset < text.length; offset += 24) {
          emit({ content: text.slice(offset, offset + 24) });
          await sleep(15);
        }
        emit({}, 'stop');
      }
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    return json(404, { error: { message: `local mock: no route for ${route}` } });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ port: server.address().port, calls, close: () => new Promise((done) => server.close(done)) });
    });
  });
}

module.exports = { startMock, startLocalMock };
