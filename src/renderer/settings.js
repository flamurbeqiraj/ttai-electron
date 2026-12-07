// The settings panel, opened only after Windows has confirmed it is you. Three tabs:
//   Name   - what the assistant is called (and so the wake phrase, "Hey <name>")
//   AI     - where the models run, the API key (masked; shown only after another
//            Windows check) and one searchable model dropdown per task
//   Memory - everything the assistant has kept, to read, correct, add and delete

const $ = (id) => document.getElementById(id);
const REVEAL_MS = 30_000;
const MENU_MAX_HEIGHT = 380;
const MENU_MIN_HEIGHT = 200;
const SAVED_FLASH_MS = 520;
const DELETE_CONFIRM_MS = 3000;
const TABS = ['name', 'ai', 'memory'];

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const CHEVRON = (() => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M6 9l6 6 6-6');
  svg.appendChild(path);
  return svg;
})();

/** "Hey Nova", as it is said. */
export function wakeWords(phrase) {
  return String(phrase || '')
    .split(' ')
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ');
}

/**
 * @param {{ joe: object, info: () => object, toast: (text: string) => void, onChange: () => void, onName: (name: { assistantName: string, wakePhrase: string }) => void }} deps
 *   `info()` is the app state object from the main process; it is kept up to date here.
 *   `onName` is called when the assistant was renamed.
 */
