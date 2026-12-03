'use strict';
// Builds the documents shown in the visual frame. The frame is a sandboxed
// iframe (opaque origin, no Node, no IPC) served from app://visual/<id> with
// its own strict Content-Security-Policy, so model-written HTML cannot reach
// the app, the network (beyond images) or the approval keys.

const VISUAL_CSP = [
  "default-src 'none'",
  'img-src https: data: blob:',
  'media-src https: data: blob:',
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  'font-src data:',
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

const BASE_CSS = `
:root {
  color-scheme: dark;
  --text: #e6ecff; --muted: #8a94b8; --line: rgba(140, 160, 255, 0.16); --panel: rgba(120, 140, 255, 0.06);
  --accent: #5cf2ff; --accent2: #a67bff; --accent3: #ff5ca8; --ok: #5dffb0; --warn: #ffc857; --bad: #ff6b81;
}
* { box-sizing: border-box; }
html, body { margin: 0; min-height: 100%; background: transparent; }
body {
  --pad: clamp(20px, 4vw, 56px);
  /* extra room at the bottom so content can scroll clear of the voice orb */
  --pad-bottom: 124px;
  padding: var(--pad) var(--pad) var(--pad-bottom); color: var(--text);
  font: 400 17px/1.55 "Segoe UI Variable Text", "Segoe UI", Inter, system-ui, sans-serif;
  -webkit-font-smoothing: antialiased; animation: joe-in .5s cubic-bezier(.2, .7, .2, 1) both;
}
@keyframes joe-in { from { opacity: 0; transform: translateY(14px); } to { opacity: 1; transform: none; } }
h1, h2, h3 { margin: 0 0 .5em; font-weight: 600; letter-spacing: -.01em; line-height: 1.15; }
h1 { font-size: clamp(28px, 3.6vw, 46px); background: linear-gradient(90deg, var(--accent), var(--accent2) 55%, var(--accent3)); -webkit-background-clip: text; background-clip: text; color: transparent; }
h2 { font-size: clamp(20px, 2.2vw, 28px); } h3 { font-size: 17px; color: var(--muted); text-transform: uppercase; letter-spacing: .14em; font-weight: 500; }
p { margin: 0 0 1em; } a { color: var(--accent); text-decoration: none; }
.muted { color: var(--muted); }
hr { border: 0; border-top: 1px solid var(--line); margin: 1.5em 0; }
table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
th { text-align: left; font-weight: 500; font-size: 12px; letter-spacing: .14em; text-transform: uppercase; color: var(--muted); padding: 10px 14px; border-bottom: 1px solid var(--line); }
td { padding: 11px 14px; border-bottom: 1px solid rgba(140, 160, 255, 0.08); }
tbody tr { transition: background .15s; } tbody tr:hover { background: var(--panel); }
ul, ol { padding-left: 1.3em; margin: 0 0 1em; } li { margin: .3em 0; }
code, pre { font-family: "Cascadia Code", "Cascadia Mono", Consolas, monospace; font-size: .9em; }
code { background: var(--panel); border: 1px solid var(--line); border-radius: 6px; padding: .1em .4em; }
pre { background: rgba(0, 0, 0, 0.35); border: 1px solid var(--line); border-radius: 14px; padding: 16px 18px; overflow: auto; }
pre code { background: none; border: 0; padding: 0; }
img, video, svg, canvas { max-width: 100%; } img { border-radius: 14px; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 18px; padding: 20px 22px; backdrop-filter: blur(10px); }
.grid { display: grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); }
.kpi b { display: block; font-size: clamp(30px, 4vw, 52px); font-weight: 600; line-height: 1.05; color: var(--accent); }
.kpi span { color: var(--muted); font-size: 12px; letter-spacing: .14em; text-transform: uppercase; }
.tag { display: inline-block; padding: .15em .7em; border: 1px solid var(--line); border-radius: 999px; font-size: 12px; letter-spacing: .08em; color: var(--muted); }
.bar { height: 6px; border-radius: 999px; background: rgba(140, 160, 255, 0.12); overflow: hidden; }
.bar i { display: block; height: 100%; border-radius: inherit; background: linear-gradient(90deg, var(--accent), var(--accent2)); }
.center { min-height: calc(100vh - var(--pad) - var(--pad-bottom)); display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; gap: 18px; }
.ok { color: var(--ok); } .warn { color: var(--warn); } .bad { color: var(--bad); }
::-webkit-scrollbar { width: 10px; height: 10px; } ::-webkit-scrollbar-thumb { background: rgba(140, 160, 255, 0.2); border-radius: 999px; }
`;

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>${BASE_CSS}</style></head><body>${body}</body></html>`;
}

/** Wraps a model-written HTML fragment (or passes through a complete document). */
function htmlDocument(html, title) {
  const source = String(html || '');
  return /<html[\s>]/i.test(source) ? source : page(title, source);
}

function imageDocument(dataUrl, title) {
  return page(
    title,
    `<div class="center"><img alt="${escapeHtml(title)}" src="${dataUrl}" style="max-height: calc(100vh - var(--pad) - var(--pad-bottom)); box-shadow: 0 30px 120px rgba(92, 242, 255, 0.12);"></div>`,
  );
}

function messageDocument(title, message) {
  return page(title, `<div class="center"><h2>${escapeHtml(title)}</h2><p class="muted">${escapeHtml(message)}</p></div>`);
}

/** A file name for a visual that is saved: its title and when it was made. */
function exportName(title, ts, extension) {
  const stamp = new Date(ts || Date.now()).toISOString().slice(0, 16).replace(/[T:]/g, '-');
  const base = String(title || '').replace(/[^\p{L}\p{N} _-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'visual';
  return `${base} ${stamp}.${extension}`;
}

/** The page as a file of its own: without the window behind it, it gets the app's dark background. */
function standaloneHtml(html, title) {
  return htmlDocument(html, title).replace(/<\/head>/i, '<style>html { background: #04050a; }</style></head>');
}

/** Holds the documents the frame may currently load (only the latest few). */
class VisualRegistry {
  constructor() {
    this.documents = new Map();
    this.nextId = 1;
  }

  add(document) {
    const id = String(this.nextId++);
    this.documents.set(id, document);
    while (this.documents.size > 3) this.documents.delete(this.documents.keys().next().value);
    return `app://visual/${id}`;
  }

  get(id) {
    return this.documents.get(id) ?? null;
  }
}

module.exports = { VisualRegistry, VISUAL_CSP, htmlDocument, imageDocument, messageDocument, exportName, standaloneHtml };
