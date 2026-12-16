const header = '<!--rili-note:';
const historyMark = '\n<!--rili-history:';
const privateMark = 'rili:private:1\n';
const encode = value => JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');

export function markdown(body) {
  return body.split('\n<!--rili:book-v1:', 1)[0];
}
export function summary(body) {
  return markdown(body).replace(/^- \[([ xX])\] /gm, (_,tick) => tick === ' ' ? '☐ ' : '☑ ').replace(/\(data:[^)]+\)/g, '').replace(/<[^>\n]*>/g, '')
    .replace(/^[#>\s*-]+/gm, '').replace(/[*_~`]/g, '').trim();
}
export function fresh(fields = {}) {
  return {id: crypto.randomUUID(), title: '', body: '', folder: '', tags: '', updated: Date.now(),
    created: Date.now(), history: [], paper: 'white', ...fields};
}
export function metadata(line) {
  if (!line.startsWith(header) || !line.endsWith('-->')) return null;
  const meta = JSON.parse(line.slice(header.length, -3));
  if (!meta || typeof meta !== 'object') throw Error('笔记头信息无效');
  return meta;
}
export function serialize(note) {
  const {body, history, id, private: isPrivate, ...meta} = note;
  const suffix = history.length ? historyMark + encode(history) + '-->' : '';
  return header + encode({...meta, id}) + '-->\n' + body + suffix;
}
export function deserialize(id, plain, isPrivate = false) {
  const end = plain.indexOf('\n');
  const meta = end < 0 ? null : metadata(plain.slice(0, end));
  const text = meta ? plain.slice(end + 1) : plain;
  const pos = meta && text.endsWith('-->') ? text.lastIndexOf(historyMark) : -1;
  const history = pos >= 0 ? JSON.parse(text.slice(pos + historyMark.length, -3)) : [];
  const body = pos >= 0 ? text.slice(0, pos) : text;
  const note = fresh({...meta, id, body, history, private: isPrivate});
  for (const key of ['title', 'tags', 'folder', 'paper']) {
    if (typeof note[key] !== 'string') throw Error('无法读取笔记字段');
  }
  if (!Array.isArray(history) || history.some(h => !h || typeof h.body !== 'string' || typeof h.title !== 'string')) throw Error('无法读取笔记历史');
  if (meta && meta.id !== id) note.title = (note.title || '无标题') + '（冲突副本）';
  return note;
}

export function checkpoint(note, force = false) {
  const last = note.history[0];
  if (!note.title && !note.body) return;
  if (last && (last.body === note.body && last.title === note.title ||
      !force && Date.now() - last.at < 60000)) return;
  const snapshot = {title: note.title, body: note.body, at: Date.now()};
  // Bound the cost of embedded attachments in the portable Markdown history.
  let bytes = 0;
  note.history = [snapshot, ...note.history].slice(0, 20).filter(item => {
    bytes += item.body.length + item.title.length;
    return bytes < 1500000;
  });
}

export class BookStore {
  notes = new Map();
  revisions = new Map();
  encrypted = new Map();
  dirty = new Set();
  #unsaved = new Map();
  writing = null;
  config = '';
  unlocked = false;
  session = 0;
  constructor(invoke, changed = () => {}) {
    this.invoke = invoke;
    this.changed = changed;
  }
  async read() {
    const rows = await this.invoke('notebook_list', {known: Object.fromEntries(this.revisions)});
    if (!rows) return;
    const config = rows.find(row => row.id === 'vault');
    if (config) {
      if (this.config && config.data !== this.config) throw Error('私密空间配置不同，请核对当前仓库');
      this.config = config.data;
      this.revisions.set('vault', config.rev);
    }
    for (const {id, rev, data} of rows) {
      const outdated = () => this.writing === id || this.dirty.has(id) || (this.revisions.get(id) || 0) >= rev;
      if (id === 'vault' || outdated()) continue;
      const secret = data.startsWith(privateMark);
      const cipher = secret && data.slice(privateMark.length);
      const session = this.session;
      try {
        const plain = secret && this.unlocked ? await this.open(cipher) : data;
        if (outdated() || session !== this.session) continue;
        if (secret) this.encrypted.set(id, cipher);
        else this.encrypted.delete(id);
        if (!secret || this.unlocked) this.notes.set(id, deserialize(id, plain, secret));
        else this.notes.delete(id);
        this.revisions.set(id, rev);
      } catch {
        if (session !== this.session || outdated()) continue;
        this.notes.delete(id);
        // Never pair an older payload with the new row's revision.
        this.encrypted.delete(id);
        this.revisions.set(id, rev);
        this.changed('damaged',id);
      }
    }
  }
  open(cipher) {
    return this.invoke('vault_open', {config: this.config, cipher});
  }
  async unlock(password, touch = false) {
    const session = ++this.session;
    const config = this.config;
    await this.invoke(touch ? 'vault_touch' : 'vault_unlock', {config, password});
    for (const [id, cipher] of this.encrypted) {
      try {
        const plain = await this.open(cipher);
        if (session !== this.session) throw Error('私密空间已锁定');
        if (this.encrypted.get(id) === cipher) this.notes.set(id, deserialize(id, plain, true));
      } catch {
        if (session !== this.session) throw Error('私密空间已锁定');
        this.changed('damaged',id);
      }
    }
    if (session !== this.session) throw Error('私密空间已锁定');
    for (const [id, note] of this.#unsaved) this.notes.set(id, note);
    this.#unsaved.clear();
    this.unlocked = true;
  }
  async create(password) {
    if (this.config || this.encrypted.size) throw Error('请先同步已有私密空间');
    const {config, recovery} = await this.invoke('vault_create', {password});
    try {
      const rev = await this.invoke('notebook_put', {id:'vault', data:config, rev:0});
      this.revisions.set('vault', rev);
    } catch (error) {
      await this.invoke('vault_lock');
      throw error;
    }
    this.config = config;
    this.unlocked = true;
    this.changed('saved');
    return recovery;
  }
  lock() {
    if (!this.locking) {
      this.locking = this.finishLock().finally(() => { this.locking = null; });
    }
    return this.locking;
  }
  async finishLock() {
    this.session++;
    this.unlocked = false;
    try {
      await this.commitDrafts();
    } finally {
      // A full disk or an unrelated failed write must never keep the vault open.
      // Keep retryable ciphertext for edits that could not reach SQLite.
      for (const [id,note] of this.notes) {
        if (!note.private) continue;
        this.notes.delete(id);
        if (!this.dirty.has(id)) continue;
        try {
          const cipher = await this.invoke('vault_seal',{config:this.config,plain:serialize(note)});
          this.encrypted.set(id,cipher);
        } catch {
          // Recover an unsealable draft only after fresh authentication.
          this.#unsaved.set(id,note);
        }
      }
      await this.invoke('vault_lock');
    }
  }
  edit(note) {
    note.updated = Date.now();
    this.notes.set(note.id, note);
    this.dirty.add(note.id);
    this.changed('dirty');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush().catch(() => {}), 220);
  }
  async flush() {
    if (this.locking) await this.locking;
    return this.commitDrafts();
  }
  async commitDrafts() {
    clearTimeout(this.timer);
    while (this.saving) await this.saving;
    if (!this.dirty.size) return;
    this.saving = this.writeBatch();
    try {
      await this.saving;
      this.changed('saved');
    } catch (error) {
      this.changed('error', String(error));
      throw error;
    } finally { this.saving = null; }
  }
  async writeBatch() {
    while (this.dirty.size) {
      const id = this.dirty.values().next().value;
      const note = this.notes.get(id);
      if (this.#unsaved.has(id)) throw Error('请解锁私密空间后重试保存草稿');
      const secret = note?.private || !note;
      this.writing = id;
      this.dirty.delete(id);
      try {
        const plain = note && serialize(note);
        const cipher = note ? secret && await this.invoke('vault_seal', {config:this.config, plain}) : this.encrypted.get(id);
        if (secret && !cipher) throw Error('私密草稿加密未完成');
        const data = secret ? privateMark + cipher : plain;
        let rev;
        try {
          rev = await this.invoke('notebook_put', {id, data, rev:this.revisions.get(id) || 0});
        } catch (error) {
          if (!String(error).includes('NOTE_STALE')) throw error;
          const latest = await this.invoke('notebook_get', {id});
          if (!secret && latest?.data.startsWith(privateMark)) {
            throw Error('此笔记已在其他窗口加密。请复制尚未保存的修改至私密空间。');
          }
          // Preserve both concurrent editors without replacing the newer revision.
          const copy = crypto.randomUUID();
          await this.invoke('notebook_put', {id:copy, data, rev:0});
          this.revisions.set(copy, 1);
          this.notes.delete(id);
          this.revisions.delete(id);
          this.encrypted.delete(id);
          if (this.dirty.delete(id)) this.dirty.add(copy);
          if (note) {
            note.id = copy;
            note.title = (note.title || '无标题') + '（冲突副本）';
            this.notes.set(copy, note);
          }
          if (secret) this.encrypted.set(copy, cipher);
          this.changed('conflict');
          continue;
        }
        this.revisions.set(id, rev);
        if (secret) this.encrypted.set(id, cipher);
        else this.encrypted.delete(id);
      } catch (error) {
        this.dirty.add(id);
        throw error;
      } finally { this.writing = null; }
    }
  }
}
