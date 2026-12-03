'use strict';
// The words the offline wake-word model can hear. A name the model has no
// pronunciation for could never wake the assistant, so a new name is checked
// against this list. The list is the word table stored inside the model's
// grammar (graph/Gr.fst, an OpenFst file) in the model archive.

const fs = require('node:fs');
const zlib = require('node:zlib');
const { promisify } = require('node:util');

const gunzip = promisify(zlib.gunzip);
const SYMBOL_TABLE_MAGIC = 2125658996;
const GRAMMAR_FILE = 'graph/Gr.fst';

/** The named file out of an uncompressed tar archive, or null. */
function tarEntry(tar, suffix) {
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const name = tar.toString('utf8', offset, offset + 100).replace(/\0[\s\S]*$/, '');
    if (!name) break;
    const size = parseInt(tar.toString('latin1', offset + 124, offset + 136).replace(/\0[\s\S]*$/, '').trim(), 8) || 0;
    if (name.endsWith(suffix) && !name.split('/').pop().startsWith('._')) return tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}

/** The first symbol table of an OpenFst file, as a set of lower-case words. */
function symbolTable(fst) {
  const magic = Buffer.alloc(4);
  magic.writeInt32LE(SYMBOL_TABLE_MAGIC);
  let at = fst.indexOf(magic);
  if (at < 0) throw new Error('no word table in the grammar');
  at += 4;
  const text = () => {
    const length = fst.readInt32LE(at);
    if (length < 0 || length > 1000) throw new Error('unexpected word table layout');
    const value = fst.toString('utf8', at + 4, at + 4 + length);
    at += 4 + length;
    return value;
  };
  text(); // the table's name
  at += 8; // next free key
  const count = Number(fst.readBigInt64LE(at));
  at += 8;
  if (count < 1 || count > 5_000_000) throw new Error('unexpected word table size');
  const words = new Set();
  for (let index = 0; index < count; index++) {
    words.add(text().toLowerCase());
    at += 8; // the word's key
  }
  return words;
}

/**
 * @param {string} archive  path of the model (.tar.gz)
 * @returns {Promise<Set<string> | null>} null when the model is missing or cannot be read
 */
async function readVocabulary(archive) {
  try {
    const grammar = tarEntry(await gunzip(await fs.promises.readFile(archive)), GRAMMAR_FILE);
    if (!grammar) throw new Error(`${GRAMMAR_FILE} is not in the model`);
    return symbolTable(grammar);
  } catch (error) {
    console.warn(`[vocab] the wake-word vocabulary could not be read: ${error.message}`);
    return null;
  }
}

module.exports = { readVocabulary, tarEntry, symbolTable };
