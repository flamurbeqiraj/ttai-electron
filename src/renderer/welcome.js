// The first start: the assistant asks what it should be called. The answer
// becomes its name and the wake phrase ("Hey <name>"). It cannot be skipped,
// because without a name there is nothing to listen for.

const $ = (id) => document.getElementById(id);

/**
 * @param {{ joe: object, onName: (name: { assistantName: string, wakePhrase: string }) => void }} deps
 */
export function createWelcome({ joe, onName }) {
  const panel = $('welcome');
  const input = $('welcome-input');
  const status = $('welcome-status');
  const HINT = 'This is the name you wake me with.';
  let open = false;
  let saving = false;

  function setStatus(text, kind = '') {
    status.className = `status ${kind}`;
    status.textContent = text;
  }

  async function save() {
    if (!open || saving) return;
    if (!input.value.trim()) {
      setStatus('Type a name first.', 'bad');
      input.focus();
      return;
    }
    saving = true;
    setStatus('checking…');
    const result = await joe.setName(input.value);
    saving = false;
    if (!result?.ok) {
      setStatus(result?.message || 'That name could not be used.', 'bad');
      input.focus();
      return;
    }
    open = false;
    panel.hidden = true;
    onName(result);
  }

  input.addEventListener('input', () => {
    const typed = input.value.trim();
    setStatus(typed ? `You will wake me by saying “Hey ${typed}”.` : HINT);
  });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    save();
  });
  $('welcome-save').addEventListener('click', save);

  return {
    open() {
      open = true;
      input.value = '';
      setStatus(HINT);
      panel.hidden = false;
      input.focus();
    },
    isOpen: () => open,
  };
}
