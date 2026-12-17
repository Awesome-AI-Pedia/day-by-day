const $ = id => document.getElementById(id);
const settingsKey = 'rili.sync.schedule';
const presets = [5,15,30,60,120,360,720,1440];
const valid = minutes => Number.isSafeInteger(minutes) && minutes >= 1 && Number.isSafeInteger(minutes * 60000);
export const duration = minutes => minutes % 60 ? minutes + ' 分钟' : minutes / 60 + ' 小时';

export function syncSettings(now,onChange) {
  let stored;
  try { stored = JSON.parse(localStorage.getItem(settingsKey)); } catch { /* Use defaults. */ }
  const schedule = {
    enabled: stored?.enabled !== false,
    startup: stored?.startup !== false,
    resume: stored?.resume !== false,
    minutes: valid(stored?.minutes) ? stored.minutes : 120,
    reset: Number.isSafeInteger(stored?.reset) ? stored.reset : 0
  };
  const select = $('sync-interval'), custom = $('sync-minutes');
  for (const n of presets) select.add(new Option(duration(n),String(n)));
  select.add(new Option('自定义…','custom'));
  function render() {
    $('sync-auto').checked = schedule.enabled;
    $('sync-startup').checked = schedule.startup;
    $('sync-resume').checked = schedule.resume;
    $('sync-options').hidden = !schedule.enabled;
    select.value = presets.includes(schedule.minutes) ? String(schedule.minutes) : 'custom';
    $('sync-custom').hidden = !schedule.enabled || select.value !== 'custom';
    custom.value = String(schedule.minutes);
  }
  function change(update,restart = true) {
    Object.assign(schedule,update);
    if (restart) schedule.reset = now();
    try { localStorage.setItem(settingsKey,JSON.stringify(schedule)); }
    catch { $('schedule-error').hidden = false; }
    render();
    onChange();
  }
  $('sync-auto').onchange = e => change({enabled:e.target.checked});
  $('sync-startup').onchange = e => change({startup:e.target.checked},false);
  $('sync-resume').onchange = e => change({resume:e.target.checked},false);
  select.onchange = () => {
    if (select.value !== 'custom') return change({minutes:Number(select.value)});
    $('sync-custom').hidden = false;
    custom.focus();
    custom.select();
  };
  custom.oninput = () => custom.setCustomValidity('');
  $('sync-apply').onclick = () => {
    if (!valid(custom.valueAsNumber)) {
      custom.setCustomValidity('请输入大于零的整数分钟数');
      custom.reportValidity();
      return;
    }
    change({minutes:custom.valueAsNumber});
  };
  custom.onkeydown = e => { if (e.key === 'Enter') $('sync-apply').click(); };
  render();
  return schedule;
}
