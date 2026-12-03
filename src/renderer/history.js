// The history panel: every stored conversation, opened only after Windows has
// confirmed it is you. Replies that came with a page or a generated picture can
// be looked at again (in the same kind of sandboxed frame) or saved as a file.

const $ = (id) => document.getElementById(id);

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const dayOf = (ts) => new Date(ts).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const timeOf = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

function money(usd) {
  return usd >= 1 ? usd.toFixed(2) : usd >= 0.01 ? usd.toFixed(3) : usd.toFixed(4);
}

/**
 * @param {{ joe: object, name: () => string, toast: (text: string) => void, onChange: () => void }} deps
 */
export function createHistory({ joe, name, toast, onChange }) {
  const panel = $('history');
  const list = $('history-list'); // the scrolling area
  const holder = $('history-rows');
  const status = $('history-status');
  const older = $('history-older');
  const preview = $('history-preview');
  const frameHolder = $('history-frame');

  let open = false;
  let unlocking = false;
  let oldest = 0;
  let firstDay = '';
  let previewId = null;

  function commandRow(entry) {
    const row = element('div', `h-command ${entry.approved && entry.exitCode === 0 ? '' : 'off'}`);
    row.append(element('span', 'prompt', '>_'), element('code', '', entry.command));
    const outcome = !entry.approved ? 'denied' : entry.timedOut ? 'timed out' : `exit ${entry.exitCode ?? '?'}`;
    row.append(element('span', 'outcome', outcome));
    return row;
  }

  function visualRow(message) {
    const row = element('div', 'h-visual');
    const picture = message.visual.type === 'image';
    const title = message.visual.title || (picture ? message.visual.prompt : '') || 'visual';
    row.append(element('span', 'title', picture ? `picture · ${title}` : title));
    if (picture) row.title = message.visual.prompt;
    if (message.visual.stored) {
      const show = element('button', '', 'preview');
      show.type = 'button';
      show.addEventListener('click', () => openPreview(message));
      const save = element('button', '', 'download');
      save.type = 'button';
      save.addEventListener('click', () => download(message.id));
      row.append(show, save);
    } else {
      // A picture from before pictures were kept: only what was asked for is known.
      row.append(element('span', 'gone', 'not stored'));
    }
    return row;
  }

  function messageRow(message) {
    const row = element('div', `h-message ${message.role === 'user' ? 'user' : 'joe'}`);
    const who = element('div', 'who');
    who.append(element('b', '', message.role === 'user' ? 'you' : name()), element('time', '', timeOf(message.ts)));
    const body = element('div', 'body');
    if (message.text) body.append(element('p', '', message.text));
    for (const entry of message.commands) body.append(commandRow(entry));
    if (message.visual) body.append(visualRow(message));
    if (message.cost) body.append(element('div', 'cost', `≈ $${money(message.cost.usd)}${message.cost.unpriced ? ' +' : ''}`));
    row.append(who, body);
    return row;
  }

  /** Builds the rows of one page, with a heading wherever the day changes. */
  function rows(messages, dayBefore) {
    const fragment = document.createDocumentFragment();
    let day = dayBefore;
    for (const message of messages) {
      const current = dayOf(message.ts);
      if (current !== day) {
        fragment.append(element('div', 'h-day', current));
        day = current;
      }
      fragment.append(messageRow(message));
    }
    return fragment;
  }

  async function load(first) {
    older.disabled = true;
    const page = await joe.historyList(first ? 0 : oldest);
    if (!open) return;
    if (!page?.ok) {
      status.textContent = 'the history is locked';
      return;
    }
    if (first && !page.messages.length) status.textContent = 'nothing has been said yet';
    else status.textContent = page.stored ? '' : 'memory offline · only this session is shown';
    if (page.messages.length) {
      const keep = list.scrollHeight - list.scrollTop;
      // Older messages go above; a day heading that now has an earlier message above it is redundant.
      if (dayOf(page.messages[page.messages.length - 1].ts) === firstDay) holder.querySelector('.h-day')?.remove();
      holder.prepend(rows(page.messages, ''));
      firstDay = dayOf(page.messages[0].ts);
      oldest = page.messages[0].ts;
      // Stay where the reader was (the newest messages when the panel opens).
      list.scrollTop = first ? list.scrollHeight : list.scrollHeight - keep;
    }
    older.hidden = !page.more;
    older.disabled = false;
  }

  // --- a stored visual ---------------------------------------------------------

  async function openPreview(message) {
    const result = await joe.historyPreview(message.id);
    if (!open) return;
    if (!result?.ok) {
      toast(result?.message || 'the visual could not be opened');
      return;
    }
    previewId = message.id;
    $('history-preview-title').textContent = result.title;
    const frame = document.createElement('iframe');
    frame.className = 'visual in';
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.src = result.url;
    frameHolder.replaceChildren(frame);
    preview.hidden = false;
  }

  function closePreview() {
    previewId = null;
    preview.hidden = true;
    frameHolder.replaceChildren();
  }

  async function download(id) {
    const result = await joe.historyDownload(id);
    if (result?.ok) toast(`saved ${result.file}`.slice(0, 80));
    else if (!result?.canceled) toast(result?.message || 'the visual could not be saved');
  }

  // --- opening and closing ------------------------------------------------------

  async function show() {
    if (open || unlocking) return;
    unlocking = true;
    const result = await joe.historyUnlock();
    unlocking = false;
    if (!result?.ok) {
      toast(result?.message || 'the history stays closed');
      return;
    }
    open = true;
    oldest = 0;
    firstDay = '';
    holder.replaceChildren();
    status.textContent = 'loading…';
    older.hidden = true;
    panel.hidden = false;
    onChange();
    load(true);
  }

  function close() {
    if (!open) return;
    open = false;
    closePreview();
    panel.hidden = true;
    // Nothing of the conversations stays in the page, and reading them again needs a new check.
    holder.replaceChildren();
    joe.historyLock();
    onChange();
  }

  older.addEventListener('click', () => load(false));
  $('history-close').addEventListener('click', close);
  $('history-preview-back').addEventListener('click', closePreview);
  $('history-preview-download').addEventListener('click', () => previewId && download(previewId));
  panel.addEventListener('mousedown', (event) => {
    if (event.target === panel) close();
  });

  return {
    open: show,
    close,
    isOpen: () => open,
    /** True while the Windows prompt is up. */
    isBusy: () => unlocking,
    /** Esc leaves the preview first, then the panel. */
    escape() {
      if (previewId) closePreview();
      else close();
    },
  };
}
