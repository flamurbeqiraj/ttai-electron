'use strict';
const { MongoClient, ObjectId } = require('mongodb');

const RETRY_MS = 15000;
const RAM_LIMIT = 40;

/**
 * MongoDB-backed storage with two collections:
 *   messages - the full chat history
 *   memories - the "side memory": only facts worth keeping, with embeddings
 *   phrases  - spoken phrases understood without a model (see phrases.js)
 * If MongoDB is unreachable the app keeps working with an in-RAM history and
 * reconnects automatically once the server is back.
 */
class Store {
  constructor(getConfig, onStatus = () => {}) {
    this.getConfig = getConfig;
    this.onStatus = onStatus;
    this.client = null;
    this.database = null;
    this.connecting = null;
    this.retryAt = 0;
    this.online = false;
    this.ram = [];
    this.ramSeq = 0;
  }

  setOnline(online, error = null) {
    if (this.online === online) return;
    this.online = online;
    if (!online && error) console.warn(`[db] MongoDB unavailable: ${error}`);
    this.onStatus({ online, error });
  }

  async db() {
    if (this.database) return this.database;
    if (Date.now() < this.retryAt) return null;
    if (!this.connecting) {
      this.connecting = (async () => {
        const cfg = this.getConfig();
        const client = new MongoClient(cfg.mongoUri, { serverSelectionTimeoutMS: 2500, appName: 'joe' });
        try {
          await client.connect();
          const database = client.db(cfg.mongoDb);
          await database.command({ ping: 1 });
          await database.collection('messages').createIndex({ ts: -1 });
          this.client = client;
          this.database = database;
          this.setOnline(true);
          return database;
        } catch (error) {
          client.close().catch(() => {});
          this.retryAt = Date.now() + RETRY_MS;
          this.setOnline(false, error.message);
          return null;
        } finally {
          this.connecting = null;
        }
      })();
    }
    return this.connecting;
  }

  async run(operation, fallback) {
    const database = await this.db();
    if (!database) return fallback;
    try {
      return await operation(database);
    } catch (error) {
      this.client?.close().catch(() => {});
      this.client = null;
      this.database = null;
      this.retryAt = Date.now() + RETRY_MS;
      this.setOnline(false, error.message);
      return fallback;
    }
  }

  /**
   * One page of the history for the history panel, newest first, without the
   * (large) visual HTML. `before` is the timestamp of the oldest message already shown.
   */
  async messagesPage(before, limit) {
    const fromDb = await this.run(
      (database) =>
        database
          .collection('messages')
          .find(before ? { ts: { $lt: new Date(before) } } : {})
          .project({ 'visual.html': 0 })
          .sort({ ts: -1 })
          .limit(limit)
          .toArray(),
      null,
    );
    if (fromDb) return fromDb.map((message) => ({ ...message, id: String(message._id) }));
    // Without the database only what was said since the app started is known.
    return this.ram
      .filter((message) => !before || message.ts < new Date(before))
      .slice(-limit)
      .reverse()
      .map((message) => ({ ...message, visual: message.visual ? { ...message.visual, html: undefined } : undefined, id: message.rid }));
  }

  /** A single message with everything stored for it, or null. */
  async message(id) {
    if (String(id).startsWith('ram:')) return this.ram.find((message) => message.rid === id) || null;
    if (!ObjectId.isValid(id)) return null;
    return this.run((database) => database.collection('messages').findOne({ _id: new ObjectId(id) }), null);
  }

  async addMessage(message) {
    message.rid = `ram:${++this.ramSeq}`;
    this.ram.push(message);
    if (this.ram.length > RAM_LIMIT) this.ram.shift();
    const { rid, ...stored } = message;
    await this.run((database) => database.collection('messages').insertOne(stored), null);
  }

  /** Most recent messages, oldest first. */
  async recentMessages(limit) {
    const fromDb = await this.run(
      (database) => database.collection('messages').find({}).sort({ ts: -1 }).limit(limit).toArray(),
      null,
    );
    return fromDb ? fromDb.reverse() : this.ram.slice(-limit);
  }

  async memories() {
    return this.run((database) => database.collection('memories').find({}).toArray(), []);
  }

  /** Every memory without its embedding, for the settings panel. */
  async memoryList() {
    return this.run((database) => database.collection('memories').find({}).project({ embedding: 0 }).sort({ updatedAt: -1 }).toArray(), []);
  }

  async insertMemory(content, embedding) {
    const now = new Date();
    return this.run(
      async (database) => {
        await database.collection('memories').insertOne({ content, embedding, createdAt: now, updatedAt: now });
        return true;
      },
      false,
    );
  }

  async replaceMemory(id, content, embedding) {
    if (!ObjectId.isValid(id)) return false;
    return this.run(
      async (database) => {
        await database
          .collection('memories')
          .updateOne({ _id: new ObjectId(id) }, { $set: { content, embedding, updatedAt: new Date() } });
        return true;
      },
      false,
    );
  }

  async deleteMemories(ids) {
    ids = ids.filter((id) => ObjectId.isValid(id));
    if (!ids.length) return 0;
    return this.run(async (database) => {
      const result = await database.collection('memories').deleteMany({ _id: { $in: ids.map((id) => new ObjectId(id)) } });
      return result.deletedCount;
    }, 0);
  }

  /** Adds phrases that are not in the table yet; existing rows are left as they are. */
  async seedPhrases(list) {
    if (!list.length) return true;
    return this.run(async (database) => {
      const collection = database.collection('phrases');
      await collection.createIndex({ kind: 1, text: 1 }, { unique: true });
      await collection.bulkWrite(
        list.map(({ kind, text, source }) => ({
          updateOne: { filter: { kind, text }, update: { $setOnInsert: { kind, text, source: source || 'preset', createdAt: new Date() } }, upsert: true },
        })),
        { ordered: false },
      );
      return true;
    }, false);
  }

  /** Every stored phrase, or null while the database is unreachable. */
  async phrases() {
    return this.run((database) => database.collection('phrases').find({}).toArray(), null);
  }

  async addPhrase(kind, text) {
    return this.seedPhrases([{ kind, text, source: 'learned' }]);
  }

  async close() {
    await this.client?.close().catch(() => {});
    this.client = null;
    this.database = null;
  }
}

module.exports = { Store };
