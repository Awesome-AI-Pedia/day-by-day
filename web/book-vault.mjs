import {ask, choose} from './book-ui.mjs';

export function vaultControls({store, invoke, beforeCreate, onLock, report}) {
  let busy = false;
  let lastActivity = Date.now();
  const lockDelay = document.getElementById('lock-delay');
  const touch = () => { lastActivity = Date.now(); };
  for (const name of ['pointerdown','keydown','wheel','input']) {
    window.addEventListener(name, touch, {capture:true, passive:true});
  }
  async function lock() {
    if (!store.unlocked) return;
    busy = true;
    const root = document.getElementById('book');
    root.inert = true;
    root.style.visibility = 'hidden';
    document.querySelectorAll('.bk-dialog[open]').forEach(d => d.close());
    try { await store.lock(); }
    catch (error) { report(error); }
    finally {
      onLock();
      root.style.visibility = '';
      root.inert = false;
      busy = false;
    }
  }
  function check() {
    const minutes = Number(lockDelay.value);
    if (minutes > 0 && Date.now() - lastActivity >= minutes * 60_000) void lock();
  }
  setInterval(check, 5000);
  window.addEventListener('focus',check);
  document.addEventListener('visibilitychange',check);

  async function unlock() {
    if (busy) return false;
    if (store.unlocked) return true;
    busy = true;
    try {
      if (!store.config) await beforeCreate();
      if (!store.config) {
        const entry = await ask('创建私密空间', [
          ['password','主密码（至少 8 个字符）','password',''],
          ['repeat','再次输入主密码','password','']
        ],'创建','私密笔记在本机加密。换一台 Mac 时，用主密码或恢复密钥解锁。');
        if (!entry) return false;
        if (entry.password !== entry.repeat) throw Error('两次密码不一致，请重新输入');
        const recovery = await store.create(entry.password);
        touch();
        const confirmed = await ask('保存恢复密钥', [], '已妥善保存',
          '请将下面的密钥保存在记事本以外的安全位置。忘记主密码时，可用它解锁。密钥只显示一次。\n\n' + recovery, true);
        if (!confirmed || !store.unlocked) return false;
      } else {
        const method = localStorage.getItem('book-touch') === 'on' ? await choose('解锁私密空间', [
          ['touch','使用 Touch ID','Fingerprint'],['password','主密码或恢复密钥','LockKeyhole']
        ]) : 'password';
        if (!method) return false;
        if (method === 'touch') await store.unlock('',true);
        else {
          const value = await ask('解锁私密空间',[['secret','主密码或恢复密钥','password','']],'解锁');
          if (!value) return false;
          await store.unlock(value.secret);
        }
      }
      touch();
      return true;
    } catch (error) { report(error); return false; }
    finally { busy = false; }
  }
  async function enableTouch() {
    if (!store.unlocked) return;
    try {
      await invoke('vault_enable_touch',{config:store.config});
      localStorage.setItem('book-touch','on');
      report('已在这台 Mac 启用 Touch ID');
    } catch (error) { report(error); }
  }
  return {lock,unlock,enableTouch};
}
