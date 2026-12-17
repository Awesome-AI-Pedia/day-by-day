const $=id=>document.getElementById(id);
const day=86400000;
export function appUpdates({invoke,canInstall,afterInstallAttempt}) {
  const button=$('app-update'),auto=$('auto-update'),state=$('update-state');
  let installing=false, next, checking=false, timer;
  function read(key) {
    try { return localStorage.getItem('rili.update.'+key); } catch { return null; }
  }
  function remember(key,value) {
    try { localStorage.setItem('rili.update.'+key,String(value)); } catch {}
  }
  function schedule() {
    clearTimeout(timer);
    if (!auto.checked || next || !navigator.onLine) return;
    const remaining=Number(read('checked'))+day-Date.now();
    timer=setTimeout(()=>check(true),remaining>0 && remaining<=day ? remaining : 6000);
  }
  async function check(background) {
    if (checking || installing) return;
    clearTimeout(timer);
    checking=button.disabled=true;
    if (!background) state.textContent='正在检查新版本…';
    try {
      next=await invoke('check_update');
      if (next===undefined) return;
      remember('checked',Date.now());
      button.textContent=next?'更新并重启':'检查更新';
      $('settings').classList.toggle('has-update',!!next);
      state.textContent=next?'发现 v'+next+'，将保存本机修改并重启。':'已是最新正式版';
      schedule();
    } catch(e) {
      state.textContent=String(e);
      clearTimeout(timer);
      if (auto.checked && navigator.onLine) timer=setTimeout(()=>check(true),3600000);
    } finally { checking=button.disabled=false; }
  }
  button.onclick=async()=>{
    if (!next) return check(false);
    if (!canInstall()) { state.textContent='请等待同步或保存完成再更新';return; }
    button.disabled=true;
    try {
      if (!await window.riliPrepareClose() || !canInstall()) throw Error('本机尚未保存或正在同步，请稍后重试');
      installing=true;
      $('install-progress').showModal();
      await invoke('install_update',{version:next});
    } catch(e) {
      state.textContent=e.message || String(e);
    } finally {
      $('install-progress').close();
      installing=button.disabled=false;
      afterInstallAttempt();
    }
  };
  $('install-progress').oncancel=e=>e.preventDefault();
  auto.checked=read('auto')!=='false';
  auto.onchange=()=>{remember('auto',auto.checked);schedule();};
  window.addEventListener('online',schedule);
  if (window.__TAURI__?.app?.getVersion) {
    window.__TAURI__.app.getVersion().then(v=>$('app-version').textContent='心迹 v'+v).catch(()=>{});
  }
  schedule();
  return {installing:()=>installing};
}
