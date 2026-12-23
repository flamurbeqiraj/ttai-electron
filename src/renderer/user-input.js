export function createUserInput(joe, cancel) {
  const $ = (id) => document.getElementById(id);
  const dialog = $('user-input');
  const form = $('input-form');
  const text = $('input-text');
  const file = $('input-file');
  const send = $('input-send');
  const error = $('input-error');
  let pending = null;

  function setError(message = '') {
    error.textContent = message;
    error.hidden = !message;
  }

  function updateSend() {
    send.disabled = !pending || pending.sending || (pending.kind === 'text' ? !text.value.trim() : !file.files.length);
  }

  function show(event) {
    pending = { ...event, sending: false };
    form.reset();
    const isFile = event.kind === 'file';
    $('input-kind').textContent = isFile ? 'Upload a file' : 'Paste or type';
    $('input-prompt').textContent = event.prompt;
    $('input-hint').textContent = !isFile
      ? `Up to ${event.textLimit.toLocaleString()} characters.`
      : event.mediaExtensions.length
        ? 'UTF-8 text up to 96 KB. PDF, Word, PowerPoint, Excel, PNG, JPEG, and WebP up to 10 MB.'
        : 'UTF-8 text files up to 96 KB, including CSV, logs, and code.';
    text.hidden = isFile;
    file.hidden = !isFile;
    text.disabled = file.disabled = false;
    setError();
    updateSend();
    if (!dialog.open) dialog.showModal();
    (isFile ? file : text).focus();
  }

  function hide(inputId) {
    if (!pending || (inputId !== undefined && inputId !== pending.inputId)) return;
    pending = null;
    form.reset();
    setError();
    dialog.close();
  }

  form.addEventListener('input', () => {
    setError();
    updateSend();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (send.disabled || !pending) return;
    const request = pending;
    request.sending = true;
    text.disabled = file.disabled = true;
    setError();
    updateSend();
    try {
      let submission = { text: text.value };
      if (request.kind === 'file') {
        const selected = file.files[0];
        const extension = selected.name.slice(selected.name.lastIndexOf('.')).toLowerCase();
        const media = request.mediaExtensions.includes(extension);
        if (selected.size > (media ? request.mediaFileLimit : request.textFileLimit)) {
          throw new Error(media ? 'Choose a file no larger than 10 MB.' : 'Choose a text file no larger than 96 KB.');
        }
        submission = { file: { name: selected.name, data: await selected.arrayBuffer() } };
      } else if (submission.text.length > request.textLimit) {
        throw new Error(`Use at most ${request.textLimit.toLocaleString()} characters.`);
      }
      if (pending !== request) return;
      const result = await joe.submitInput(request.inputId, submission);
      if (result.ok) hide(request.inputId);
      else if (pending === request) setError(result.message || 'Could not send your input. Try again.');
    } catch (err) {
      if (pending === request) setError(err.message || 'Could not send your input. Try again.');
    } finally {
      if (pending === request) {
        request.sending = false;
        text.disabled = file.disabled = false;
        updateSend();
      }
    }
  });
  $('input-cancel').addEventListener('click', cancel);
  // The window routes Escape through the same cancellation path as the button.
  dialog.addEventListener('cancel', (event) => event.preventDefault());
  return { show, hide, isOpen: () => dialog.open };
}
