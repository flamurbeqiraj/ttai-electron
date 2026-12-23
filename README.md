# Joe

A voice-first desktop assistant built with Electron. It runs on the OpenAI API, on Google Gemini (free or paid tier) or on a local model server.

On first start the assistant asks **"What do you want to call me?"**. From then on you wake it with that name: call it Nova and you say **"Hey Nova"**. This README uses the name Joe.

Say **"Hey Joe"**, ask for something, and Joe answers out loud while the whole window is free for a visual: a table, a chart, a picture, the output of a command. Joe can run commands on your PC, but every command is shown first and only runs after you press **Enter** (or, for a job of many commands, after you allow them all for that one request).

The project is called **TTAI**, the initials of **T**alk **T**o **AI**.

This is a community project: issues and pull requests are welcome, see [Contributing](#contributing).

## Download

**[Download TTAI-Setup.exe](https://github.com/flamurbeqiraj/ttai-electron/releases/latest/download/TTAI-Setup.exe)** for Windows 10/11, or read how it works on the [website](https://flamurbeqiraj.github.io/ttai-electron/). What changed in each version is in the [changelog](https://flamurbeqiraj.github.io/ttai-electron/changelog.html).

The installer is not code-signed, so Windows SmartScreen may warn: choose **More info**, then **Run anyway**. It installs for your user only and adds **TTAI** to the Start menu. The installed app needs a microphone and an OpenAI or Google Gemini API key (or a local model server); MongoDB is optional, see Requirements. Node.js is only needed to run from source, as described below.

Inside the app, the **?** in the top-left corner opens a short guide to how it works, and the arrow next to it updates the app (see [Updates](#updates)).

## Requirements

- Windows 10/11 (commands run in Windows PowerShell; other platforms fall back to bash and are untested)
- Node.js 20 or newer
- A microphone, and an OpenAI API key (`sk-…`), a Google Gemini API key (free or paid tier) or a local model server (Ollama or LM Studio)
- MongoDB running locally on `mongodb://127.0.0.1:27017` for history and memory. Without it Joe still works, but forgets everything when closed and shows `memory offline`.

## Setup

```powershell
git clone https://github.com/flamurbeqiraj/ttai-electron.git
cd ttai-electron
npm install        # also downloads the offline wake-word model (~40 MB)
Start-Service MongoDB   # if the MongoDB service is not running (needs an elevated shell)
npm start
```

If `npm install` skipped the downloads, run `npm run setup`.

On first start the assistant asks for its name, then the settings panel asks for your OpenAI key (choose Gemini under **Models run on** to enter a Gemini key instead, or a local server to need none). The key is verified, then stored encrypted with Windows data protection in the app's data folder, and is remembered from then on. The gear in the top-left corner reopens the panel.

### The name

The name is what the assistant calls itself and what you wake it with ("Hey" plus the name). The wake word is detected offline by a small speech model, which only hears words it has a pronunciation for. So a name must be one to three words from that model's vocabulary: about 150,000 English words and common names (Nova, Max, Jarvis, Luna, Blue Fox). A name it does not know is refused with a message saying so. Change the name any time in settings.

## Settings

The gear opens the settings. They open only after Windows has confirmed it is you: Windows Hello (PIN, fingerprint or face) when it is set up, otherwise your account password. They lock again when you close them or the window goes to the tray. The one exception is the first start: until the assistant has its name and a key, setting it up needs no check. On a system without such a check (not Windows or macOS with Touch ID) the settings open without one.

The panel has three tabs.

### Name

What you call the assistant. Type another name and press Enter; the wake phrase changes with it at once.

### Memory

Everything the assistant has kept about you (see Storage), newest first. **edit** rewrites an entry (Enter saves, Esc leaves it as it was), **delete** removes it after a second click, and the box at the top adds one by hand. Needs MongoDB to be running.

### AI

**Models run on** - OpenAI, [Google Gemini](https://aistudio.google.com), [Ollama](https://ollama.com) or [LM Studio](https://lmstudio.ai). A local server is used at its default address (`http://127.0.0.1:11434/v1` and `http://127.0.0.1:1234/v1`); the panel says whether it is running. Tasks a local server has no API for stay on OpenAI and are marked as such:

| Task | OpenAI | Gemini, paid tier | Gemini, free tier | Ollama | LM Studio |
| --- | --- | --- | --- | --- | --- |
| Answers, routing, memory (embeddings) | yes | yes | yes | local | local |
| Listening | yes | yes | yes | local | OpenAI |
| Voice | yes | yes, or built in | yes, or built in | built in | built in |
| Pictures | yes | yes | OpenAI | OpenAI | OpenAI |
| Web search | yes | yes | no | no | no |

So with Ollama only pictures need an OpenAI key; with LM Studio listening needs one too.

**Gemini** has its own API key (from [aistudio.google.com/apikey](https://aistudio.google.com/apikey)), stored next to the OpenAI one; the key field shows Gemini's while Gemini is chosen. Under the provider switch you say which tier the key's project is on, since Google does not tell the app:

- **Free tier** - nothing is billed and the cost line says "free". Google's limits are lower (a "limit is reached" message means waiting a minute or picking a lighter model), and Google may use what you send to improve its products. Pictures and Google Search are not part of it: pictures stay on OpenAI if you have a key there, and for current facts the model has to fetch pages itself with a command. Models that need the paid tier are marked in the dropdowns.
- **Paid tier** - everything runs on Gemini and the cost line shows Google's prices. A request that needs current facts is first looked up with Google Search by the routing model; what it found is given to the answering model.

With Gemini, words appear when you stop talking, not while you speak, and the answer is spoken once its whole audio has arrived. The Gemini voice is `Kore` (change `gemini.voice` in `config.json`); the built-in voice below can be chosen instead and costs nothing.

**The local voice** is built into the app: [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M), a small open speech model that runs on your processor, so it needs neither a speech API on the model server nor a graphics card. It is listed as `kokoro:<voice>` in the Voice dropdown, with American and British, female and male voices (any other Kokoro voice can be typed, e.g. `kokoro:am_puck`). The model (90 MB) is downloaded once from Hugging Face when a local server is first chosen, checked, and kept in `%APPDATA%\Joeoice`. It speaks English. Ollama's own speech model, `phonon`, is still offered, but Ollama can only run it on Apple Silicon Macs.

**API key** - OpenAI and Gemini each have their own key; the field shows the key of the provider that is chosen (OpenAI's while a local server is chosen, for the tasks it borrows). A stored key is shown as stars (`sk-********1234`). The eye button shows it for 30 seconds, after one more Windows check. Typing or pasting over the stars replaces the key; Enter saves it.

**Models** - one dropdown per task. Each has a search box, a *Suggested* group for that task above a divider, and below it everything the server lists, newest first (for a local server: what you have downloaded). Suggested local models are listed even when they are not downloaded yet; picking one tells you the command that fetches it (`ollama pull …` / `lms get …`). Any other model can be used by typing its name into the search box.

Choices are saved to `config.json` (see Configuration) and apply to the next request.

What differs with a local model:

- Listening is not live: the recording is transcribed when you stop talking, so your words appear all at once. The built-in voice is generated sentence by sentence at about the speed it is spoken, so it starts a second or two after the answer and may pause briefly between sentences on a slow PC.
- There is no web search tool. The model is told to fetch what it needs with a command, which you approve as usual.
- The reply format cannot be enforced while tools are offered, so small models may answer in plain text (it is then simply spoken). The answering model must support tool calling.
- Memories are compared by embedding, so after changing the memory model older entries are matched by keywords until they are saved again.

## History

The clock icon next to the gear opens every stored conversation: what you said, what Joe answered, the commands and whether they ran, and what each reply cost. It opens only after Windows has confirmed it is you (Windows Hello, otherwise your account password), and it locks again when you close it or the window goes to the tray. A reply that came with a page or a generated picture has two buttons: **preview** shows it again and **download** saves it as a file (`.html` for a page, `.png` for a picture). Pictures generated before version 1.1 were not kept; they are listed with their description only.

## Saving what Joe made

Whenever the display shows a page or a picture, a **save** button sits in the bottom-right corner. It asks where to put the file: a page becomes an `.html` file, a picture a `.png`.

You can also ask for it: "Hey Joe, save it to the desktop", or "draw a lighthouse and save it to my pictures". Joe saves to your Desktop, Downloads, Documents or Pictures folder (Downloads when you name no place), never over an existing file, and a line on screen confirms the file name.

## Updates

The arrow in the top-left corner (next to the **?**) opens the update panel: the version you run, whether a newer one is out, and one button. **Check for updates** asks GitHub for the newest release of this project; when there is one the button becomes **Update to …**. Pressing it downloads that release's `TTAI-Setup.exe`, checks it against the size and SHA-256 GitHub publishes for the file, runs it, and the app closes and comes back by itself in the new version. Your settings, key, history and memories are not touched.

The app also looks for a new version shortly after it starts and twice a day; the arrow lights up with a dot when one is out, and the tray menu offers it too. Nothing is installed until you press the button. Set `"updateCheck": false` to stop the automatic look; the button keeps working.

Only the installed Windows app can update itself. A copy run from source says so and is updated with `git pull`.

To publish an update: raise `version` in `package.json`, describe it in `docs/changelog.html` (and the version on `docs/index.html`), run `npm run installer`, and create a GitHub release tagged `v<version>` (not a draft or pre-release) with `dist\installer\TTAI-Setup.exe` attached under that name.

## Tray and start with Windows

Joe lives in the system tray. Closing the window only hides it; the wake word keeps working and brings the window back. The window also goes back to the tray by itself after 10 seconds with nothing going on (`idleHideSec`). It stays while your mouse is over it, while settings or the history are open, while a message needs reading, and when the wake word is unavailable. Click the tray icon to open the window, right-click it for **Check for updates**, **Start with Windows** and **Quit**.

```powershell
npm run build      # creates dist\Joe-win32-x64\Joe.exe
npm run installer  # creates dist\installer\TTAI-Setup.exe (builds into dist\stage first, so a running Joe is not in the way)
```

The website is the `docs` folder, served by GitHub Pages; `docs/changelog.html` is the changelog.

The built app registers itself to start with Windows (hidden in the tray) the first time it runs; the tray checkbox turns that off. Quit Joe from the tray before rebuilding. If you move the `dist` folder, toggle the checkbox once so the startup entry points at the new location.

## Using it

| You | What happens |
| --- | --- |
| Say "Hey Joe, …" | Joe listens. Your words appear as you speak; a short pause ends the request. |
| Say "Hey Joe, never mind" | The request is dropped. Nothing is sent to a model. |
| Click the orb | Starts listening without the wake word. |
| **Enter** / **Esc** on a command prompt | Allow / deny the command Joe wants to run. |
| Say "Joe, confirm" / "Joe, cancel" on a command prompt | The same, without the keyboard. |
| **Shift+Enter**, or say "Joe, confirm all", on a command prompt | Allows this command and every further command of the same request. The next request asks again. |
| **Esc** any other time, or the **stop** button | Stops listening, the request being worked on (a running command included) or speaking. The button shows whenever something is going on. |
| Say "Hey Joe" while Joe talks | Interrupts and listens again. |
| **F12** | Developer tools. |

The orb shows the state: a quiet ring when idle, your voice while listening, an RGB swirl while thinking, and a spectrum of Joe's voice while speaking. When a reply has a visual, it fills the window and the orb moves to the corner.

The small line at the top of the window is what the last request cost, for example `≈ $0.020 · 3.3k in · 1.0k out` (tokens in and out). Hover over it for the split per task. It is an estimate from the price table in `assets/pricing.json`; a `+` after the amount means part of the request used a model that has no price in the table. Requests answered by a local server show `local · free`, requests on Gemini's free tier `free`.

## How a request is handled

The model names below are the OpenAI defaults; with Gemini or a local server the same steps run on the models chosen in settings.

1. **Wake word** - detected offline on your PC ([Vosk](https://alphacephei.com/vosk/)). No audio leaves the machine until the wake phrase is heard.
2. **Speech to text** - the audio from just before the wake word onward is streamed to OpenAI realtime transcription (`gpt-live-transcribe`); Gemini and local servers get the recording when you stop talking, so words appear then. The offline detector can be fooled by similar sounds, so at this point nothing shows yet: Joe only starts to listen visibly, comes to the front and stops talking once the transcript contains the wake phrase. Otherwise the wake-up is dropped silently after a few seconds.
3. **Never mind** - a request that is only a phrase like "nothing", "never mind" or "cancel" ends here, before any model is asked.
4. **Routing** - a small model (`gpt-6-luna`) decides whether the request needs the internet, long-term memory, both or neither. It also catches a "never mind" that is not in the phrase list yet; that phrase is then added to the list.
5. **Memory** - when needed, the most relevant memory entries are retrieved from MongoDB (embeddings).
6. **Answer** - the main model (`gpt-6.2-sol`) gets the recent conversation, the retrieved memories, web search when the router asked for it (OpenAI's search tool; on Gemini's paid tier a Google Search lookup made just before; otherwise the model is told to fetch what it needs with a command), and a `run_command` tool. It replies with structured JSON: `speech` (spoken), `visual` (`html`, `image`, `none` or `keep`) and `memory` (facts to save or forget).
7. **Speech and display** - `speech` is spoken through a realtime voice (`gpt-realtime-2.1-mini`) as soon as it is complete, even while a large visual is still being written (a Gemini or local voice starts once its whole audio is ready). The visual is rendered in a single sandboxed frame that is replaced on every reply.

### Commands

Joe proposes PowerShell commands through `run_command`. The window comes to the front showing the reason and the exact command. Nothing runs until you press Enter; Esc rejects it and Joe is told so. The decision is taken from real keyboard input in the main process, the prompt ignores keys for the first 0.7 s after it appears (so a keystroke meant for another window cannot approve it), and output is streamed to the screen while the command runs. Commands run with your user's permissions.

The prompt takes the keyboard even when you are in another app (Windows normally only lets a background app flash; a small helper process moves the focus). If it still could not, the prompt says so, and a click on it fixes that.

**Confirm all.** A job that takes several commands does not have to be confirmed one by one. **Shift+Enter** on the prompt (it shows the key as "allow all"), or "Joe, confirm all" out loud, allows that command and every further command of the same request. They run without a prompt, each still shown on the display with its output, and the top of the window says `confirming all commands`. The permission ends with the request: when Joe has answered, or you stop it with Esc or the stop button, the next request asks again. It is never stored.

You can also answer out loud. Say Joe's name with a confirm or cancel phrase, in either order: "Joe, confirm", "Joe, go ahead", "continue, Joe", "Joe, cancel", "Joe, don't". While a prompt is open, the name alone is enough to make Joe listen; what you said is transcribed and compared with the phrase list. To allow a command the phrase must be all you said besides the name, so talk that merely contains "Joe" approves nothing. For all commands at once, say a confirm-all phrase the same way: "Joe, confirm all", "Joe, yes to all", "allow everything, Joe". Denying wins over both ("Joe, don't confirm all" denies). A short phrase that is not in the list is put to the routing model once and, if it means allow, allow all or deny, added to the list. Anyone (or anything) your microphone hears can answer this way; set `"voiceApproval": false` to accept the keyboard only.

### Phrases

The phrase lists for "never mind" (`dismiss`), `confirm`, `confirm_all` and `cancel` ship in `assets/phrases.json`. On start they are copied into the `phrases` collection, and phrases Joe learns are added there (`source: "learned"`). To switch a phrase off, set `disabled: true` on its row; deleting a preset row only brings it back on the next start.

### Storage

Database `joe` in your local MongoDB:

- `messages` - the full conversation: what you said, what Joe said and showed, commands and whether you allowed them, and what the reply cost.
- `phrases` - the spoken phrases understood without a model (see Phrases).
- `memories` - the side memory: only facts the model judged worth keeping, written as detailed self-contained sentences, each with an embedding. Ask Joe to remember, correct or forget things, or do it yourself in settings.

Generated pictures are kept as `.png` files in `%APPDATA%\Joe\media`; a message stores only the file's name. Nothing deletes them, so clear the folder when it grows too large (the history then lists those pictures as not stored).

## Configuration

Optional. Create `%APPDATA%\Joe\config.json` and override only what you need:

```json
{
  "wakePhrase": "hey joe",
  "voice": "cedar",
  "languages": ["en"],
  "provider": "ollama",
  "models": { "main": "gpt-6.2-sol", "router": "gpt-6-luna", "image": "gpt-image-2.6-flare" },
  "local": { "ollama": { "baseUrl": "http://127.0.0.1:11434/v1", "models": { "main": "qwen3:8b" } } },
  "endSilenceMs": 900
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `assistantName` | asked on first start | Name used in prompts and the UI. Set from the welcome screen and from settings. |
| `wakePhrase` | `hey ` + the name | Set together with the name. Must be made of words the offline model knows. |
| `provider` | `openai` | Where the models run: `openai`, `gemini`, `ollama` or `lmstudio`. Set from the settings panel. |
| `gemini.tier` | `free` | `free` or `paid`: the tier of the Google project your Gemini key belongs to. Set from the settings panel. |
| `gemini.models.*` | `gemini-3.8-flash` / `gemini-3.5-flash-lite` / `gemini-3.5-transcribe` / `gemini-3.8-flash-tts` / `gemini-embedding-2` / `gemini-3.1-flash-lite-image` | Gemini models per task (`main`, `router`, `stt`, `tts`, `embedding`, `image`). Set from the settings panel. |
| `gemini.voice` | `Kore` | The Gemini voice (e.g. `Puck`, `Charon`, `Aoede`, `Sulafat`). |
| `models.main` / `router` / `stt` / `tts` / `embedding` / `image` | `gpt-6.2-sol` / `gpt-6-luna` / `gpt-live-transcribe` / `gpt-realtime-2.1-mini` / `text-embedding-3-small` / `gpt-image-2.6-flare` | OpenAI models per task. Set from the settings panel. Saving your key warns about models your key cannot use or that are scheduled for shutdown. |
| `local.ollama.baseUrl` / `local.lmstudio.baseUrl` | `http://127.0.0.1:11434/v1` / `http://127.0.0.1:1234/v1` | Address of the local server (its OpenAI-compatible API). |
| `local.ollama.models.*` / `local.lmstudio.models.*` | first suggestion per task | Local model per task (`main`, `router`, `embedding`, `tts`; Ollama also `stt`). `tts` is `kokoro:<voice>` for the built-in voice. Set from the settings panel. |
| `reasoning.main` / `reasoning.router` | `low` / `none` | Reasoning effort; `""` omits the setting. |
| `voice` | `cedar` | Realtime voice (`marin`, `cedar`, `ash`, …). |
| `languages` | `[]` | Expected spoken languages (ISO codes) as a transcription hint. |
| `mongoUri` / `mongoDb` | `mongodb://127.0.0.1:27017` / `joe` | Where history and memory live. |
| `historyMessages` | `12` | Recent messages sent as context. |
| `endSilenceMs` | `900` | Pause that ends your request. Raise it if Joe cuts you off. |
| `listenTimeoutMs` | `8000` | How long Joe waits for a request after the wake word. |
| `commandTimeoutSec` | `120` | Default time limit for a command. |
| `idleHideSec` | `10` | Seconds of nothing going on before the window hides to the tray; `0` keeps it open. |
| `voiceApproval` | `true` | Whether a command prompt can be answered out loud ("confirm", "confirm all", "cancel"). `false` leaves Enter, Shift+Enter and Esc. |
| `updateCheck` | `true` | Whether GitHub is asked for a newer version after the start and twice a day. |
| `pricing` | `{}` | Prices that override or extend `assets/pricing.json`, e.g. `{ "models": { "gpt-6.2-sol": { "input": 2, "cachedInput": 0.1, "output": 10 } } }` (US dollars per 1M tokens; `perMinute` for transcription, `perImage` for pictures). |

## Tests

```powershell
npm test           # unit tests
npm run test:e2e   # full flow against local mocks of the OpenAI API and of a local model server (Windows; Gemini is not covered)
```

The end-to-end test opens the app with a throw-away profile, answers the welcome screen, plays a synthesized "Hey Joe, what time is it?" into a fake microphone, and checks the wake word, live transcript, command approval by key and by voice, visual frame, speech, cost line, "never mind", a picture saved to the desktop by request, history and memory, then the settings panel (locked without the Windows check, memories, masked key, model dropdowns, provider switch), a request answered by the local server and renaming the assistant. The Windows check is scripted in this test. It needs no API key and does not touch your settings or data. It opens a real Joe window that takes the keyboard several times over about three minutes; leave it alone until it closes.

## Contributing

Bug reports, ideas and pull requests are welcome.

- `src/main` is the Electron main process (models, speech, memory, commands, settings), `src/renderer` the window, `src/preload` the bridge between them. `test/unit` runs without Electron; `test/e2e` drives the real app against mocks.
- Run `npm test` before opening a pull request, and `npm run test:e2e` when you touched the flow of a request, the settings or the history.
- The window has no access to Node or the network; everything sensitive (the key, history, settings, command approval) is decided in the main process. Please keep it that way.
- Never commit an API key. The app stores yours outside the repository.

## Notes

- Generating pictures uses OpenAI's image models (or Gemini's, on its paid tier), which may require organization verification and cost more than text.
- The app contacts GitHub to look for a new version (see Updates) and, once, Hugging Face to download the built-in voice. Neither is sent anything about you or what you said.
- Web search and commands are only used when a request calls for them, but the transcript of everything said after the wake word is sent to OpenAI or Google, whichever is chosen (or to your local server, for the tasks it runs).

## Changelog

What changed in each version: [changelog](https://flamurbeqiraj.github.io/ttai-electron/changelog.html) (`docs/changelog.html`).

- **1.3.0** - paste fields and file pickers appear when the assistant needs your input. Submitting continues the same request.
- **1.2.0** - Google Gemini as a provider with a free and a paid tier; "confirm all" (Shift+Enter or by voice) for every command of one request; a stop button; the update button; a built-in local voice.
- **1.1.0** - first public release: a name of your own, protected settings and history, memory editor, saved pictures, Windows installer, website and in-app guide.

## License

[MIT](LICENSE)
