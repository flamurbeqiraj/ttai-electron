'use strict';
const path = require('node:path');

const MEDIA_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

function inputOptions(kind, richFiles) {
  return {
    kind,
    textLimit: 20_000,
    textFileLimit: 96 * 1024,
    mediaFileLimit: 10 * 1024 * 1024,
    mediaExtensions: richFiles ? Object.keys(MEDIA_TYPES) : [],
  };
}

/** Validate an explicit submission and format its output for the model tool call. */
function submittedInput(options, submission) {
  if (options.kind === 'text') {
    const text = submission?.text;
    if (typeof text !== 'string' || !text.trim()) throw new Error('Enter or paste some text first.');
    if (text.length > options.textLimit) throw new Error(`Use at most ${options.textLimit.toLocaleString()} characters.`);
    return JSON.stringify({ text });
  }

  const file = submission?.file;
  const filename = typeof file?.name === 'string' ? path.win32.basename(file.name) : '';
  if (!filename || !(file.data instanceof ArrayBuffer)) throw new Error('Choose a file first.');
  if (!file.data.byteLength) throw new Error('The file is empty. Choose another file.');
  const extension = path.extname(filename).toLowerCase();
  const mime = options.mediaExtensions.includes(extension) ? MEDIA_TYPES[extension] : null;
  if (mime) {
    if (file.data.byteLength > options.mediaFileLimit) throw new Error('Choose a file no larger than 10 MB.');
    const url = `data:${mime};base64,${Buffer.from(file.data).toString('base64')}`;
    if (mime.startsWith('image/')) {
      return [
        { type: 'input_text', text: JSON.stringify({ filename }) },
        { type: 'input_image', image_url: url, detail: 'auto' },
      ];
    }
    return [{ type: 'input_file', filename, file_data: url }];
  }

  if (file.data.byteLength > options.textFileLimit) throw new Error('Choose a text file no larger than 96 KB.');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(file.data);
  } catch {
    throw new Error('This file format is unsupported. Choose a supported file or a UTF-8 text file.');
  }
  if (text.includes('\0')) throw new Error('This file format is unsupported. Choose a supported file or a UTF-8 text file.');
  if (!text.trim()) throw new Error('The file does not contain any text.');
  return JSON.stringify({ filename, text });
}

module.exports = { inputOptions, submittedInput };
