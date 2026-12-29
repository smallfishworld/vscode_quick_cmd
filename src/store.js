'use strict';
const { randomUUID } = require('node:crypto');
const { t } = require('./i18n');
const { emptyConfig, validateConfig } = require('./model');
const { loadDefaultConfig } = require('./defaults');
const { setTimeout: delay } = require('node:timers/promises');

/**
 * Change-detection key for the stored file. Writes replace the file atomically,
 * so another window's save always moves the timestamps or the size.
 */
function stampOf(info) {
  const mtime = info.mtimeMs ?? info.mtime;
  const ctime = info.ctimeMs ?? info.ctime;
  return `${mtime ?? ''}:${ctime ?? ''}:${info.size}`;
}

/**
 * One JSON-backed global command collection, isolated to this extension's
 * VS Code global storage directory. No workspace or legacy database access.
 */
class ConfigStore {
  constructor(vscode, context) {
    this.fs = vscode.workspace.fs;
    this.context = context;
    this.baseUri = context.globalStorageUri;
    this.configUri = vscode.Uri.joinPath(this.baseUri, 'config.json');
    this.coordinationUri = vscode.Uri.joinPath(this.baseUri, 'command-writers');
    this.Uri = vscode.Uri;
    this.pending = Promise.resolve();
    this.initialization = null;
    this.cache = undefined;
    // Directories and peer records: UUID-named records are immutable, so each is
    // read from disk once and polling only lists the directory.
    this.directories = new Set();
    this.peerRecords = new Map();
  }
  scopes() {
    return [{ type: 'global', id: 'global', label: t('Global commands') }];
  }
  async publishParticipant(uri, owner) {
    const temporary = this.Uri.joinPath(this.coordinationUri, randomUUID() + '.tmp');
    let published = false;
    try {
      await this.fs.writeFile(temporary, new TextEncoder().encode(JSON.stringify(owner)));
      await this.fs.rename(temporary, uri, { overwrite: false });
      published = true;
    } finally {
      // After the rename the temporary name no longer exists; only a failed
      // publish leaves it behind for a best-effort cleanup.
      if (!published) {
        try { await this.fs.delete(temporary); } catch { /* Write failed entirely. */ }
      }
    }
  }
  /** `self` is this writer's own id: its record is already known, so it is not re-read. */
  async participants(self, owner) {
    // A choosing marker may disappear while its immutable ticket is published.
    // Rescan in that case rather than accepting an incomplete directory snapshot.
    while (true) {
      const result = [];
      const seen = new Set();
      let retry = false;
      for (const [name] of await this.fs.readDirectory(this.coordinationUri)) {
        if (!name.endsWith('.json')) continue;
        const uri = this.Uri.joinPath(this.coordinationUri, name);
        const id = name.split('.')[0];
        seen.add(name);
        let record = id === self ? owner : this.peerRecords.get(name);
        if (!record) {
          try { record = JSON.parse(new TextDecoder().decode(await this.fs.readFile(uri))); }
          catch (error) { if (error.code === 'FileNotFound') { retry = true; break; } throw error; }
          this.peerRecords.set(name, record);
        }
        const peer = record;
        if (!Number.isSafeInteger(peer.pid) || peer.pid <= 0 ||
            !Number.isSafeInteger(peer.ticket) || peer.ticket < 0 ||
            typeof peer.choosing !== 'boolean') {
          throw new Error('Invalid global command storage coordination file.');
        }
        let alive = true;
        try { process.kill(peer.pid, 0); }
        catch (error) { alive = error.code !== 'ESRCH'; }
        if (alive) result.push({ ...peer, id });
        else {
          // UUID filenames are never reused, so cleanup cannot unlink a new owner.
          await this.discard(uri);
        }
      }
      if (retry) continue;
      for (const name of this.peerRecords.keys()) {
        if (!seen.has(name)) this.peerRecords.delete(name);
      }
      return result;
    }
  }
  async discard(uri) {
    try { await this.fs.delete(uri); }
    catch (error) { if (error.code !== 'FileNotFound') throw error; }
  }
  /** Both storage directories outlive every write, so each is created once. */
  async ensureDirectory(uri) {
    if (!this.directories.has(uri.fsPath)) {
      await this.fs.createDirectory(uri);
      this.directories.add(uri.fsPath);
    }
  }
  async exclusive(job) {
    try {
      await this.ensureDirectory(this.coordinationUri);
      return await this.contend(job);
    } catch (error) {
      // A vanished directory or stale peer cache must not poison the next attempt.
      this.directories.clear();
      this.peerRecords.clear();
      throw error;
    }
  }
  async contend(job) {
    const id = randomUUID();
    const choosingUri = this.Uri.joinPath(this.coordinationUri, id + '.choosing.json');
    const ticketUri = this.Uri.joinPath(this.coordinationUri, id + '.ticket.json');
    const owner = { pid: process.pid, choosing: true, ticket: 0 };
    let choosingPublished = false;
    let ticketPublished = false;
    try {
      // Publish distinct immutable records: workspace.fs providers need not
      // replace an existing destination atomically. Keep choosing until the
      // ticket exists, so another writer can never observe a transition gap.
      await this.publishParticipant(choosingUri, owner);
      choosingPublished = true;
      owner.ticket = Math.max(0, ...(await this.participants(id, owner)).map(peer => peer.ticket)) + 1;
      if (!Number.isSafeInteger(owner.ticket)) {
        throw new Error('Invalid global command storage coordination file.');
      }
      owner.choosing = false;
      await this.publishParticipant(ticketUri, owner);
      ticketPublished = true;
      await this.fs.delete(choosingUri);
      choosingPublished = false;
      // The limit bounds waiting on other windows, not this writer's own publishing.
      const deadline = Date.now() + 10000;
      while ((await this.participants(id, owner)).some(peer => peer.id !== id &&
        (peer.choosing || peer.ticket < owner.ticket ||
          (peer.ticket === owner.ticket && peer.id < id)))) {
        if (Date.now() >= deadline) {
          throw new Error('Another window is updating commands. Please retry.');
        }
        await delay(20);
      }
      return await job();
    } finally {
      // Only records this call actually published are removed; deleting a name
      // that was never written or already removed would cost a round trip each.
      if (choosingPublished) await this.discard(choosingUri);
      if (ticketPublished) await this.discard(ticketUri);
    }
  }
  /** Only a missing file means "not yet created"; any other stat failure is an error. */
  async stamp() {
    try {
      return stampOf(await this.fs.stat(this.configUri));
    } catch (error) {
      if (error.code === 'FileNotFound') {
        return 'missing';
      }
      throw error;
    }
  }
  async exists() {
    return (await this.stamp()) !== 'missing';
  }
  /**
   * The current collection without taking the cross-process lock. Reads never
   * need it: the file is only ever replaced atomically, so one stat tells
   * whether the cached copy is still what is on disk.
   */
  async current() {
    const stamp = await this.stamp();
    if (this.cache?.stamp === stamp) {
      return this.cache.config;
    }
    const config = stamp === 'missing' ? emptyConfig() : await this.readStored();
    this.cache = { config, stamp };
    return config;
  }
  /** Called inside the lock right after a write, when the file is exactly `config`. */
  async remember(config) {
    this.cache = { config, stamp: await this.stamp() };
  }
  /** Only a missing file is an empty collection; invalid JSON stays an error. */
  async readStored() {
    let bytes;
    try {
      bytes = await this.fs.readFile(this.configUri);
    } catch (error) {
      if (error.code === 'FileNotFound') {
        return emptyConfig();
      }
      throw error;
    }
    return validateConfig(JSON.parse(new TextDecoder().decode(bytes)));
  }
  /** Write adjacent temporary file then rename, keeping old JSON on failure. */
  async writeStored(config) {
    validateConfig(config);
    await this.ensureDirectory(this.baseUri);
    const temporaryUri = this.Uri.joinPath(this.baseUri, `.config.${randomUUID()}.tmp`);
    try {
      const bytes = new TextEncoder().encode(`${JSON.stringify(config, null, 2)}\n`);
      await this.fs.writeFile(temporaryUri, bytes);
      await this.fs.rename(temporaryUri, this.configUri, { overwrite: true });
    } catch (error) {
      try {
        await this.fs.delete(temporaryUri);
      } catch {
        // Preserve the original error; a temporary-file cleanup is best effort.
      }
      throw error;
    }
  }
  /**
   * Populate the packaged bilingual defaults only when config.json is absent.
   * Existing empty JSON is intentional and must never be overwritten.
   */
  initializeDefaults(locale) {
    if (this.initialization) {
      return this.initialization;
    }
    const task = this.pending.catch(() => {}).then(async () => {
      // An existing collection only needs validating; the lock matters solely
      // when two windows race to create the file.
      if (await this.stamp() !== 'missing') {
        await this.current(); // Report malformed files rather than replacing.
        return false;
      }
      return this.exclusive(async () => {
        if (await this.exists()) {
          await this.current();
          return false;
        }
        const preset = loadDefaultConfig(this.context.extensionPath, locale);
        await this.writeStored(preset);
        await this.remember(preset);
        return true;
      });
    });
    this.initialization = task;
    this.pending = task;
    return task;
  }
  async read() {
    // Wait for an in-flight write so callers observe their own update, as they
    // did when reads queued behind the lock. Callers get their own copy, so an
    // accidental mutation cannot poison the cache.
    await this.pending.catch(() => {});
    return structuredClone(await this.current());
  }
  /** Serialize read, modification and atomic replacement across host processes. */
  async update(scope, transform) {
    const current = this.pending.catch(() => {}).then(() => this.exclusive(async () => {
      const config = await this.readStored();
      const result = await transform(config);
      await this.writeStored(config);
      await this.remember(config);
      return result;
    }));
    this.pending = current;
    return current;
  }
}
module.exports = { ConfigStore };
