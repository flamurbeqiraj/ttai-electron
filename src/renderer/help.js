// "How it works": a short guide behind the question mark next to the gear.
// It needs no Windows check, because it shows nothing personal.

const $ = (id) => document.getElementById(id);

/**
 * @param {{ name: () => string }} deps
 */
export function createHelp({ name }) {
  const panel = $('help');
  let open = false;

  function close() {
    open = false;
    panel.hidden = true;
  }

  $('help-close').addEventListener('click', close);
  // A click beside the card closes it too.
  panel.addEventListener('click', (event) => {
    if (event.target === panel) close();
  });

  return {
    open() {
      for (const el of panel.querySelectorAll('[data-name]')) el.textContent = name();
      open = true;
      panel.hidden = false;
      $('help-body').scrollTop = 0;
    },
    close,
    isOpen: () => open,
  };
}
