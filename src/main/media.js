'use strict';
// Generated pictures are kept as files in <userData>/media, so the history can
// show and export them again. A message only stores the file's name.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const NAME = /^[a-z0-9]+-[a-f0-9]{8}\.png$/;

class Media {
  constructor(dir) {
    this.dir = dir;
  }

  /** @returns {Promise<string>} the name the picture was stored under, '' when it could not be */
  async save(buffer) {
    const name = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.png`;
    try {
      await fs.promises.mkdir(this.dir, { recursive: true });
      await fs.promises.writeFile(path.join(this.dir, name), buffer);
      return name;
    } catch (error) {
      console.warn(`[media] the picture could not be stored: ${error.message}`);
      return '';
    }
  }

  /** Only names this class made up are looked for, never a path. */
  exists(name) {
    return NAME.test(String(name || '')) && fs.existsSync(path.join(this.dir, name));
  }

  /** @returns {Promise<Buffer | null>} */
  async read(name) {
    if (!NAME.test(String(name || ''))) return null;
    try {
      return await fs.promises.readFile(path.join(this.dir, name));
    } catch {
      return null;
    }
  }
}

module.exports = { Media };
