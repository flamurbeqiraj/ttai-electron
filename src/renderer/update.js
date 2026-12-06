// The update panel behind the arrow next to the question mark: which version
// this is, whether a newer one is out, and the button that installs it.
// It needs no Windows check: it shows nothing personal and installs only the
// project's own release.

const $ = (id) => document.getElementById(id);

function ago(ts) {
  const minutes = Math.round((Date.now() - ts) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} h ago` : new Date(ts).toLocaleDateString();
}

/**
 * @param {{ joe: object, name: () => string, onChange: () => void }} deps
 */
export function createUpdate({ joe, name, onChange }) {
  const panel = $('update');
  const button = $('update-action');
  const status = $('update-status');
  const notes = $('update-notes');
  const bar = $('update-progress');
  let open = false;
  let state = null;

  const working = () => ['checking', 'downloading', 'installing'].includes(state?.status);

  function render() {
    // The arrow in the corner lights up when there is something to install.
    $('update-button').classList.toggle('available', state?.status === 'available');
    $('update-button').title = state?.status === 'available' ? `Version ${state.latest} is available` : 'Updates';
    if (!open || !state) return;

    $('update-version').textContent = `Version ${state.current}`;
    let text = '';
    let kind = '';
    let action = 'check for updates';
    switch (state.status) {
      case 'checking':
        text = 'checking…';
        break;
      case 'current':
        text = `this is the newest version · checked ${ago(state.checkedAt)}`;
        kind = 'ok';
        break;
      case 'available':
        text = `version ${state.latest} is available`;
        kind = 'ok';
        action = state.blocked ? 'check again' : `update to ${state.latest}`;
        break;
      case 'downloading':
        text = `downloading version ${state.latest} · ${state.percent} %`;
        action = 'downloading…';
        break;
      case 'installing':
        text = `installing version ${state.latest} · ${name()} closes and comes back by itself`;
        action = 'installing…';
        break;
      default:
        break;
    }
    if (state.message) {
      text = text ? `${text}\n${state.message}` : state.message;
      kind = 'bad';
    } else if (state.status === 'available' && state.blocked) {
      text = `${text}\n${state.blocked}`;
    }
    status.className = `status ${kind}`;
    status.textContent = text;
    button.textContent = action;
    button.disabled = working();
    button.classList.toggle('primary', state.status === 'available' && !state.blocked);
    bar.hidden = state.status !== 'downloading' && state.status !== 'installing';
    bar.firstElementChild.style.width = `${state.percent}%`;
    notes.hidden = !(state.status === 'available' && state.notes);
    notes.textContent = state.notes || '';
  }

  function apply(next) {
    if (!next) return;
    state = next;
    render();
    onChange();
  }

  async function act() {
    if (!state || working()) return;
    const install = state.status === 'available' && !state.blocked;
    apply(await (install ? joe.updateInstall() : joe.updateCheck()));
  }

  function close() {
    open = false;
    panel.hidden = true;
    onChange();
  }

  button.addEventListener('click', act);
  $('update-close').addEventListener('click', close);
  // A click beside the card closes it too.
  panel.addEventListener('click', (event) => {
    if (event.target === panel) close();
  });
  joe.updateState().then(apply);

  return {
    /** Opens the panel; looks for a new version unless one is known or it was just looked for. */
    async open() {
      open = true;
      panel.hidden = false;
      apply(await joe.updateState());
      if (state && (state.status === 'idle' || state.status === 'error' || (state.status === 'current' && Date.now() - state.checkedAt > 60_000))) apply(await joe.updateCheck());
      button.focus();
    },
    close,
    apply,
    isOpen: () => open,
    /** True while an update is being fetched or installed: the window stays. */
    isBusy: () => state?.status === 'downloading' || state?.status === 'installing',
  };
}