export function createSettings({ joe, info, toast, onChange, onName }) {
  const input = $('key-input');
  const status = $('key-status');
  const reveal = $('key-reveal');
  const menu = $('model-menu');
  const search = $('model-search');
  const list = $('model-list');

  const nameInput = $('name-input');
  const nameStatus = $('name-status');
  const memoryNew = $('memory-new');
  const memoryList = $('memory-list');
  const memoryStatus = $('memory-status');

  let open = false;
  let unlocking = false;
  let tab = 'name';
  let memories = null; // null until loaded
  let memorySeq = 0;
  let data = null;
  let loadSeq = 0;
  // 'empty' no key stored · 'masked' stars · 'shown' the real key · 'edit' the user is typing a new one
  let keyMode = 'empty';
  // Whose key the field shows: OpenAI's, or Gemini's while Gemini is chosen.
  let keyProvider = '';
  let revealTimer = 0;
  let picker = null; // { row, button, options, active }
  let closing = 0; // timer while the "saved" glow plays

  // --- tabs ------------------------------------------------------------------

  function showTab(next) {
    closeMenu();
    tab = TABS.includes(next) ? next : 'name';
    for (const button of $('settings-tabs').children) button.setAttribute('aria-selected', String(button.dataset.tab === tab));
    for (const panel of $('settings').querySelectorAll('.tab-panel')) panel.hidden = panel.dataset.panel !== tab;
    if (tab === 'memory' && !memories) loadMemories();
    if (tab === 'name') nameInput.focus();
    else if (tab === 'ai' && !info().hasKey) input.focus();
  }

  // --- name ------------------------------------------------------------------

  function setNameStatus(text, kind = '') {
    nameStatus.className = `status ${kind}`;
    nameStatus.textContent = text;
  }

  function showName() {
    nameInput.value = info().assistantName;
    setNameStatus(`say “${wakeWords(info().wakePhrase)}” to wake me`);
  }

  const nameChanged = () => nameInput.value.trim() !== '' && nameInput.value.trim() !== info().assistantName;

  async function saveName() {
    if (!nameChanged()) {
      showName();
      return;
    }
    setNameStatus('checking…');
    const result = await joe.setName(nameInput.value);
    if (!open) return;
    if (!result?.ok) {
      setNameStatus(result?.message || 'the name could not be changed', 'bad');
      return;
    }
    onName(result);
    nameInput.value = result.assistantName;
    setNameStatus(`saved · say “${wakeWords(result.wakePhrase)}” to wake me`, 'ok');
  }

  // --- memories --------------------------------------------------------------

  const dateOf = (ts) => (ts ? new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '');

  /** A text box that is as tall as what is written in it. */
  function fit(area) {
    area.style.height = 'auto';
    area.style.height = `${Math.min(area.scrollHeight + 2, 220)}px`;
  }

  function textButton(label, onClick, className = '') {
    const button = element('button', className, label);
    button.type = 'button';
    button.addEventListener('click', onClick);
    return button;
  }

  function memoryRow(memory) {
    const row = element('div', 'memory');
    const text = element('p', '', memory.content);
    const foot = element('div', 'foot');
    const date = element('time', '', dateOf(memory.updatedAt));

    const view = () => {
      const remove = textButton('delete', () => {
        // The first click arms the button, the second one deletes.
        if (remove.classList.contains('armed')) removeMemory(memory, row);
        else {
          remove.classList.add('armed');
          remove.textContent = 'really delete?';
          setTimeout(() => {
            remove.classList.remove('armed');
            remove.textContent = 'delete';
          }, DELETE_CONFIRM_MS);
        }
      });
      foot.replaceChildren(date, textButton('edit', edit), remove);
      row.replaceChildren(text, foot);
    };

    const edit = () => {
      const area = element('textarea', 'field');
      area.maxLength = 2000;
      area.spellcheck = false;
      area.value = memory.content;
      const save = async () => {
        const content = area.value.trim();
        if (!content || content === memory.content) {
          view();
          return;
        }
        const result = await joe.memorySave({ id: memory.id, content });
        if (!result?.ok) {
          toast(result?.message || 'the memory could not be saved');
          return;
        }
        toast('memory updated');
        loadMemories();
      };
      area.addEventListener('input', () => fit(area));
      area.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          save();
        }
      });
      // Esc leaves the edit, not the panel (see escape()).
      row.cancelEdit = view;
      foot.replaceChildren(date, textButton('save', save, 'primary'), textButton('cancel', view));
      row.replaceChildren(area, foot);
      fit(area);
      area.focus();
      area.setSelectionRange(area.value.length, area.value.length);
    };

    view();
    return row;
  }

  function renderMemories(online) {
    const count = memories.length;
    memoryStatus.textContent = !online ? 'memory offline · MongoDB is not running' : `${count} ${count === 1 ? 'memory' : 'memories'}`;
    memoryStatus.className = online ? '' : 'bad';
    if (count) memoryList.replaceChildren(...memories.map(memoryRow));
    else memoryList.replaceChildren(element('div', 'none', online ? `nothing yet · tell ${info().assistantName} to remember something, or add it above` : 'memories are kept in MongoDB, which cannot be reached right now'));
  }

  async function loadMemories() {
    const seq = ++memorySeq;
    if (!memories) memoryList.replaceChildren(element('div', 'none', 'loading…'));
    const result = await joe.memoryList();
    if (seq !== memorySeq || !open) return;
    if (!result?.ok) {
      memoryList.replaceChildren(element('div', 'none', 'the memories are locked'));
      return;
    }
    memories = result.memories;
    renderMemories(result.online);
  }

  async function removeMemory(memory, row) {
    const result = await joe.memoryDelete(memory.id);
    if (!result?.ok) {
      toast(result?.message || 'the memory could not be deleted');
      return;
    }
    row.remove();
    toast('memory deleted');
    loadMemories();
  }

  async function addMemory() {
    const content = memoryNew.value.trim();
    if (!content) return;
    const result = await joe.memorySave({ content });
    if (!open) return;
    if (!result?.ok) {
      toast(result?.message || 'the memory could not be saved');
      return;
    }
    memoryNew.value = '';
    fit(memoryNew);
    toast('memory added');
    loadMemories();
  }

  // --- API key ---------------------------------------------------------------

  function setStatus(text, kind = '') {
    status.className = `status ${kind}`;
    status.textContent = text;
  }

  /** The key field belongs to one provider; this names it and says where a key comes from. */
  function showKeyField() {
    const state = info();
    keyProvider = state.keyProvider || 'openai';
    $('key-label').textContent = `${state.keyLabel || 'OpenAI'} API key`;
    input.placeholder = keyProvider === 'gemini' ? 'paste your Gemini key' : 'sk-…';
    showMasked();
    if (state.hasKey) setStatus('stored encrypted on this PC · type to replace it');
    else setStatus(keyProvider === 'gemini' ? 'paste your key and press Enter · a free one comes from aistudio.google.com/apikey' : 'paste your key and press Enter');
  }

  function showMasked() {
    clearTimeout(revealTimer);
    const state = info();
    keyMode = state.hasKey ? 'masked' : 'empty';
    input.type = state.hasKey ? 'text' : 'password';
    input.value = state.hasKey ? state.keyMask : '';
    reveal.hidden = !state.hasKey;
    reveal.classList.remove('shown');
    reveal.setAttribute('aria-label', 'Show the key');
  }

  async function toggleReveal() {
    if (keyMode === 'shown') {
      showMasked();
      setStatus('stored encrypted on this PC');
      return;
    }
    reveal.disabled = true;
    setStatus('confirm with Windows to show the key…');
    const result = await joe.revealKey();
    reveal.disabled = false;
    if (!open) return;
    if (!result.ok) {
      setStatus(result.message, 'bad');
      return;
    }
    keyMode = 'shown';
    input.type = 'text';
    input.value = result.key;
    reveal.classList.add('shown');
    reveal.setAttribute('aria-label', 'Hide the key');
    setStatus(`shown for ${REVEAL_MS / 1000} seconds`);
    clearTimeout(revealTimer);
    revealTimer = setTimeout(() => {
      if (keyMode !== 'shown') return;
      showMasked();
      setStatus('stored encrypted on this PC');
    }, REVEAL_MS);
  }

  /** Typing or pasting over the stars starts a new key instead of editing the mask. */
  function startEditing() {
    if (keyMode === 'edit' || keyMode === 'empty') return;
    clearTimeout(revealTimer);
    keyMode = 'edit';
    input.value = '';
    input.type = 'password';
    reveal.hidden = true;
    setStatus('paste the new key and press Enter');
  }

  async function saveKey() {
    if (keyMode === 'masked' || keyMode === 'shown' || !input.value.trim()) return;
    setStatus('checking…');
    const result = await joe.setKey(input.value);
    if (!result.ok) {
      setStatus(result.message, 'bad');
      return;
    }
    Object.assign(info(), { hasKey: true, keyHint: result.keyHint, keyMask: result.keyMask, canListen: result.canListen });
    showMasked();
    if (result.warnings.length) {
      setStatus(`saved ${result.keyHint}\n${result.warnings.join('\n')}`);
    } else {
      setStatus(`saved and verified ${result.keyHint}`, 'ok');
      setTimeout(() => {
        if (open && keyMode === 'masked' && !picker) close();
      }, 900);
    }
    load(false);
    onChange();
  }

  // --- provider and models ---------------------------------------------------

  function renderProviders() {
    const holder = $('provider-switch');
    holder.replaceChildren(
      ...data.providers.map((provider) => {
        const button = element('button', '', provider.label);
        button.type = 'button';
        button.setAttribute('role', 'radio');
        button.setAttribute('aria-checked', String(provider.id === data.provider));
        button.addEventListener('click', async () => {
          if (provider.id === data.provider) return;
          closeMenu();
          apply(await joe.setProvider(provider.id));
        });
        return button;
      }),
    );

    const active = data.providers.find((provider) => provider.id === data.provider);
    const tiers = $('tier-switch');
    tiers.hidden = !data.tier;
    tiers.replaceChildren(
      ...(data.tier ? [['free', 'Free tier'], ['paid', 'Paid tier']] : []).map(([id, label]) => {
        const button = element('button', '', label);
        button.type = 'button';
        button.setAttribute('role', 'radio');
        button.setAttribute('aria-checked', String(id === data.tier));
        button.addEventListener('click', async () => {
          if (id === data.tier) return;
          closeMenu();
          apply(await joe.setTier(id));
        });
        return button;
      }),
    );
    const line = $('provider-status');
    const parts = [];
    let bad = false;
    if (data.error) {
      parts.push(data.error);
      bad = true;
    } else if (!active.local) {
      parts.push(active.online ? `${active.count} models available to your key` : active.error);
      if (data.tier === 'free') parts.push('Free tier: no cost, lower limits, and Google may use what you send to improve its products. Pictures and web search need the paid tier.');
      else if (data.tier === 'paid') parts.push('Paid tier: Google bills your project per use; pictures and web search included.');
    } else if (active.online) {
      parts.push(`${active.label} is running at ${active.address} · ${active.count} model${active.count === 1 ? '' : 's'} downloaded`);
    } else {
      parts.push(`${active.label} is not running at ${active.address}`);
      bad = true;
    }
    const borrowed = data.roles.filter((role) => role.borrowed).map((role) => role.label.toLowerCase());
    if (borrowed.length) {
      const names = borrowed.length > 1 ? `${borrowed.slice(0, -1).join(', ')} and ${borrowed.at(-1)}` : borrowed[0];
      const them = borrowed.length > 1 ? 'them' : 'it';
      const why = active.local ? `${active.label} has no API for ${them}` : `the free tier does not include ${them}`;
      const key = data.openaiKey ? '' : active.local ? ' and need your key' : ' and need an OpenAI key (choose OpenAI to enter one)';
      parts.push(`${names[0].toUpperCase()}${names.slice(1)} ${borrowed.length > 1 ? 'stay' : 'stays'} on OpenAI${key}: ${why}.`);
    }
    line.className = bad ? 'bad' : '';
    line.replaceChildren(document.createTextNode(parts.join(' · ')));
    if (active.local) {
      const retry = element('button', '', 'refresh');
      retry.type = 'button';
      retry.addEventListener('click', () => load(true));
      line.appendChild(retry);
    }
  }

  function rowFlag(row) {
    if (row.paidOnly) return 'paid tier only';
    if (!row.missing) return '';
    // The built-in voice fetches itself; a server's model is fetched by hand.
    if (row.role === 'tts' && row.value.startsWith('kokoro')) return 'downloads on first use';
    return row.cloud ? 'unavailable' : 'not downloaded';
  }

  function renderRows() {
    $('model-rows').replaceChildren(
      ...data.roles.map((row) => {
        const holder = element('div', 'model-row');
        const role = element('div', 'role', row.label);
        role.title = row.hint;
        role.appendChild(element('small', row.borrowed ? 'borrowed' : '', row.providerLabel));
        const button = element('button', 'model-pick');
        button.type = 'button';
        button.dataset.role = row.role;
        button.title = row.hint;
        button.appendChild(element('span', 'name', row.value));
        const flag = rowFlag(row);
        if (flag) button.appendChild(element('span', 'flag', flag));
        button.appendChild(CHEVRON.cloneNode(true));
        button.addEventListener('click', () => (picker?.row.role === row.role ? closeMenu() : openMenu(row, button)));
        holder.append(role, button);
        return holder;
      }),
    );
  }

  function apply(next) {
    if (!next) return;
    data = next;
    Object.assign(info(), { hasKey: next.hasKey, canListen: next.canListen, keyMask: next.keyMask, keyHint: next.keyHint, keyProvider: next.keyProvider, keyLabel: next.keyLabel });
    // Another provider was chosen: the field now holds that provider's key.
    if (next.keyProvider !== keyProvider) showKeyField();
    else if (keyMode === 'empty' && next.hasKey) showMasked();
    renderProviders();
    renderRows();
    onChange();
  }

  async function load(refresh) {
    const seq = ++loadSeq;
    if (!data) $('model-rows').replaceChildren(element('div', 'loading', 'loading models…'));
    const next = await joe.getSettings({ refresh });
    if (seq === loadSeq && open) apply(next);
  }

  // --- the model dropdown ----------------------------------------------------

  function matches(option, words) {
    const text = `${option.id} ${option.note}`.toLowerCase();
    return words.every((word) => text.includes(word));
  }

  function renderMenu() {
    const { row } = picker;
    const query = search.value.trim();
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const suggested = row.suggested.filter((option) => matches(option, words));
    const all = row.all.filter((option) => matches(option, words));
    const options = [];
    const nodes = [];

    const add = (option) => {
      const node = element('div', 'opt');
      node.setAttribute('role', 'option');
      if (option.id === row.value) node.classList.add('selected');
      if (option.installed === false) node.classList.add('missing');
      node.appendChild(element('span', 'id', option.label || option.id));
      const note = [option.note, option.date].filter(Boolean).join(' · ');
      if (note) node.appendChild(element('span', 'note', note));
      node.title = option.pull ? `${option.id} — get it with: ${option.pull}` : option.id;
      const index = options.push(option) - 1;
      node.addEventListener('mousemove', () => setActive(index, false));
      node.addEventListener('click', () => choose(option));
      nodes.push(node);
    };

    if (suggested.length) {
      nodes.push(element('div', 'group', `Suggested for ${row.label.toLowerCase()}`));
      suggested.forEach(add);
      nodes.push(element('div', 'divider'));
    }
    nodes.push(element('div', 'group', `${row.allTitle} · newest first`));
    if (all.length) all.forEach(add);
    else nodes.push(element('div', 'none', row.all.length ? 'nothing matches' : row.allTitle === 'Downloaded' ? 'nothing downloaded, or the server is not running' : 'the model list is not available'));

    // Any model can be entered by name, e.g. one that has not been downloaded yet.
    if (query && ![...row.suggested, ...row.all].some((option) => option.id === query)) {
      nodes.push(element('div', 'divider'));
      add({ id: query, label: `use “${query}”`, note: 'typed name', date: '' });
    }

    picker.options = options;
    picker.nodes = nodes.filter((node) => node.classList.contains('opt'));
    list.replaceChildren(...nodes);
    const current = options.findIndex((option) => option.id === row.value);
    setActive(words.length ? 0 : Math.max(0, current), true);
  }

  function setActive(index, scroll) {
    if (!picker || !picker.nodes.length) return;
    picker.active = Math.max(0, Math.min(picker.nodes.length - 1, index));
    picker.nodes.forEach((node, at) => node.classList.toggle('active', at === picker.active));
    if (scroll) picker.nodes[picker.active].scrollIntoView({ block: 'nearest' });
  }

  function placeMenu() {
    const rect = picker.button.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom - 14;
    const above = rect.top - 50;
    const up = below < MENU_MIN_HEIGHT && above > below;
    menu.style.left = `${rect.left}px`;
    menu.style.width = `${rect.width}px`;
    menu.style.maxHeight = `${Math.min(MENU_MAX_HEIGHT, up ? above : below)}px`;
    menu.style.top = up ? '' : `${rect.bottom + 6}px`;
    menu.style.bottom = up ? `${window.innerHeight - rect.top + 6}px` : '';
  }

  function openMenu(row, button) {
    closeMenu();
    picker = { row, button, options: [], nodes: [], active: 0 };
    button.classList.add('open');
    search.value = '';
    menu.hidden = false;
    placeMenu();
    renderMenu();
    search.focus();
  }

  function closeMenu() {
    if (!picker) return;
    picker.button.classList.remove('open');
    picker = null;
    menu.hidden = true;
  }

  async function choose(option) {
    const { row, button } = picker;
    closeMenu();
    button.focus();
    if (option.id === row.value) return;
    const next = await joe.setModel({ provider: row.provider, role: row.role, model: option.id });
    apply(next);
    if (next?.error) return;
    // A built-in voice that is not on this PC yet is fetched now; its progress shows as it comes in.
    if (option.installed === false && !option.pull && row.role === 'tts' && option.id.startsWith('kokoro')) toast('downloading the voice (90 MB)…');
    else toast(option.pull ? `not downloaded · run: ${option.pull}` : `${row.label.toLowerCase()} model changed`);
  }

  // --- wiring ----------------------------------------------------------------

  input.addEventListener('beforeinput', startEditing);
  /** Enter / "save": stores a name or key that was typed; everything else is saved as it is changed, so the panel just closes. */
  function confirm() {
    if (closing) return;
    press($('settings-save'));
    if (tab === 'name' && nameChanged()) {
      saveName();
      return;
    }
    if (tab === 'ai' && (keyMode === 'edit' || keyMode === 'empty') && input.value.trim()) {
      saveKey();
      return;
    }
    if (tab === 'memory' && memoryNew.value.trim()) {
      addMemory();
      return;
    }
    // Let the key light up before the panel goes away.
    closing = setTimeout(() => {
      close();
      toast('settings saved');
    }, SAVED_FLASH_MS);
    setStatus('saved', 'ok');
  }

  /** Plays the "key pressed" glow on one of the key hints. */
  function press(key) {
    key.classList.remove('pressed');
    void key.offsetWidth; // restart the animation
    key.classList.add('pressed');
  }

  document.addEventListener('keydown', (event) => {
    if (!open || picker || event.key !== 'Enter' || event.defaultPrevented || event.isComposing) return;
    // Enter on a button (tab, provider, model dropdown, eye) presses that button; a memory being edited saves itself.
    if (event.target instanceof Element && event.target.closest('button, .memory')) return;
    // Shift+Enter is a new line in the "add" box.
    if (event.target === memoryNew && event.shiftKey) return;
    event.preventDefault();
    confirm();
  });
  $('settings-save').addEventListener('click', confirm);
  $('settings-close').addEventListener('click', () => close());
  reveal.addEventListener('click', toggleReveal);

  search.addEventListener('input', renderMenu);
  search.addEventListener('keydown', (event) => {
    if (!picker) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setActive(picker.active + (event.key === 'ArrowDown' ? 1 : -1), true);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const option = picker.options[picker.active];
      if (option) choose(option);
    } else if (event.key === 'Tab') {
      closeMenu();
    }
  });
  document.addEventListener('mousedown', (event) => {
    if (picker && !menu.contains(event.target) && !picker.button.contains(event.target)) closeMenu();
  });
  $('settings').querySelector('[data-panel="ai"]').addEventListener('scroll', closeMenu);
  for (const button of $('settings-tabs').children) button.addEventListener('click', () => showTab(button.dataset.tab));
  nameInput.addEventListener('input', () => {
    const typed = nameInput.value.trim();
    if (typed) setNameStatus(nameChanged() ? `press Enter to be called “${typed}” · you would say “Hey ${typed}”` : `say “${wakeWords(info().wakePhrase)}” to wake me`);
    else setNameStatus('type a name');
  });
  memoryNew.addEventListener('input', () => fit(memoryNew));
  $('memory-add-button').addEventListener('click', addMemory);
  window.addEventListener('resize', closeMenu);
  $('settings').addEventListener('mousedown', (event) => {
    if (event.target === $('settings')) close();
  });

  /** Opens the panel once Windows has confirmed who is asking (not needed while the app is first set up). */
  async function show(first) {
    if (open || unlocking) return;
    unlocking = true;
    const result = await joe.settingsUnlock();
    unlocking = false;
    if (!result?.ok) {
      toast(result?.message || 'the settings stay closed');
      return;
    }
    open = true;
    memories = null;
    $('settings').hidden = false;
    showKeyField();
    showName();
    memoryNew.value = '';
    // Without a key the key is what is missing; otherwise the panel starts at the top.
    showTab(first || (info().canListen ? 'name' : 'ai'));
    onChange();
    load(false);
  }

  function close() {
    if (!open) return;
    closeMenu();
    clearTimeout(closing);
    closing = 0;
    $('settings-save').classList.remove('pressed');
    clearTimeout(revealTimer);
    open = false;
    $('settings').hidden = true;
    // Nothing secret or personal stays in the page once the panel is closed, and opening it again needs a new check.
    input.value = '';
    memoryList.replaceChildren();
    memories = null;
    joe.settingsLock();
    onChange();
  }

  return {
    open: show,
    close,
    isOpen: () => open,
    /** Reads the models again, e.g. after the built-in voice was downloaded. */
    refresh() {
      if (open) load(false);
    },
    /** True while the Windows prompt is up. */
    isBusy: () => unlocking,
    /** Esc closes the dropdown or leaves a memory being edited first, then the panel. */
    escape() {
      const editing = document.activeElement instanceof Element ? document.activeElement.closest('.memory') : null;
      if (picker) {
        const { button } = picker;
        closeMenu();
        button.focus();
      } else if (editing?.cancelEdit) editing.cancelEdit();
      else close();
    },
  };
}
