import test from 'node:test';
import assert from 'node:assert/strict';
import {BookStore,serialize,fresh} from '../web/book-store.mjs';

const secret = 'rili:private:1\n';
test('保存失败仍会销毁密钥，仅保留加密草稿，恢复写入后可以重新解锁', async () => {
  let offline = true, locked = false;
  const rows = new Map();
  const store = new BookStore(async (name,args) => {
    if (name === 'vault_lock') locked = true;
    if (name === 'vault_seal') return btoa(encodeURIComponent(args.plain));
    if (name === 'vault_open') return decodeURIComponent(atob(args.cipher));
    if (name === 'notebook_put') {
      if (offline) throw Error('磁盘已满');
      rows.set(args.id,args.data);
      return args.rev+1;
    }
  });
  store.config = 'fixture';
  await store.unlock('example');
  store.edit(fresh({body:'普通'}));
  const note = fresh({body:'私密草稿',private:true});
  store.edit(note);
  await assert.rejects(store.lock(), /磁盘已满/);
  assert.ok(locked);
  assert.equal(store.unlocked,false);
  assert.ok(!store.notes.has(note.id));
  offline = false;
  await store.flush();
  assert.ok(rows.get(note.id).startsWith(secret));
  assert.ok(!rows.get(note.id).includes(note.body));
  await store.unlock('example');
  assert.equal(store.notes.get(note.id).body,note.body);
});
test('单篇损坏不影响其他普通或加密笔记',async () => {
  const normal = fresh({title:'旅行'}), hidden = fresh({title:'私密'});
  const notices = [];
  const store = new BookStore(async (name,args) => {
    if (name === 'notebook_list') return [
      {id:'bad',rev:1,data:'<!--rili-note:{-->\n'},
      {id:normal.id,rev:1,data:serialize(normal)},
      {id:'broken',rev:1,data:secret+'bad'},
      {id:hidden.id,rev:1,data:secret+'ok'}
    ];
    if (name === 'vault_open') {
      if (args.cipher === 'bad') throw Error('损坏');
      return serialize(hidden);
    }
  }, (state,info) => notices.push([state,info]));
  await store.read();
  await store.unlock('example');
  assert.equal(store.notes.get(normal.id).title,'旅行');
  assert.equal(store.notes.get(hidden.id).title,'私密');
  assert.equal(store.notes.size,2);
  assert.equal(notices.filter(([state])=>state==='damaged').length,2);
});

test('主窗口和置顶窗口同时编辑时保存两份，避免覆盖已保存的版本',async () => {
  const original = fresh({title:'共享',body:'第一版'});
  const rows = new Map([[original.id,{id:original.id,rev:1,data:serialize(original)}]]);
  const invoke = async (name,args) => {
    if (name === 'notebook_list') return [...rows.values()];
    if (name === 'notebook_get') return rows.get(args.id);
    if (name === 'notebook_put') {
      if ((rows.get(args.id)?.rev || 0) !== args.rev) throw Error('NOTE_STALE');
      rows.set(args.id,{...args,rev:args.rev+1});
      return args.rev+1;
    }
  };
  const main = new BookStore(invoke);
  const panel = new BookStore(invoke);
  await main.read();
  await panel.read();
  main.edit({...main.notes.get(original.id),body:'主窗口的修改'});
  panel.edit({...panel.notes.get(original.id),body:'置顶窗口的修改'});
  await main.flush();
  await panel.flush();
  const reopened = new BookStore(invoke);
  await reopened.read();
  assert.equal(reopened.notes.get(original.id).body,'主窗口的修改');
  assert.equal([...reopened.notes.values()].find(n=>n.id !== original.id).body,'置顶窗口的修改');
  assert.equal(reopened.notes.size,2);
});

test('解锁中重新上锁，迟到的解密结果无法恢复可见内容',async () => {
  let finish;
  const deferred = new Promise(resolve => { finish = resolve; });
  const store = new BookStore(async name => {
    if (name === 'vault_open') return deferred;
  });
  store.encrypted.set('id','fixture');
  const unlocking = store.unlock('example');
  await Promise.resolve();
  await store.lock();
  finish('机密');
  await assert.rejects(unlocking,/已锁定/);
  assert.equal(store.unlocked,false);
  assert.equal(store.notes.size,0);
});

test('密文更新损坏后，锁定再解锁不能以新版本号显示旧稿',async () => {
  let rev = 1;
  const store = new BookStore(async (name,args) => {
    if (name === 'notebook_list') return [{id:'one',rev,data:secret+rev}];
    if (name === 'vault_open') {
      if (args.cipher === '2') throw Error('密文损坏');
      return '原稿';
    }
  });
  await store.read();
  await store.unlock('example');
  assert.equal(store.notes.get('one').body,'原稿');
  rev++;
  await store.read();
  await store.lock();
  await store.unlock('example');
  assert.equal(store.notes.has('one'),false);
});

test('锁定后重试加密期间的同步不能把旧密文当作新稿写回',async () => {
  let resume, signal;
  const pending = new Promise(resolve => { resume=resolve; });
  const sealing = new Promise(resolve => { signal=resolve; });
  let seals = 0;
  const persisted = [];
  const store = new BookStore(async (name,args) => {
    if (name === 'vault_seal') {
      seals++;
      if (seals === 2) { signal(); await pending; }
      return 'new';
    }
    if (name === 'notebook_put') {
      if (seals === 1) throw Error('磁盘已满');
      persisted.push(args.data);
      return 2;
    }
  });
  const note = fresh({private:true,body:'新稿'});
  store.encrypted.set(note.id,'old');
  store.revisions.set(note.id,1);
  store.edit(note);
  const locking = store.lock();
  await sealing;
  const sync = store.flush();
  resume();
  await Promise.allSettled([locking,sync]);
  await store.flush();
  assert.deepEqual(persisted,[secret+'new']);
});
