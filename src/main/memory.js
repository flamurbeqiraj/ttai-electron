'use strict';
const { cosine, lexicalScore } = require('./text');

const RECALL_LIMIT = 8;
const RECALL_MIN_SCORE = 0.25;
// Below this size every memory fits in the prompt, so nothing can be missed by ranking.
const RECALL_ALL_BELOW = 25;
const DUPLICATE_SCORE = 0.9;

/**
 * Long-term "side memory". Entries are detailed, self-contained facts chosen by
 * the model; they are ranked against a query with embeddings (keyword overlap
 * when embeddings are unavailable).
 */
class Memory {
  /**
   * @param {import('./db').Store} store
   * @param {(texts: string[]) => Promise<number[][]>} embed
   */
  constructor(store, embed) {
    this.store = store;
    this.embed = embed;
  }

  async embedOne(text) {
    try {
      const [vector] = await this.embed([text]);
      return vector || null;
    } catch (error) {
      console.warn(`[memory] embedding failed, using keyword matching: ${error.message}`);
      return null;
    }
  }

  score(queryText, queryVector, entry) {
    if (queryVector && Array.isArray(entry.embedding) && entry.embedding.length === queryVector.length) {
      return cosine(queryVector, entry.embedding);
    }
    return lexicalScore(queryText, entry.content);
  }

  /** Returns the entries most relevant to `query`, best first. */
  async recall(query) {
    const entries = await this.store.memories();
    if (!entries.length) return [];
    const queryVector = await this.embedOne(query);
    const ranked = entries
      .map((entry) => ({
        id: String(entry._id),
        content: entry.content,
        updatedAt: entry.updatedAt,
        score: this.score(query, queryVector, entry),
      }))
      .sort((a, b) => b.score - a.score);
    if (entries.length <= RECALL_ALL_BELOW) return ranked;
    return ranked.filter((entry) => entry.score >= RECALL_MIN_SCORE).slice(0, RECALL_LIMIT);
  }

  /** Stores new facts; a fact that restates an existing entry replaces it instead of duplicating it. */
  async save(facts) {
    let saved = 0;
    for (const fact of facts) {
      const content = String(fact || '').trim();
      if (!content) continue;
      const vector = await this.embedOne(content);
      const entries = await this.store.memories();
      let duplicate = null;
      if (vector) {
        for (const entry of entries) {
          if (Array.isArray(entry.embedding) && cosine(vector, entry.embedding) >= DUPLICATE_SCORE) duplicate = entry;
        }
      } else {
        duplicate = entries.find((entry) => entry.content.trim().toLowerCase() === content.toLowerCase()) || null;
      }
      const ok = duplicate
        ? await this.store.replaceMemory(String(duplicate._id), content, vector)
        : await this.store.insertMemory(content, vector);
      if (ok) saved++;
    }
    return saved;
  }

  /** Everything stored, newest first, for the settings panel. */
  async list() {
    const entries = await this.store.memoryList();
    return entries.map((entry) => ({ id: String(entry._id), content: String(entry.content || ''), updatedAt: entry.updatedAt ? new Date(entry.updatedAt).getTime() : 0 }));
  }

  /** A fact the user typed in. @returns {Promise<boolean>} */
  async add(content) {
    return this.store.insertMemory(content, await this.embedOne(content));
  }

  /** A fact the user rewrote. @returns {Promise<boolean>} */
  async update(id, content) {
    return this.store.replaceMemory(id, content, await this.embedOne(content));
  }

  async forget(ids) {
    return this.store.deleteMemories(ids);
  }
}

module.exports = { Memory };
