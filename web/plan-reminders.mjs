const key='rili.planReminders';
const enabled=()=>localStorage.getItem(key)==='on';

export async function authorizePlans(invoke) {
  await invoke('plan_permission');
  localStorage.setItem(key,'on');
}

// Only the main window updates the system queue. Serialize requests so an
// earlier refresh cannot resurrect a completed or rescheduled plan.
export function planReminders(invoke,refresh) {
  const control=document.getElementById('plan-notifications');
  const error=document.getElementById('alarm-error');
  const retry=document.getElementById('alarm-retry');
  const hint=document.getElementById('alarm-state');
  let previous='',generation=0,running=Promise.resolve(),rollover;
  function report(message='') {
    error.textContent=message;
    error.hidden=retry.hidden=!message;
    document.getElementById('alarm-warning').hidden=!message;
  }
  async function reconcile(times,ticket) {
    const signature=JSON.stringify(times);
    if (ticket!==generation || previous===signature) return;
    try {
      await invoke('sync_plan_notifications',{times});
      previous=signature;
      report();
    } catch (e) {
      previous='';
      report(String(e));
    }
  }
  function update(times) {
    control.checked=enabled();
    clearTimeout(rollover);
    if (!control.checked && !localStorage.getItem(key)) return;
    const next=control.checked?times.slice(0,48):[];
    hint.textContent=!control.checked?'开启后在这台 Mac 接收计划提醒，通知隐藏正文':
      times.length>48?'已选最近 48 个时间，心迹运行时自动补充':'通知隐藏正文，同一分钟合并提醒';
    if (times.length>48 && control.checked) {
      const wait=times[0]*1000-new Date().getTime()+1000;
      rollover=setTimeout(refresh,Math.min(Math.max(wait,1000),2147483647));
    }
    running=running.then(()=>reconcile(next,++generation));
  }
  control.checked=enabled();
  control.onchange=async()=>{
    control.disabled=true;
    try {
      if (control.checked) await authorizePlans(invoke);
      else localStorage.setItem(key,'off');
      report();
      await refresh();
    } catch(e) {report(String(e));}
    finally {control.checked=enabled();control.disabled=false;}
  };
  retry.onclick=()=>{previous='';void refresh();};
  window.addEventListener('storage',e=>{if(e.key===key) void refresh();});
  return {update,settle:()=>running};
}
