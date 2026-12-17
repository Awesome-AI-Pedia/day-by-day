import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {access, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const web = fileURLToPath(new URL('../web/', import.meta.url));
const {app: {security: {csp}}} = JSON.parse(await readFile(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const available = await access(chrome).then(() => true, () => false);

async function browser(t) {
  const folder = await mkdtemp(path.join(tmpdir(), 'rili-web-'));
  const server = createServer(async (req, res) => {
    const name = new URL(req.url, 'http://localhost').pathname.slice(1);
    const file = name || 'index.html';
    if (!/^(?:assets\/)?[\w-][\w.-]*$/.test(file)) { res.writeHead(404).end(); return; }
    try {
      const contents = await readFile(path.join(web, file));
      const types = {'.html': 'text/html', '.css': 'text/css', '.mjs': 'application/javascript', '.webp': 'image/webp', '.mp3': 'audio/mpeg'};
      res.writeHead(200, {
        'Content-Type': types[path.extname(file)] || 'application/octet-stream',
        'Content-Security-Policy': csp,
      }).end(contents);
    } catch { res.writeHead(404).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const proc = spawn(chrome, ['--headless', '--disable-gpu', '--disable-background-networking',
    '--disable-extensions', '--no-first-run', '--remote-debugging-port=0',
    '--user-data-dir=' + folder, 'about:blank'], {stdio: ['ignore', 'ignore', 'pipe']});
  t.after(async () => {
    if (proc.exitCode === null && !proc.signalCode) { proc.kill(); await once(proc, 'exit'); }
    await rm(folder, {force: true, recursive: true, maxRetries: 4, retryDelay: 120});
  });
  const port = await new Promise((resolve, reject) => {
    let log = '';
    proc.stderr.on('data', chunk => {
      log += chunk;
      const result = /DevTools listening on ws:\/\/127.0.0.1:(\d+)/.exec(log);
      if (result) resolve(result[1]);
    });
    proc.once('exit', () => reject(Error('Chrome exited before initialization')));
  });
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const ws = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
  await new Promise(resolve => ws.addEventListener('open', resolve, {once: true}));
  t.after(() => ws.close());
  const pending = new Map();
  const errors = [];
  let id = 0;
  ws.addEventListener('message', event => {
    const msg = JSON.parse(event.data);
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    const callback = pending.get(msg.id);
    if (callback) { pending.delete(msg.id); callback(msg); }
  });
  function command(method, params = {}) {
    return new Promise((resolve, reject) => {
      const next = ++id;
      pending.set(next, msg => msg.error ? reject(Error(msg.error.message)) : resolve(msg.result));
      ws.send(JSON.stringify({method, params, id: next}));
    });
  }
  async function evaluate(expression) {
    const value = await command('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
    if (value.exceptionDetails) throw Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text);
    return value.result.value;
  }
  async function until(predicate) {
    for (let n = 0; n < 100; n++) {
      if (await evaluate(predicate)) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('未达到预期界面状态 ' + predicate + '\n' + errors.join('\n') + '\n' + await evaluate("JSON.stringify([document.title, document.querySelector('#status')?.textContent, window.fixture?.calls.map(c=>c.name)])"));
  }
  await command('Page.enable');
  await command('Runtime.enable');
  const url = 'http://127.0.0.1:' + server.address().port;
  return {evaluate, command, until, url};
}

const bootstrap = `(() => {
  const NativeDate = Date;
  window.clockDate = [2026, 7, 16, 12];
  const nativeTimeout = window.setTimeout;
  window.setTimeout = (callback, milliseconds, ...args) => {
    if (callback.name === 'updateToday') window.midnight = callback;
    return nativeTimeout(callback, milliseconds, ...args);
  };
  window.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : window.clockDate)); }
  };
  const fixture = window.fixture = {rows: new Map(), calls: [], failures: false};
  fixture.rows.set('2026-08-31', {date: '2026-08-31', body: 'first line', revision: 1, conflict: null});
  window.__TAURI__ = {event: {listen: async(name, cb) => { fixture.changed = cb; return () => {}; }},
    core: {invoke: async(name, data = {}) => {
      fixture.calls.push({name, data});
      if (name === 'snapshot') return {days: [...fixture.rows.values()], repo: fixture.repo ?? 'me/calendar', suggestedRepo: 'test/suggested', pending: 0, conflicts: 0};
      if (name === 'sync_probe') {
        if (fixture.syncError) throw Error(fixture.syncError);
        return fixture.changes ?? {months:['2026-08'],notebook:false};
      }
      if (name === 'connect_repo') fixture.repo = data.repo;
      if (name === 'save_day') {
        if (fixture.failures) throw Error('disk');
        fixture.rows.set(data.date, {date:data.date, body:data.body, revision:2, conflict:null});
      }
      if (name === 'resolve_day') fixture.rows.set(data.date, {date:data.date, body:data.body, revision:3, conflict:null});
    }}};
  window.day = date => document.querySelector('[data-date="' + date + '"]');
  window.type = value => {
    const range = document.createRange();
    range.selectNodeContents(document.activeElement);
    getSelection().removeAllRanges(); getSelection().addRange(range);
    document.execCommand('insertText', false, value);
  };
  window.key = (key, shiftKey=false) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key,shiftKey,bubbles:true,cancelable:true}));
})()`;

test('月历格内编辑、跨月、拼音组词、全文、待办、保存失败和冲突处理', {skip: !available, timeout: 35000}, async t => {
  const {evaluate, command, until, url} = await browser(t);
  await command('Emulation.setDeviceMetricsOverride', {width:1280, height:800, deviceScaleFactor:1, mobile:false});
  await command('Page.addScriptToEvaluateOnNewDocument', {source: bootstrap});
  await command('Page.navigate', {url});
  await until("window.fixture?.calls.some(c => c.name === 'sync_month')");
  assert.equal(await evaluate("document.querySelectorAll('[data-date]').length"), 42);
  assert.ok(await evaluate("day('2026-08-31').querySelector('.day-content').clientHeight >= 3 * parseFloat(getComputedStyle(day('2026-08-31').querySelector('.day-content')).lineHeight)"));

  await evaluate("day('2026-08-31').click(); const e=document.activeElement; e.dispatchEvent(new CompositionEvent('compositionstart')); type('输入中'); key('Tab')");
  assert.equal(await evaluate("fixture.calls.filter(c=>c.name==='save_day').length"), 0);
  await evaluate("type('下班取蛋糕'); e.dispatchEvent(new CompositionEvent('compositionend'))");
  await evaluate("key('Tab'); type('记得带蜡烛')");
  await until("fixture.rows.get('2026-09-01')?.body === '记得带蜡烛'");
  assert.equal(await evaluate("fixture.rows.get('2026-08-31').body"), '下班取蛋糕');

  await evaluate("key('Tab',true); type('一\\n二\\n三\\n四\\n五\\n六\\n七\\n八');");
  await until("!day('2026-08-31').querySelector('.expand').hidden");
  const height = await evaluate("day('2026-08-31').offsetHeight");
  await evaluate("day('2026-08-31').querySelector('.expand').click(); type('- [ ] 取花\\n二\\n三\\n四\\n五\\n六\\n七\\n已改'); key('Escape')");
  await until("fixture.rows.get('2026-08-31')?.body.endsWith('已改') && !document.querySelector('dialog[open]')");
  assert.equal(await evaluate("day('2026-08-31').offsetHeight"), height);
  await evaluate("document.activeElement.blur()");
  await until("!!day('2026-08-31').querySelector('[role=checkbox]')");
  await evaluate("day('2026-08-31').querySelector('[role=checkbox]').click()");
  await until("fixture.rows.get('2026-08-31').body.startsWith('- [x]')");

  await evaluate("fixture.failures=true; day('2026-08-13').click(); type('草稿');");
  await until("document.querySelector('#status').textContent.includes('本机保存失败')");
  assert.equal(await evaluate("riliPrepareClose()"),false);
  await evaluate("fixture.failures=false; document.querySelector('#retry').click()");
  await until("fixture.rows.get('2026-08-13')?.body==='草稿'");

  await evaluate("fixture.rows.set('2026-08-14',{date:'2026-08-14',body:'本机',revision:2,conflict:{remote:'远端',sha:'abc'}}); fixture.changed()");
  await until("!day('2026-08-14').querySelector('.conflict-flag').hidden");
  await evaluate("day('2026-08-14').querySelector('.conflict-flag').click()");
  await until("document.querySelector('#conflict').open");
  await evaluate("document.querySelector('#merge-text').value='两种计划'; document.querySelector('#resolve').click()");
  await until("fixture.rows.get('2026-08-14').body==='两种计划'");
  assert.equal(await evaluate("fixture.calls.find(c=>c.name==='resolve_day').data.remoteSha"), 'abc');
  assert.equal(await evaluate("riliPrepareClose()"),true);
});


test('点已有文字定位光标，切格时延迟的输入法提交仍写回原日期', {skip: !available, timeout: 20000}, async t => {
  const {evaluate, command, until, url} = await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument', {source: bootstrap});
  await command('Page.navigate', {url});
  await until("!!day('2026-08-31')?.querySelector('.line-text')");
  const point = await evaluate(`(() => {
    const el=day('2026-08-31').querySelector('.line-text').firstChild;
    const range=document.createRange(); range.setStart(el,4); range.setEnd(el,5);
    const box=range.getBoundingClientRect(); return {x:box.left+0.1,y:box.top+box.height/2};
  })()`);
  await command('Input.dispatchMouseEvent', {type:'mousePressed', ...point, button:'left', clickCount:1});
  await command('Input.dispatchMouseEvent', {type:'mouseReleased', ...point, button:'left', clickCount:1});
  assert.equal(await evaluate("getSelection().anchorOffset"), 4);
  await evaluate("const original=document.activeElement; original.dispatchEvent(new CompositionEvent('compositionstart')); type('拼'); day('2026-08-12').click(); original.textContent='拼音'; original.dispatchEvent(new CompositionEvent('compositionend'));");
  await until("fixture.rows.get('2026-08-31').body==='拼音' && document.activeElement.closest('[data-date]')?.dataset.date==='2026-08-12'");
});

test('节名、连休、补班、普通周末与跨午夜的今天标记', {skip: !available, timeout: 20000}, async t => {
  const {evaluate, command, until, url} = await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument', {source: bootstrap});
  await command('Page.navigate', {url});
  await until("document.querySelector('[aria-current=date]')?.dataset.date==='2026-08-16'");
  assert.ok(await evaluate("day('2026-08-16').classList.contains('weekend')"));
  await evaluate("clockDate=[2026,7,17,0]; midnight()");
  assert.equal(await evaluate("document.querySelector('[aria-current=date]').dataset.date"),'2026-08-17');
  await evaluate("document.querySelector('#next').click(); document.querySelector('#next').click()");
  assert.ok(await evaluate("day('2026-10-01').querySelector('.holiday-mark').textContent.includes('国庆')"));
  assert.ok(await evaluate("day('2026-10-01').getAttribute('aria-label').includes('国庆')"));
  assert.ok(await evaluate("Array.from(document.querySelectorAll('.day[data-kind=rest] .holiday-mark')).some(el=>el.textContent==='休')"));
  assert.ok(await evaluate("Array.from(document.querySelectorAll('.day[data-kind=work]')).some(el=>!el.classList.contains('weekend') && el.querySelector('.holiday-mark').textContent==='班')"));
  await command('Emulation.setDeviceMetricsOverride', {width:360, height:640, deviceScaleFactor:1, mobile:false});
  assert.ok(await evaluate("document.documentElement.scrollWidth<=360"));
  await evaluate("clockDate=[2028,1,1,12]; document.querySelector('#today').click()");
  await until("document.querySelector('#hint').textContent==='该年份仅标周末'");
});

test('连接建议、更新凭据、认证失败、重试和离线状态', {skip: !available, timeout: 20000}, async t => {
  const {evaluate, command, until, url} = await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument', {source: bootstrap + "; fixture.repo=''"});
  await command('Page.navigate', {url});
  await until("window.fixture?.calls.some(c=>c.name==='snapshot') && !!document.querySelector('#settings')");
  await evaluate("document.querySelector('#settings').click()");
  assert.ok(await evaluate("document.querySelector('#preferences').open"));
  await evaluate("document.querySelector('#manage-sync').click()");
  assert.ok(await evaluate("document.querySelector('#connection').open && document.activeElement.closest('dialog').id === 'connection'"));
  assert.equal(await evaluate("document.querySelector('#repository').value"), 'test/suggested');
  await evaluate("document.querySelector('#connection [data-close]').click()");
  assert.ok(await evaluate("document.querySelector('#preferences').open && !document.querySelector('#connection').open"));
  await evaluate("document.querySelector('#manage-sync').click()");
  await evaluate("document.querySelector('#access-token').value='fake-test'; document.querySelector('#connect-submit').click()");
  await until("document.querySelector('#status').textContent==='已同步'");
  assert.equal(await evaluate("document.querySelectorAll('dialog[open]').length"), 0);
  const syncCountAfterConnect = await evaluate("fixture.calls.filter(c=>c.name==='sync_month').length");
  await evaluate("window.dispatchEvent(new Event('focus')); document.querySelector('#next').click(); document.querySelector('#prev').click()");
  assert.equal(await evaluate("fixture.calls.filter(c=>c.name==='sync_month').length"), syncCountAfterConnect);
  await evaluate("document.querySelector('#settings').click()");
  assert.equal(await evaluate("document.querySelector('#manual-sync').disabled"), false);
  await evaluate("document.querySelector('#manual-sync').click()");
  await until(`fixture.calls.filter(c=>c.name==='sync_month').length === ${syncCountAfterConnect + 1}`);
  await evaluate("document.querySelector('#preferences [data-close]').click()");
  await evaluate("clockDate=[2026,7,17,0]; fixture.syncError='AUTH_REQUIRED'; window.dispatchEvent(new Event('focus'))");
  await until("document.querySelector('#retry').textContent==='重新连接 GitHub'");
  await evaluate("document.querySelector('#retry').click()");
  assert.ok(await evaluate("document.querySelector('#repository').readOnly"));
  assert.equal(await evaluate("document.querySelector('#access-token').value"), '');
  await evaluate("fixture.syncError='timeout'; document.querySelector('#access-token').value='replacement'; document.querySelector('#connect-submit').click()");
  await until("document.querySelector('#status').textContent.includes('同步失败')");
  await evaluate("fixture.syncError=''; document.querySelector('#retry').click()");
  await until("document.querySelector('#status').textContent==='已同步'");
  await evaluate("Object.defineProperty(navigator,'onLine',{configurable:true,value:false}); window.dispatchEvent(new Event('offline'))");
  assert.ok(await evaluate("document.querySelector('#status').textContent.includes('离线')"));
});

test('跨月发送网格区间；未读目标等待读取后定位，迟到的上月结果不能覆盖正文', {skip: !available, timeout: 20000}, async t => {
  const {evaluate, command, until, url} = await browser(t);
  // May 31 ends its month on Sunday. June 1 is outside the May snapshot.
  const scoped = `; clockDate=[2026,4,31,12];
    const baseInvoke=__TAURI__.core.invoke;
    __TAURI__.core.invoke=async(name,data={})=>{
      if (name!=='snapshot') return baseInvoke(name,data);
      const result=await baseInvoke(name,data);
      if (data.start==='2026-06-01') await new Promise(resolve=>fixture.nextRead=resolve);
      result.days=[{date:'2026-06-01',body:'先前的计划',revision:1,conflict:null}]
        .filter(day=>day.date>=data.start && day.date<=data.end);
      return result;
    };`;
  await command('Page.addScriptToEvaluateOnNewDocument', {source: bootstrap + scoped});
  await command('Page.navigate', {url});
  await until("document.querySelector('#status')?.textContent==='已同步'");
  assert.deepEqual(await evaluate("fixture.calls.find(c=>c.name==='snapshot').data"), {start:'2026-04-27',end:'2026-05-31'});
  await evaluate("day('2026-05-31').click(); key('Tab')");
  assert.equal(await evaluate("document.activeElement.isContentEditable"),false);
  await until("!!fixture.nextRead");
  await evaluate("fixture.nextRead()");
  await until("document.activeElement.textContent==='先前的计划' && document.activeElement.closest('[data-date]')?.dataset.date==='2026-06-01'");
  await evaluate("document.querySelector('#prev').click(); fixture.nextRead();");
  await until("document.querySelector('#month').textContent==='五月' && !day('2026-06-01')");
});

test('只查看多行计划不会修改既有的 CRLF 正文', {skip: !available, timeout: 20000}, async t => {
  const {evaluate, command, until, url} = await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument', {source: bootstrap + "; fixture.rows.get('2026-08-31').body='一\\r\\n二'"});
  await command('Page.navigate', {url});
  await until("day('2026-08-31')?.querySelectorAll('.line-text').length===2");
  await evaluate("day('2026-08-31').click(); key('Escape')");
  assert.equal(await evaluate("fixture.calls.filter(c=>c.name==='save_day').length"),0);
});

test('自定义背景图本机保存，选错文件保留原图，恢复默认后重新打开仍生效', {skip: !available, timeout: 25000}, async t => {
  const {evaluate, command, until, url} = await browser(t);
  const helpers = `; window.el = id => document.getElementById(id);
    window.chooseFile = file => {
      const transfer = new DataTransfer();
      transfer.items.add(file);
      const input = el('background-image');
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', {bubbles: true}));
    };`;
  await command('Page.addScriptToEvaluateOnNewDocument', {source: bootstrap + helpers});
  await command('Page.navigate', {url});
  await until("window.fixture?.calls.some(c => c.name === 'snapshot')");
  await evaluate("el('settings').click()");
  assert.ok(await evaluate("el('preferences').open && !document.body.classList.contains('has-background')"));
  // Exercise the visible picker without opening a native file panel in headless Chrome.
  await evaluate(`el('background-image').addEventListener('click', event => {
    window.pickerOpened = true;
    event.preventDefault();
  }, {once: true}); el('choose-background').click()`);
  assert.ok(await evaluate('window.pickerOpened'));
  await evaluate(`(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 32; canvas.height = 20;
    const context = canvas.getContext('2d');
    context.fillStyle = '#2f705a'; context.fillRect(0, 0, 32, 20);
    const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    chooseFile(new File([png], 'test.png', {type: 'image/png'}));
  })()`);
  const showingPhoto = "document.body.classList.contains('has-background') && el('background-photo').naturalWidth > 0";
  await until(showingPhoto + " && el('background-preview').naturalWidth > 0");
  const before = await evaluate("el('background-photo').currentSrc");
  await evaluate("el('effect-style').value='meteor'; el('effect-style').dispatchEvent(new Event('change'))");
  assert.ok(await evaluate(showingPhoto));
  assert.equal(await evaluate("el('background-photo').currentSrc"), before);
  await evaluate("chooseFile(new File(['invalid image'], 'broken.png', {type:'image/png'}))");
  await until("el('background-error').getClientRects().length > 0 && el('background-error').textContent.trim()");
  assert.equal(await evaluate("el('background-photo').currentSrc"), before);
  await command('Page.navigate', {url});
  await until("window.el && " + showingPhoto);
  await evaluate("el('settings').click(); el('reset-background').click()");
  await until("!document.body.classList.contains('has-background')");
  await command('Page.navigate', {url});
  await until("window.fixture?.calls.some(c => c.name === 'snapshot') && !el('preferences').open");
  await evaluate("riliPrepareClose()");
  await evaluate("el('settings').click()");
  assert.ok(await evaluate("!document.body.classList.contains('has-background')"));
  await evaluate("el('preferences').querySelector('[data-close]').click()");
  assert.ok(await evaluate("!document.querySelector('dialog[open]')"));
  await evaluate("day('2026-08-31').click(); type('新的安排')");
  await until("fixture.rows.get('2026-08-31').body === '新的安排'");
});

test('默认烟花、切换流星和落叶、重开保留选择、减少动态时暂停', {skip: !available, timeout: 20000}, async t => {
  const {evaluate, command, until, url} = await browser(t);
  // Shorten only the ambient delay range. DOM animations and cleanup still run normally.
  const helpers = `; window.el = id => document.getElementById(id);
    const appTimeout = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) =>
      appTimeout(fn, ms >= 2500 && ms <= 25000 ? 70 : ms, ...args);
    window.observeBursts = () => new Promise(resolve => {
      let received = false;
      const observer = new MutationObserver(records => {
        if (records.some(record => record.addedNodes.length)) received = true;
      });
      observer.observe(el('fireworks'), {childList: true});
      appTimeout(() => { observer.disconnect(); resolve(received); }, 250);
    });`;
  const setMotion = value => command('Emulation.setEmulatedMedia', {
    features: [{name: 'prefers-reduced-motion', value}],
  });
  await setMotion('no-preference');
  await command('Page.addScriptToEvaluateOnNewDocument', {source: bootstrap + helpers});
  await command('Page.navigate', {url});
  const hasEffect = name => `!!document.querySelector('#fireworks .${name}')`;
  const selectEffect = name => evaluate(`el('effect-style').value=${JSON.stringify(name)};
    el('effect-style').dispatchEvent(new Event('change', {bubbles: true}))`);
  await until(hasEffect('burst'));
  assert.ok(await evaluate("el('fireworks-toggle').checked && getComputedStyle(el('fireworks')).pointerEvents === 'none'"));
  await evaluate("el('settings').click()");
  assert.equal(await evaluate("el('effect-style').value"), 'fireworks');
  const landscape = "getComputedStyle(document.querySelector('.background-thumb')).backgroundImage";
  const meadow = await evaluate(landscape);
  assert.notEqual(meadow, 'none');
  await selectEffect('meteor');
  await until(hasEffect('meteor'));
  const sky = await evaluate(landscape);
  assert.notEqual(sky, 'none');
  assert.notEqual(sky, meadow);
  assert.equal(await evaluate(hasEffect('burst')), false);
  await evaluate("el('fireworks-toggle').click()");
  assert.ok(await evaluate("el('fireworks').childElementCount === 0 && el('effect-style').disabled"));
  assert.equal(await evaluate('observeBursts()'), false);

  await command('Page.navigate', {url});
  await until("window.fixture?.calls.some(c => c.name === 'snapshot') && !el('preferences').open");
  assert.equal(await evaluate("el('fireworks-toggle').checked"), false);
  assert.equal(await evaluate("el('effect-style').value"), 'meteor');
  assert.equal(await evaluate('observeBursts()'), false);
  await evaluate("el('settings').click(); el('fireworks-toggle').click()");
  await until(hasEffect('meteor'));
  await setMotion('reduce');
  await until("matchMedia('(prefers-reduced-motion: reduce)').matches && el('fireworks').childElementCount === 0");
  assert.ok(await evaluate("el('fireworks-toggle').checked"));
  assert.equal(await evaluate('observeBursts()'), false);
  await setMotion('no-preference');
  await until(hasEffect('meteor'));
  await selectEffect('leaves');
  await until(hasEffect('leaves'));
  assert.equal(await evaluate(hasEffect('meteor')), false);
});

const navigationFixture = `; window.el = id => document.getElementById(id);
  window.yearDay = date => document.querySelector('[data-year-date="' + date + '"]');
  window.shortcut = key => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
    key, code: {'1':'Digit1', '2':'Digit2', '[':'BracketLeft', ']':'BracketRight'}[key],
    metaKey:true, bubbles:true, cancelable:true
  }));
  window.wheel = (target, deltaY) => target.dispatchEvent(new WheelEvent('wheel', {deltaY, bubbles:true, cancelable:true}));`;

test('月年视图切换、全年日期与键盘翻年、点击闰日写计划', {skip: !available, timeout: 20000}, async t => {
  const {evaluate, command, until, url} = await browser(t);
  const resize = (width, height) => command('Emulation.setDeviceMetricsOverride', {width,height,deviceScaleFactor:1,mobile:false});
  await resize(1180, 780);
  await command('Page.addScriptToEvaluateOnNewDocument', {source:bootstrap + navigationFixture});
  await command('Page.navigate', {url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month')");
  assert.equal(await evaluate("el('view-month').getAttribute('aria-pressed')"), 'true');
  await evaluate("day('2026-08-16').click(); type('八月安排'); el('view-year').click()");
  await until("el('view-year').getAttribute('aria-pressed')==='true' && fixture.rows.get('2026-08-16')?.body==='八月安排'");
  assert.ok(await evaluate("!el('year-sheet').hidden && el('month-sheet').hidden"));
  assert.equal(await evaluate("document.querySelectorAll('#year-sheet [data-year-month]').length"),12);
  const dayCount = "new Set(Array.from(document.querySelectorAll('#year-sheet [data-year-date]'), b=>b.dataset.yearDate)).size";
  assert.equal(await evaluate(dayCount),365);
  assert.equal(await evaluate("yearDay('2026-08-16').getAttribute('aria-current')"),'date');
  assert.ok(await evaluate("/国庆/.test(yearDay('2026-10-01').getAttribute('aria-label') + yearDay('2026-10-01').title)"));
  assert.equal(await evaluate("yearDay('2026-10-01').dataset.kind"),'holiday');
  assert.equal(await evaluate("yearDay('2026-10-04').dataset.kind"),'rest');
  assert.ok(await evaluate("el('year-sheet').querySelector('[data-year-date][data-kind=work]') !== null"));
  assert.ok(await evaluate("yearDay('2026-03-01').getBoundingClientRect().left > yearDay('2026-03-02').getBoundingClientRect().right"));
  await evaluate("yearDay('2026-08-31').focus(); key('ArrowRight')");
  assert.equal(await evaluate("document.activeElement.dataset.yearDate"),'2026-09-01');
  assert.equal(await evaluate("el('year-sheet').querySelectorAll('[data-year-date][tabindex=\"0\"]').length"),1);
  assert.ok(await evaluate("el('year-sheet').scrollHeight <= el('year-sheet').clientHeight + 1"));
  await resize(700, 540);
  assert.ok(await evaluate("document.documentElement.scrollWidth <= innerWidth"));
  await evaluate("yearDay('2026-12-31').scrollIntoView({block:'nearest'})");
  assert.ok(await evaluate("yearDay('2026-12-31').getBoundingClientRect().bottom <= innerHeight"));
  await resize(1180, 780);

  await evaluate("el('prev').click()");
  await until("!!yearDay('2025-12-31')");
  await evaluate("el('today').click(); shortcut(']'); el('next').click()");
  await until("!!yearDay('2028-02-29')");
  assert.equal(await evaluate(dayCount),366);
  await evaluate("shortcut('1')");
  assert.ok(await evaluate("!el('month-sheet').hidden && !!day('2028-08-16')"));
  await evaluate("shortcut('2'); yearDay('2028-02-29').click()");
  await until("document.activeElement.closest('[data-date]')?.dataset.date==='2028-02-29' && document.activeElement.isContentEditable");
  await evaluate("type('闰日计划')");
  await until("fixture.rows.get('2028-02-29')?.body==='闰日计划'");
});

test('月历短滑跨年，惯性不多翻，输入框和弹窗保持当前月份', {skip: !available, timeout: 20000}, async t => {
  const {evaluate, command, until, url} = await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument', {source:bootstrap + navigationFixture + '; clockDate=[2026,11,11,12]'});
  await command('Page.navigate', {url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month')");
  await evaluate("day('2026-12-11').click(); wheel(document.activeElement,180)");
  assert.ok(await evaluate("!!day('2026-12-11') && document.activeElement.isContentEditable"));
  await evaluate("key('Escape'); el('settings').click(); wheel(el('month-sheet'),180); shortcut('2'); shortcut(']')");
  assert.ok(await evaluate("el('preferences').open && el('year-sheet').hidden && !!day('2026-12-11')"));
  await evaluate("el('preferences').querySelector('[data-close]').click()");
  // The next gesture starts after the previous editor/dialog scroll and its momentum.
  await new Promise(resolve => setTimeout(resolve, 350));
  await evaluate("for (const dy of [110,90,60,30,15,4]) wheel(el('month-sheet'),dy)");
  await until("!!day('2027-01-15')");
  await evaluate("shortcut('[')");
  await until("!!day('2026-12-15')");
  await evaluate("el('today').click(); shortcut(']')");
  await until("!!day('2027-01-15')");
  // Let the previous trackpad gesture end before swiping back across New Year's Day.
  await new Promise(resolve => setTimeout(resolve, 500));
  await evaluate("wheel(el('month-sheet'),-140)");
  await until("!!day('2026-12-15')");
});

test('桌面显示菜单只翻一次，中文输入法组词时保留原日期', {skip: !available, timeout: 20000}, async t => {
  const {evaluate, command, until, url} = await browser(t);
  const nativeMenu = `; window.__TAURI_INTERNALS__={};
    const listen=__TAURI__.event.listen;
    __TAURI__.event.listen=async(name,callback)=>{
      if (name==='calendar-navigate') fixture.menu=payload=>callback({payload});
      else return listen(name,callback);
    };`;
  await command('Page.addScriptToEvaluateOnNewDocument', {source:bootstrap + navigationFixture + nativeMenu});
  await command('Page.navigate', {url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month')");
  await evaluate("shortcut(']'); fixture.menu('next')");
  assert.ok(await evaluate("!!day('2026-09-15')"));
  await evaluate("day('2026-09-15').click()");
  await until("document.activeElement.isContentEditable");
  await evaluate("const composing=document.activeElement; composing.dispatchEvent(new CompositionEvent('compositionstart')); type('九'); fixture.menu('view-year')");
  assert.ok(await evaluate("el('year-sheet').hidden && document.activeElement===composing"));
  await evaluate("type('九月计划'); composing.dispatchEvent(new CompositionEvent('compositionend')); fixture.menu('view-year')");
  await until("!el('year-sheet').hidden && fixture.rows.get('2026-09-15')?.body==='九月计划'");
});

test('月历软卷页方向正确，反向及中断不遗留画面，减少动态时直接翻月', {skip: !available, timeout: 20000}, async t => {
  const {evaluate, command, until, url} = await browser(t);
  const setMotion = value => command('Emulation.setEmulatedMedia', {
    features: [{name:'prefers-reduced-motion', value}]
  });
  await setMotion('no-preference');
  await command('Page.addScriptToEvaluateOnNewDocument', {source:bootstrap + navigationFixture});
  await command('Page.navigate', {url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month')");

  async function checkCurl(delta) {
    const curl = await evaluate(`(() => {
      wheel(el('month-sheet'), ${delta});
      const layer = document.querySelector('.month-motion');
      const canvas = layer?.querySelector('canvas.page-curl-canvas');
      return {
        style: layer?.dataset.style,
        direction: layer?.dataset.direction,
        engine: layer?.dataset.engine,
        hasCanvas: !!canvas && canvas.width > 0 && canvas.height > 0,
        hidden: layer?.getAttribute('aria-hidden'),
        pointer: layer ? getComputedStyle(layer).pointerEvents : '',
        layers: document.querySelectorAll('.month-motion').length,
      };
    })()`);
    assert.equal(curl.style, 'curl');
    assert.equal(curl.direction, delta > 0 ? 'next' : 'previous');
    assert.ok(curl.engine === 'webgl' || curl.engine === '2d');
    assert.ok(curl.hasCanvas);
    assert.equal(curl.layers, 1);
    assert.equal(curl.hidden, 'true');
    assert.equal(curl.pointer, 'none');
  }
  await checkCurl(100);
  assert.ok(await evaluate("!!day('2026-09-15')"));
  await new Promise(resolve => setTimeout(resolve, 200));
  await checkCurl(-100);
  assert.ok(await evaluate("!!day('2026-08-15')"));
  await evaluate("el('next').click()");
  assert.ok(await evaluate("!!day('2026-09-15')"));
  await until("!document.querySelector('.month-motion')");

  await checkCurl(100);
  await setMotion('reduce');
  await until("!document.querySelector('.month-motion')");
  await new Promise(resolve => setTimeout(resolve, 200));
  await evaluate("wheel(el('month-sheet'),-100)");
  assert.ok(await evaluate("!!day('2026-09-15') && !document.querySelector('.month-motion')"));
  await setMotion('no-preference');
  await new Promise(resolve => setTimeout(resolve, 200));
  await checkCurl(100);
  const point = await evaluate(`(() => {
    const cell = day('2026-10-15');
    const box = cell.getBoundingClientRect();
    return {x: box.x + box.width/2, y: box.y + box.height/2, date: cell.dataset.date};
  })()`);
  const {date, ...mouse} = point;
  await command('Input.dispatchMouseEvent', {type:'mousePressed',...mouse,button:'left',clickCount:1});
  await command('Input.dispatchMouseEvent', {type:'mouseReleased',...mouse,button:'left',clickCount:1});
  await until("!document.querySelector('.month-motion') && document.activeElement.isContentEditable");
  assert.equal(await evaluate("document.activeElement.closest('[data-date]').dataset.date"), date);
  await evaluate("type('翻页后写计划'); key('Escape')");
  await until(`fixture.rows.get('${date}')?.body==='翻页后写计划'`);
  await new Promise(resolve => setTimeout(resolve, 200));
  await checkCurl(-100);
  await until("!document.querySelector('.month-motion')");
});

test('卷页和撕页有不同纸面效果，每次翻月只播放一次对应声音，静音、手感和样式会记住', {skip: !available, timeout: 20000}, async t => {
  const {command, evaluate, until, url} = await browser(t);
  const media = value => command('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value}]});
  const helpers = `; window.sounds=()=>fixture.calls.filter(c=>c.name==='play_paper_sound').map(c=>c.data.style);
    window.closeSettings=()=>el('preferences').querySelector('[data-close]').click();
    window.paperTurn=delta=>{
      for (const dy of [100,72,36,14,3]) wheel(el('month-sheet'), delta * dy);
      const layer=document.querySelector('.month-motion');
      const frame=layer?.querySelector('.month-frame.outgoing');
      const transforms=frame ? frame.getAnimations().flatMap(a=>a.effect.getKeyframes().map(f=>f.transform||'')) : [];
      return {
        style:layer?.dataset.style,
        engine:layer?.dataset.engine,
        transforms:transforms.join(' '),
        hasCanvas:!!layer?.querySelector('canvas.page-curl-canvas'),
        hasTear:!!layer?.querySelector('.tear-edge'),
        clip:frame ? getComputedStyle(frame).clipPath : '',
      };
    };`;
  await media('no-preference');
  await command('Page.addScriptToEvaluateOnNewDocument', {source:bootstrap + navigationFixture + helpers});
  await command('Page.navigate', {url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month')");
  await evaluate("el('settings').click()");
  assert.equal(await evaluate("el('turn-style').value"),'curl');
  assert.equal(await evaluate("el('turn-paper').value"),'calendar');
  assert.equal(await evaluate("el('turn-paper').disabled"),false);
  assert.equal(await evaluate("el('turn-sound').checked"),true);
  await evaluate("el('turn-paper').value='notebook'; el('turn-paper').dispatchEvent(new Event('change',{bubbles:true})); closeSettings()");
  const curl=await evaluate("paperTurn(1)");
  assert.equal(curl.style,'curl');
  assert.ok(curl.hasCanvas && !curl.hasTear && (curl.engine === 'webgl' || curl.engine === '2d'));
  assert.deepEqual(await evaluate("sounds()"),['curl']);

  await evaluate("el('settings').click(); el('turn-style').value='tear'; el('turn-style').dispatchEvent(new Event('change',{bubbles:true}))");
  assert.equal(await evaluate("el('turn-paper').disabled"),true);
  await evaluate("closeSettings()");
  await new Promise(resolve => setTimeout(resolve, 200));
  const tear=await evaluate("paperTurn(-1)");
  assert.equal(tear.style,'tear');
  assert.ok(tear.hasTear && !tear.hasCanvas && tear.transforms.includes('rotateZ'));
  assert.match(tear.clip,/polygon/);
  assert.deepEqual(await evaluate("sounds()"),['curl','tear']);
  await evaluate("el('next').click(); shortcut('['); el('settings').click(); el('turn-sound').click(); closeSettings()");
  assert.deepEqual(await evaluate("sounds()"),['curl','tear']);

  await command('Page.navigate',{url});
  // Reopening does not reset the two-hour upload timer.
  await until("window.fixture?.calls.some(c=>c.name==='snapshot') && el('turn-style').value === 'tear'");
  await evaluate("el('settings').click()");
  assert.equal(await evaluate("el('turn-style').value"),'tear');
  assert.equal(await evaluate("el('turn-paper').value"),'notebook');
  assert.equal(await evaluate("el('turn-paper').disabled"),true);
  assert.equal(await evaluate("el('turn-sound').checked"),false);
  await evaluate("closeSettings(); paperTurn(1)");
  assert.ok(await evaluate("!!day('2026-09-15')"));
  assert.deepEqual(await evaluate("sounds()"),[]);
  await media('reduce');
  await until("!document.querySelector('.month-motion')");
  await new Promise(resolve => setTimeout(resolve, 200));
  await evaluate("wheel(el('month-sheet'),-120)");
  assert.ok(await evaluate("!!day('2026-08-15') && !document.querySelector('.month-motion')"));
  assert.deepEqual(await evaluate("sounds()"),[]);
});

test('选中文字可叠加和取消格式，全文和重新打开的日期格保留格式', {skip: !available, timeout: 25000}, async t => {
  const {command, evaluate, until, url} = await browser(t);
  const helpers = `; window.cell = () => day('2026-08-31');
    window.bar = () => document.querySelector('[role=toolbar]:not([hidden])');
    window.tool = label => bar()?.querySelector('[aria-label="'+label+'"]');
    window.selectWord = () => {
      const field = document.activeElement;
      if (field.tagName==='TEXTAREA') { field.setSelectionRange(0, 5); return; }
      const walker = document.createTreeWalker(field, NodeFilter.SHOW_TEXT);
      const first = walker.nextNode();
      const range = document.createRange();
      range.setStart(first, 0); range.setEnd(first, 5);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    };`;
  await command('Page.addScriptToEvaluateOnNewDocument', {source:bootstrap + helpers});
  await command('Page.navigate', {url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month')");
  await evaluate("cell().click(); selectWord()");
  await until("!!tool('加粗')");
  assert.equal(await evaluate("bar().querySelectorAll('[aria-label$=字色]').length"), 7);
  assert.equal(await evaluate("bar().querySelectorAll('[aria-label$=背景]').length"), 7);
  for (const label of ['加粗', '删除线', '天蓝字色', '鹅黄背景']) {
    const point = await evaluate(`(() => { const r=tool('${label}').getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
    await command('Input.dispatchMouseEvent', {type:'mousePressed',...point,button:'left',clickCount:1});
    await command('Input.dispatchMouseEvent', {type:'mouseReleased',...point,button:'left',clickCount:1});
    assert.equal(await evaluate("getSelection().toString()"), 'first');
  }
  await evaluate("key('Escape')");
  const marked = "cell()?.querySelector('.line-text mark')";
  await until(marked + "?.textContent==='first'");
  assert.equal(await evaluate("cell().querySelector('strong')?.textContent"), 'first');
  assert.equal(await evaluate("cell().querySelector('s')?.textContent"), 'first');
  assert.equal(await evaluate("cell().querySelector('.line-text').textContent"), 'first line');
  assert.equal(await evaluate("cell().querySelector('.ql-color-blue')?.textContent"), 'first');
  const saved = await evaluate("fixture.rows.get('2026-08-31').body");
  await command('Page.addScriptToEvaluateOnNewDocument', {source:"fixture.rows.get('2026-08-31').body="+JSON.stringify(saved+'\n二\n三\n四\n五\n六\n七\n八')});
  await command('Page.reload');
  await until("window.cell && " + marked + "?.textContent==='first' && !cell().querySelector('.expand').hidden");
  await evaluate("cell().querySelector('.expand').click(); selectWord()");
  await until("tool('鹅黄背景')?.getAttribute('aria-pressed')==='true'");
  await evaluate("tool('樱粉背景').click(); tool('樱粉背景').click(); tool('加粗').click(); key('Escape'); key('Escape')");
  await until("!document.querySelector('dialog[open]') && !cell().querySelector('mark,strong')");
  assert.equal(await evaluate("cell().querySelector('s')?.textContent"), 'first');
});

test('跨段选区生成有序和无序列表，换行续项，退出编辑后保留顺序', {skip: !available, timeout: 20000}, async t => {
  const {command, evaluate, until, url} = await browser(t);
  const helpers = `; fixture.rows.get('2026-08-31').body='开会\\n复盘\\n结束';
    window.cell=()=>day('2026-08-31');
    window.action=label=>document.querySelector('[role=toolbar]:not([hidden]) [aria-label="'+label+'"]');
    window.selectTwo=()=>{
      const field=document.activeElement;
      if (field.tagName==='TEXTAREA') {field.setSelectionRange(0,5); return;}
      const walker=document.createTreeWalker(field,NodeFilter.SHOW_TEXT);
      const first=walker.nextNode(), second=walker.nextNode();
      const range=document.createRange(); range.setStart(first,0); range.setEnd(second,2);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    };`;
  await command('Page.addScriptToEvaluateOnNewDocument', {source:bootstrap + helpers});
  await command('Page.navigate', {url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month')");
  await evaluate("cell().click(); selectTwo()");
  await until("!!action('有序列表')");
  await evaluate("action('有序列表').click(); key('Escape')");
  assert.deepEqual(await evaluate("Array.from(cell().querySelectorAll('.preview [data-list=ordered]'), el=>el.textContent)"), ['开会','复盘']);
  assert.equal(await evaluate("cell().querySelectorAll('.preview-line')[2].dataset.list"), undefined);
  await evaluate("cell().click(); selectTwo()");
  await until("action('有序列表')?.getAttribute('aria-pressed')==='true'");
  await evaluate("action('无序列表').click(); key('Escape')");
  assert.equal(await evaluate("cell().querySelectorAll('.preview [data-list=bullet]').length"), 2);
  await evaluate("cell().click(); selectTwo()");
  await until("action('无序列表')?.getAttribute('aria-pressed')==='true'");
  await evaluate("action('无序列表').click(); key('Escape')");
  await until("fixture.rows.get('2026-08-31').body==='开会\\n复盘\\n结束'");
});

test('普通行悬停完成，整行划线并庆祝一次，编辑中可取消，全文列表也可完成', {skip: !available, timeout: 20000}, async t => {
  const {command, evaluate, until, url} = await browser(t);
  const helpers = `; fixture.rows.get('2026-08-31').body='写周报\\n2. 复盘<!--rili:ol-->\\n三\\n四\\n五\\n六\\n七\\n八';
    window.cell=()=>day('2026-08-31');
    window.row=()=>cell().querySelector('.preview-line');
    window.point=(el)=>{const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+Math.min(8,r.height/2)}};
    window.celebrations=[];
    new MutationObserver(records=>{for(const record of records) for(const node of record.addedNodes)
      if(node.classList?.contains('completion-burst')) celebrations.push(node);
    }).observe(document,{subtree:true,childList:true});
    window.tonesPlayed=0;
    const oscillator=AudioContext.prototype.createOscillator;
    AudioContext.prototype.createOscillator=function(){window.tonesPlayed++;return oscillator.call(this);};`;
  await command('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
  await command('Page.addScriptToEvaluateOnNewDocument', {source:bootstrap + helpers});
  await command('Page.navigate', {url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month')");
  async function hover(selector) {
    await command('Input.dispatchMouseEvent', {type:'mouseMoved',...await evaluate('point('+selector+')')});
  }
  async function click(selector) {
    const xy=await evaluate('point('+selector+')');
    for (const type of ['mousePressed','mouseReleased']) await command('Input.dispatchMouseEvent',{type,...xy,button:'left',clickCount:1});
  }
  await hover('row()');
  await until("!!row().querySelector('button[aria-checked=false]')");
  const glyph = selector => evaluate("getComputedStyle(" + selector + ", '::before').content");
  await hover("row().querySelector('button')");
  assert.equal(await glyph("row().querySelector('button')"), 'none');
  await click("row().querySelector('button')");
  await until("row().querySelector('[aria-checked=true]') && celebrations.length===1 && tonesPlayed>0");
  assert.equal(await evaluate("getComputedStyle(row().querySelector('.line-text')).textDecorationLine"), 'line-through');
  assert.equal(await glyph("row().querySelector('button')"), '""');
  const tonesAfter = await evaluate("tonesPlayed");
  await click("row().querySelector('.line-text')");
  await hover("document.activeElement.querySelector('p')");
  await until("!!cell().querySelector('.editor-check:not([hidden])[aria-checked=true]')");
  await click("cell().querySelector('.editor-check')");
  await until("!fixture.rows.get('2026-08-31').body.startsWith('- [x]')");
  assert.equal(await glyph("cell().querySelector('.editor-check')"), 'none');
  assert.equal(await evaluate("celebrations.length"),1);
  assert.equal(await evaluate("tonesPlayed"),tonesAfter);
  await evaluate("key('Escape'); cell().querySelector('.expand').click()");
  await hover("document.activeElement.querySelector('li')");
  await until("!!document.querySelector('#full .editor-check:not([hidden])')");
  await click("document.querySelector('#full .editor-check')");
  await evaluate("key('Escape'); key('Escape')");
  await until("cell().querySelector('[data-list=ordered] [aria-checked=true]') && celebrations.length===2");
});

const seasonalFixture = navigationFixture + `; window.visibleMonth = () =>
    el('days').querySelector('.day:not(.adjacent)').dataset.date.slice(0,7);
  window.sceneURL = () => getComputedStyle(document.querySelector('.background-thumb')).backgroundImage;
  window.showsScene = month => document.body.dataset.sceneMonth === month && sceneURL().includes('month-' + month + '.webp');`;

test('持续上下滚动跨过多个自然月，衰减尾段停在最后一页并展示对应背景', {skip: !available, timeout: 20000}, async t => {
  const {command, evaluate, until, url} = await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument', {source:bootstrap + seasonalFixture + '; clockDate=[2026,9,15,12]'});
  await command('Page.navigate', {url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month')");
  // Real wheel events pass through the same month view, compositor and IPC as normal navigation.
  const gesture = sign => evaluate(`(async () => {
    const target = el('month-sheet');
    const start = visibleMonth(), visited = [];
    const sounds = () => fixture.calls.filter(c=>c.name==='play_paper_sound').length;
    const initialSounds = sounds();
    const until = performance.now() + 1120;
    const wait = () => new Promise(resolve=>setTimeout(resolve,16));
    do {
      wheel(target, ${sign} * 12);
      const now = visibleMonth();
      if (now !== start && visited.at(-1) !== now) visited.push(now);
      await wait();
    } while (performance.now() < until);
    const stopped = visibleMonth();
    for (let i=0; i<27; i++) {
      wheel(target, ${sign} * Math.max(.5, 9 * .84 ** i));
      await wait();
    }
    return {visited, stopped, final:visibleMonth(), sounds:sounds()-initialSounds};
  })()`);
  for (const sign of [1,-1]) {
    const first = await evaluate('visibleMonth()');
    const {visited, stopped, final, sounds} = await gesture(sign);
    assert.equal(sounds, visited.length);
    assert.ok(visited.length >= 3, '一个不中断的手势应跨过至少三个月');
    let previous = first;
    for (const current of visited) {
      const [year, month] = previous.split('-').map(Number);
      const next = new Date(Date.UTC(year, month - 1 + sign, 15)).toISOString().slice(0,7);
      assert.equal(current, next);
      previous = current;
    }
    assert.equal(final, stopped);
    assert.equal(final, visited.at(-1));
    await until("showsScene('" + final.slice(-2) + "') && !document.querySelector('.month-motion')");
  }
});

test('12个月按四季展示不同背景，年视图、快速翻月、星空和自选照片维持正确风景', {skip: !available, timeout: 30000}, async t => {
  const {command, evaluate, until, url} = await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument', {source:bootstrap + seasonalFixture + '; clockDate=[2026,0,15,12]'});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month')");
  const thumbnails = new Set();
  const seasons = ['winter','winter','spring','spring','spring','summer','summer','summer','autumn','autumn','autumn','winter'];
  for (let i=0; i<12; i++) {
    const month = String(i+1).padStart(2,'0');
    if (i) await evaluate("el('next').click()");
    await until("showsScene('" + month + "')");
    assert.equal(await evaluate('document.body.dataset.season'), seasons[i]);
    const thumbnail = await evaluate(`(async () => {
      const image = new Image();
      image.src=sceneURL().match(/url[(]"([^"]+)"[)]/)[1];
      await image.decode();
      const sample = document.createElement('canvas');
      sample.width=16; sample.height=10;
      sample.getContext('2d').drawImage(image,0,0,16,10);
      return sample.toDataURL();
    })()`);
    thumbnails.add(thumbnail);
  }
  assert.equal(thumbnails.size,12);

  await evaluate("for(let i=0; i<4; i++) el('next').click(); el('prev').click()");
  await until("visibleMonth()==='2027-03' && showsScene('03')");
  await evaluate("el('view-year').click(); el('prev').click()");
  await until("!!yearDay('2026-12-31') && showsScene('03')");
  await evaluate("yearDay('2026-07-15').click(); key('Escape')");
  await until("visibleMonth()==='2026-07' && showsScene('07')");
  await evaluate("el('settings').click(); el('effect-style').value='meteor'; el('effect-style').dispatchEvent(new Event('change')); el('preferences').querySelector('[data-close]').click()");
  await until("sceneURL().includes('night-summer.webp')");
  const skyTone = "getComputedStyle(document.querySelector('.scenery'),'::after').backgroundImage";
  const summerSky = await evaluate(skyTone);
  await evaluate("el('next').click()");
  await until("document.body.dataset.sceneMonth==='08' && sceneURL().includes('night-summer.webp')");
  assert.notEqual(await evaluate(skyTone), summerSky);
  await evaluate("el('next').click()");
  await until("sceneURL().includes('night-autumn.webp')");
  await evaluate(`(async () => {
    el('settings').click();
    const canvas=document.createElement('canvas');
    canvas.width=16; canvas.height=12;
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
    const files=new DataTransfer();
    files.items.add(new File([blob],'custom.png',{type:'image/png'}));
    el('background-image').files=files.files;
    el('background-image').dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
  await until("document.body.classList.contains('has-background') && el('background-photo').naturalWidth>0");
  const photo=await evaluate("el('background-photo').currentSrc");
  await evaluate("el('preferences').querySelector('[data-close]').click(); el('next').click(); el('next').click(); el('next').click(); el('view-year').click(); el('view-month').click()");
  assert.ok(await evaluate("visibleMonth()==='2026-12' && !el('background-photo').hidden"));
  assert.equal(await evaluate("el('background-photo').currentSrc"),photo);
  await evaluate("el('settings').click(); el('reset-background').click()");
  await until("!document.body.classList.contains('has-background') && sceneURL().includes('night-winter.webp')");
  await evaluate("el('effect-style').value='leaves'; el('effect-style').dispatchEvent(new Event('change'))");
  await until("showsScene('12')");
});

const notebookFixture = bootstrap + `
  const originalInvoke = __TAURI__.core.invoke;
  const books = fixture.books = new Map();
  __TAURI__.core.invoke = async (name, args = {}) => {
    if (name === 'notebook_list') return [...books.values()].filter(n => args.known?.[n.id] !== n.rev);
    if (name === 'notebook_dates') return [...books.values()].map(n => n.data.split('\\n')[0]);
    if (name === 'notebook_put') {
      if ((books.get(args.id)?.rev || 0) !== args.rev) throw Error('NOTE_STALE');
      books.set(args.id,{...args,rev:args.rev+1});
      return args.rev+1;
    }
    if (name === 'notebook_search_days') return [...fixture.rows.values()]
      .filter(d => (!args.before || d.date < args.before) && (!args.start || d.date >= args.start) &&
        (!args.end || d.date <= args.end) && (d.body.includes(args.query) || d.date.includes(args.query) || d.body.includes('<!--rili:format-v1-->')))
      .sort((a,b) => b.date.localeCompare(a.date)).slice(0,100);
    if (name === 'vault_create') return {config:'fixture',recovery:'RILI-TEST'};
    if (name === 'vault_seal') return btoa(encodeURIComponent(args.plain));
    if (name === 'vault_open') return decodeURIComponent(atob(args.cipher));
    return originalInvoke(name,args);
  };
  window.q = s => document.querySelector(s);
  window.click = s => q(s).click();
  window.fill = (s,value) => {
    const input = q(s);
    input.value = value;
    input.dispatchEvent(new Event('input',{bubbles:true}));
  };
`;

test('记事本三栏和卡片、日期关联、搜索、锁定与重新打开', {skip: !available, timeout:30000}, async t => {
  const {evaluate, command, until, url} = await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:notebookFixture+`
    window.idleClock=Date.now();
    Date.now=()=>idleClock;
    window.idle=(milliseconds)=>{
      idleClock+=milliseconds;
      window.dispatchEvent(new Event('focus'));
    };
  `});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c => c.name === 'snapshot')");
  await evaluate("click('#view-book')");
  await until("!!q('.bk-create')");
  await evaluate("click('.bk-create')");
  await until("!!q('#book .be-body')");
  await evaluate("fill('.bk-title','春日散步'); q('.be-body').focus(); type('在湖边遇见一只白鹭')");
  assert.equal(await evaluate('riliPrepareClose()'),true);
  await until("[...fixture.books.values()].some(n => n.data.includes('白鹭'))");
  await evaluate("click('[data-mode=cards]')");
  await until("q('.bk-card')?.innerText.includes('春日散步')");
  await evaluate("click('.bk-card');click('[title=关联日历]')");
  await until("!!q('dialog[open] [name=day]')");
  await evaluate("fill('[name=day]','2026-08-16');click('.bk-dialog .primary')");
  await evaluate("riliPrepareClose()");
  await until("!!day('2026-08-16').querySelector('.linked')");
  await evaluate("click('#view-month');day('2026-08-16').querySelector('.day-notes').click()");
  await until("q('.bk-title')?.value === '春日散步'");
  await evaluate("click('[title=返回卡片墙]');click('[data-mode=list]');click('#global-search')");
  assert.equal(await evaluate("!!q('.bk-search')"),false);
  await until("!!q('.finder[open]')");
  await evaluate("fill('.finder input','first line')");
  await until("q('.finder-row')?.innerText.includes('2026-08-31')");
  await evaluate("key('Escape')");
  await until("!q('.finder')");
  await evaluate("click('[title=私密空间]')");
  await until("!!q('[name=password]')");
  await evaluate("fill('[name=password]','examplepass');fill('[name=repeat]','examplepass');click('.bk-dialog .primary')");
  await until("q('.bk-dialog p')?.innerText.includes('RILI-TEST')");
  await evaluate("click('.bk-dialog .primary')");
  await until("!!q('[title=新建私密笔记]')");
  await evaluate("click('.bk-create');q('.be-body').focus();type('绝不出现在摘要');fill('.bk-meta input','保密标签')");
  await until("q('.bk-private')?.innerText === '私密笔记'");
  assert.equal(await evaluate("q('.bk-private').textContent.includes('绝不出现在摘要') || !!q('.bk-private .bk-excerpt')"),false);
  await evaluate("fill('.bk-title','不可见内容')");
  await until("q('.bk-private')?.innerText === '不可见内容'");
  await evaluate("riliPrepareClose()");
  assert.equal(await evaluate("[...fixture.books.values()].some(n=>n.data.includes('不可见内容'))"),false);
  await evaluate("click('#global-search')");
  await until("!!q('.finder[open]')");
  await evaluate("fill('.finder input','不可见内容')");
  await until("q('.finder-row')?.innerText.includes('私密')");
  assert.equal(await evaluate("!!q('.finder-row small')"),false);
  await evaluate("key('Escape')");
  await until("!q('.finder')");
  assert.equal(await evaluate("q('#lock-delay').selectedOptions[0].textContent"),'永久不上锁');
  await evaluate("idle(48*60*60*1000)");
  assert.equal(await evaluate("!!q('[title=立即上锁]')"),true);
  await evaluate("click('[title=立即上锁]')");
  await until("!q('[title=立即上锁]') && !q('#book').textContent.includes('不可见内容')");
  await evaluate("click('#global-search')");
  await until("!!q('.finder[open]')");
  await evaluate("fill('.finder input','不可见内容')");
  await until("q('.finder-foot')?.innerText.includes('0 条结果')");
  assert.equal(await evaluate("q('.finder-list').textContent.includes('不可见内容')"),false);
  await evaluate("key('Escape')");
  await until("!q('.finder')");
  await evaluate("click('[title=私密空间]')");
  await until("!!q('[name=secret]')");
  await evaluate("fill('[name=secret]','examplepass');click('.bk-dialog .primary')");
  await until("q('.bk-private')?.innerText==='不可见内容'");
  assert.equal(await evaluate("q('#book').textContent.includes('绝不出现在摘要')"),false);
  await evaluate("click('.bk-private')");
  await until("q('.bk-title')?.value === '不可见内容'");
  await evaluate("q('#lock-delay').value='1';q('#lock-delay').dispatchEvent(new Event('change'));idle(59_999)");
  assert.equal(await evaluate("!!q('[title=立即上锁]')"),true);
  await evaluate("idle(1)");
  await until("!q('[title=立即上锁]') && !q('#book').textContent.includes('不可见内容')");
  await command('Page.reload');
  await until("window.fixture?.calls.some(c=>c.name==='snapshot')");
  assert.equal(await evaluate("q('#lock-delay').value"),'1');
});

test('自动检查间隔两小时，空检查不传正文，离线恢复合并触发，笔记停笔不单独上传', {skip: !available, timeout: 25000}, async t => {
  const {evaluate, command, until, url} = await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:notebookFixture + `
    fixture.changes = {months:[],notebook:false};
    window.syncCalls = () => fixture.calls.filter(c => ['sync_probe','sync_month','notebook_sync'].includes(c.name))
      .map(c => c.data.month || c.name);
    window.resumeAt = (h,m) => {
      clockDate = [2026,7,16,h,m];
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('online'));
    };
  `});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c => c.name==='sync_probe') && !q('#manual-sync').disabled");
  assert.deepEqual(await evaluate("syncCalls()"), ['sync_probe']);
  await evaluate("click('#view-book')");
  await until("!!q('.bk-create')");
  await evaluate("click('.bk-create')");
  await until("!!q('.bk-title')");
  await evaluate("fill('.bk-title','本机先存'); riliPrepareClose()");
  await until("[...fixture.books.values()].some(n => n.data.includes('本机先存'))");
  await evaluate("fixture.changes={months:['2028-02'],notebook:true}; resumeAt(13,59)");
  await new Promise(resolve => setTimeout(resolve, 2200));
  assert.deepEqual(await evaluate("syncCalls()"), ['sync_probe']);
  await evaluate("resumeAt(14,0)");
  await until("syncCalls().length===4 && !q('#manual-sync').disabled");
  assert.deepEqual(await evaluate("syncCalls()"), ['sync_probe','sync_probe','notebook_sync','2028-02']);
  await evaluate("fixture.changes={months:[],notebook:false}; Object.defineProperty(navigator,'onLine',{configurable:true,value:false}); resumeAt(16,0)");
  assert.equal(await evaluate('syncCalls().length'),4);
  await evaluate("delete navigator.onLine; resumeAt(16,1)");
  await until("syncCalls().length===5 && !q('#manual-sync').disabled");
  assert.equal(await evaluate('syncCalls().at(-1)'),'sync_probe');
  await evaluate("click('#view-month'); click('#settings'); click('#manual-sync')");
  await until("syncCalls().length===6 && !q('#manual-sync').disabled");
  assert.equal(await evaluate('syncCalls().at(-1)'),'sync_probe');
});

test('全局搜索从月历和年历直达笔记和跨月计划，侧栏更多可切换分类', {skip: !available, timeout: 25000}, async t => {
  const {evaluate,command,until,url} = await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:notebookFixture + `
    fixture.rows.set('2027-05-04',{date:'2027-05-04',body:'去看春<strong>日</strong>展览<!--rili:format-v1-->',revision:1});
    const addNote = (id,title,tags,body,deleted=false) => books.set(id,{id,rev:1,
      data:'<!--rili-note:'+JSON.stringify({id,title,tags,deleted})+'-->\\n'+body});
    addNote('a','春日散步','旅行','湖边的白鹭');
    addNote('b','露营清单','周末','春日野餐，带上帐篷');
    addNote('c','春日旧稿','','已删除',true);
    addNote('d','周末书单','读书','走进一片森林');
    addNote('e','下次远足','旅行','山顶见');
  `});
  await command('Emulation.setDeviceMetricsOverride',{width:1160,height:760,deviceScaleFactor:1,mobile:false});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month')");
  await evaluate("click('#global-search')");
  await until("document.activeElement===q('.finder input')");
  await evaluate("fill('.finder input','春日')");
  await until("document.querySelectorAll('.finder-row').length===3");
  assert.equal(await evaluate("q('.finder').innerText.includes('旧稿') || q('.finder').innerText.includes('rili:')"),false);
  assert.equal(await evaluate("document.querySelectorAll('.finder-row mark').length"),3);
  await evaluate("key('ArrowDown');key('Enter')");
  await until("q('.bk-title')?.value==='露营清单'");
  assert.equal(await evaluate("q('.bk-side').innerText.includes('最近编辑')"),false);
  await evaluate("click('.bk-more')");
  await until("!!q('.bk-menu [title=最近编辑]')");
  assert.equal(await evaluate("q('.bk-menu').getBoundingClientRect().bottom < q('.bk-more').getBoundingClientRect().top"),true);
  await evaluate("click('.bk-menu [title=最近编辑]')");
  await until("q('.bk-more').innerText.includes('最近编辑')");
  await evaluate("click('[title=专注写作]');click('#global-search')");
  await until("!!q('.finder[open]')");
  await evaluate("fill('.finder input','旅行')");
  await until("document.querySelectorAll('.finder-row').length===2");
  await evaluate("key('Escape')");
  await until("!q('.finder') && !!q('#book.bk-focus')");
  await evaluate("click('#view-year');window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyK',key:'k',metaKey:true}))");
  await until("!!q('.finder[open]')");
  await evaluate("click('[data-scope=day]');fill('.finder input','春日')");
  await until("q('.finder-row strong')?.textContent==='2027-05-04'");
  await evaluate("key('Enter')");
  await until("!!day('2027-05-04')?.querySelector('.inline-editor')");
  assert.ok(await evaluate("day('2027-05-04').innerText.includes('春日展览')"));
});

test('全局搜索可查超过百条的旧计划，输入后立即回车打开准确日期', {skip: !available, timeout:20000}, async t => {
  const {evaluate,command,until,url} = await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:notebookFixture + `
    for (let i=0;i<105;i++) {
      const date = (1900+i)+'-02-01';
      fixture.rows.set(date,{date,body:'每年体检',revision:1});
    }
  `});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month')");
  await evaluate("click('#global-search')");
  await until("!!q('.finder[open]')");
  await evaluate("fill('.finder input','体检')");
  await until("q('.finder-foot')?.innerText.includes('105 条结果')");
  await evaluate("fill('.finder input','1900-02-01');key('Enter')");
  await until("!!day('1900-02-01')?.querySelector('.inline-editor')");
  assert.ok(await evaluate("day('1900-02-01').innerText.includes('每年体检')"));
});

test('多关键词、首字母、标签、文件夹与日期筛选，直接定位正文', {skip: !available, timeout:25000}, async t => {
  const {evaluate,command,until,url} = await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:notebookFixture + `
    function put(id,meta,body='') {
      books.set(id,{id,rev:1,data:'<!--rili-note:'+JSON.stringify({id,...meta})+'-->\\n'+body});
    }
    put('folder',{title:'工作',kind:'folder'});
    put('a',{title:'账号备忘',date:'2026-08-01',folder:'folder',tags:'常用'},'湖边有一只白鹭');
    put('b',{title:'账号清单',tags:'旅行'},'白鹭');
    fixture.rows.set('2026-08-07',{date:'2026-08-07',body:'参观展览',revision:1});
  `});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month')");
  await evaluate("click('#global-search')");
  await until("!!q('.finder[open]')");
  await evaluate("fill('.finder input','zh 白鹭');click('.finder-scopes [title=筛选]')");
  await until("document.querySelectorAll('.finder-row').length===2");
  assert.equal(await evaluate("q('.finder-row mark').textContent"),'账号');
  await evaluate("q('.finder-filters select:last-of-type').value='folder'; q('.finder-filters select:last-of-type').dispatchEvent(new Event('change'))");
  await until("document.querySelectorAll('.finder-row').length===1");
  await evaluate("q('.finder-filters select').value='旅行';q('.finder-filters select').dispatchEvent(new Event('change'))");
  await until("!!q('.finder-empty')");
  await evaluate("click('[title=清空筛选]');q('.finder-filters input').value='2026-08-01';q('.finder-filters input').dispatchEvent(new Event('change'))");
  await until("q('.finder-row')?.innerText.includes('账号备忘') && document.querySelectorAll('.finder-row').length===1");
  await evaluate("click('.finder-row')");
  await until("q('.bk-title')?.value==='账号备忘'");
  await until("getSelection().toString()==='白鹭'");
  await evaluate("click('#global-search')");
  await until("!!q('.finder[open]')");
  await evaluate("fill('.finder input','zl');key('Enter')");
  await until("!!day('2026-08-07')?.querySelector('.inline-editor')");
  await until("getSelection().toString()==='展览'");
});

test('搜索本周未完成能定位跨年条目，按月筛选和最近修改可组合关键词', {skip:!available,timeout:20000}, async t=>{
  const {evaluate,command,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:notebookFixture+`
    clockDate=[2027,0,4,12];
    const dayFixture=(date,body)=>fixture.rows.set(date,{date,body,revision:1});
    dayFixture('2026-12-31','〔5天〕 春游');
    dayFixture('2027-01-04','- [x] 春游\\n安排周报\\n复核计划');
    for (const [id, title, updated] of [
      ['old','旧版旅行笔记',new Date(2026,11,1).getTime()],
      ['fresh','近期旅行笔记',new Date(2027,0,2).getTime()]
    ]) books.set(id,{id,rev:1,data:'<!--rili-note:'+JSON.stringify({id,title,updated})+'-->\\n行程'});
  `});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month')");
  await evaluate("click('#global-search')");
  await until("!!q('.finder[open]')");
  await evaluate("fill('.finder input','本周未完成')");
  await until("q('.finder-foot')?.textContent.includes('3 条结果')");
  await evaluate("fill('.finder input','本周未完成 春游')");
  await until("q('.finder-foot')?.textContent.includes('1 条结果')");
  assert.match(await evaluate("q('.finder-row strong').textContent"),/自 2026-12-31/);
  await evaluate("key('Enter')");
  await until("!!day('2026-12-31')?.querySelector('.inline-editor') && getSelection().toString()==='春游'");
  await evaluate("click('#global-search')");
  await until("!!q('.finder[open]')");
  await evaluate("fill('.finder input','上个月 春游')");
  await until("q('.finder-row strong')?.textContent==='2026-12-31'");
  await evaluate("fill('.finder input','最近修改 旅行')");
  await until("q('.finder-row strong')?.textContent==='近期旅行笔记'");
  assert.equal(await evaluate("document.querySelectorAll('.finder-row').length"),1);
});

test('直接送到窗口的搜索快捷键遵守改键和关闭设置', {skip: !available, timeout:20000}, async t=>{
  const {evaluate,command,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:notebookFixture});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c=>c.name==='panel_config')");
  const press = code => evaluate(`window.dispatchEvent(new KeyboardEvent('keydown',{code:'${code}',metaKey:true,altKey:true,cancelable:true}))`);
  const setKey = value => evaluate(`q('#search-shortcut').value='${value}';q('#search-shortcut').dispatchEvent(new Event('change'))`);
  assert.equal(await press('KeyK'),false);
  await until("!!q('.finder[open]')");
  await evaluate("q('.finder[open]').close()");
  await setKey(2);
  assert.equal(await press('KeyK'),true);
  assert.equal(await press('KeyF'),false);
  await until("!!q('.finder[open]')");
  await evaluate("q('.finder[open]').close()");
  await setKey(0);
  assert.equal(await press('KeyF'),true);
  assert.equal(await press('KeyK'),true);
  assert.equal(await evaluate("!!q('.finder[open]')"),false);
});

test('启动只下载不提前上传，菜单栏使用今天和明天的计划并支持跨年', {skip: !available, timeout:20000}, async t=>{
  const {evaluate,command,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:notebookFixture+`
    clockDate=[2026,11,31,12];
    localStorage.setItem('rili.sync.lastAt',String(new Date(2026,11,31,11).getTime()));
    fixture.changes={months:['2027-01'],notebook:true};
    fixture.rows.set('2026-12-31',{date:'2026-12-31',body:'- [x] 归档',revision:1});
    fixture.rows.set('2027-01-01',{date:'2027-01-01',body:'去看日出',revision:1});
    __TAURI__.event.listen=async(name,cb)=>{if(name==='calendar-navigate')fixture.menu=payload=>cb({payload})};
  `});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month') && !q('#manual-sync').disabled");
  assert.deepEqual(await evaluate("fixture.calls.filter(c=>['sync_probe','sync_month','notebook_sync'].includes(c.name)).map(c=>c.data.pullOnly)"),[true,true,true]);
  await evaluate("fixture.menu('panel-refresh')");
  await until("fixture.calls.some(c=>c.name==='panel_data')");
  assert.deepEqual(await evaluate("fixture.calls.find(c=>c.name==='panel_data').data"),{today:'☑  归档',tomorrow:'·  去看日出'});
  await evaluate("fixture.menu('panel-tomorrow')");
  await until("!!day('2027-01-01')?.querySelector('.inline-editor')");
  await evaluate("clockDate=[2026,11,31,13];window.dispatchEvent(new Event('focus'))");
  await until("fixture.calls.filter(c=>c.name==='sync_month').length===2");
  assert.equal(await evaluate("fixture.calls.filter(c=>c.name==='sync_month').at(-1).data.pullOnly"),false);
});

test('从本机备份恢复副本时保留原笔记', {skip: !available, timeout:20000}, async t=>{
  const {evaluate,command,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:notebookFixture+`
    const previous=__TAURI__.core.invoke;
    const header='<!--rili-note:{"id":"a","title":"出行"}-->';
    books.set('a',{id:'a',data:header+'\\n新计划',rev:1});
    __TAURI__.core.invoke=async(name,args)=>{
      if(name==='backup_run')return ['2026-08-16'];
      if(name==='backup_index')return [{id:'a',header,private:false}];
      if(name==='backup_record')return header+'\\n旧计划';
      return previous(name,args);
    }
  `});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_month')");
  await evaluate("click('#settings');click('#backup-restore')");
  await until("!!q('[name=key]')");
  await evaluate("click('.bk-dialog[open] .primary')");
  await until("!!q('[name=item]')");
  await evaluate("click('.bk-dialog[open] .primary')");
  await until("q('.bk-title')?.value==='出行（恢复副本）'");
  assert.equal(await evaluate("fixture.books.size===2 && fixture.books.get('a').data.includes('新计划') && q('.be-body').innerText.includes('旧计划')"),true);
});

test('暂停自动同步与重启、调整间隔、关闭启动检查、离线补查和手动同步', {skip:!available,timeout:30000},async t=>{
  const {command,evaluate,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:notebookFixture+`
    fixture.changes={months:[],notebook:false};
    window.probes=()=>fixture.calls.filter(c=>c.name==='sync_probe').map(c=>c.data.pullOnly);
    window.at=(h,m)=>{clockDate=[2026,7,16,h,m];window.dispatchEvent(new Event('focus'))};
    window.change=(id,value)=>{const el=q(id);el.value=value;el.dispatchEvent(new Event('change'))};
    if(sessionStorage.getItem('restart')) clockDate=JSON.parse(sessionStorage.getItem('restart'));
  `});
  const restart = async (h,m)=>{
    await evaluate(`sessionStorage.setItem('restart',JSON.stringify([2026,7,16,${h},${m}]))`);
    await command('Page.reload');
    await until("window.fixture?.calls.some(c=>c.name==='backup_run') && !q('#manual-sync').disabled");
  };
  await command('Page.navigate',{url});
  await until("window.probes?.().length===1 && !q('#manual-sync').disabled");
  assert.equal(await evaluate("q('#sync-interval').value"),'120');
  assert.deepEqual(await evaluate("[...q('#sync-interval').options].map(o=>o.value)"),['5','15','30','60','120','360','720','1440','custom']);
  await evaluate("click('#settings');click('#sync-auto');at(15,30)");
  assert.deepEqual(await evaluate("probes()"),[false]);
  await restart(16,0);
  assert.equal(await evaluate("q('#sync-auto').checked"),false);
  assert.deepEqual(await evaluate('probes()'),[]);
  await evaluate("click('#settings');click('#manual-sync')");
  await until("probes().length===1 && !q('#manual-sync').disabled");
  await evaluate("at(16,30);click('#sync-auto');change('#sync-interval','15');at(16,44)");
  assert.deepEqual(await evaluate('probes()'),[false]);
  await evaluate('at(16,45)');
  await until("probes().length===2 && !q('#manual-sync').disabled");
  await evaluate("at(16,46);change('#sync-interval','custom');fill('#sync-minutes','0');click('#sync-apply')");
  assert.equal(await evaluate("q('#sync-minutes').validity.valid"),false);
  await evaluate("fill('#sync-minutes','7');click('#sync-apply');click('#sync-startup')");
  await restart(16,52);
  assert.deepEqual(await evaluate("[q('#sync-minutes').value,q('#sync-startup').checked,probes()]"),['7',false,[]]);
  await evaluate("Object.defineProperty(navigator,'onLine',{configurable:true,value:false});at(16,53)");
  assert.deepEqual(await evaluate('probes()'),[]);
  await evaluate("delete navigator.onLine; window.dispatchEvent(new Event('online'));at(16,54)");
  await until("probes().length===1 && !q('#manual-sync').disabled");
  await evaluate("click('#settings');click('#sync-startup')");
  await restart(16,55);
  await until('probes().length===1');
  assert.deepEqual(await evaluate("probes()"),[true]);
});

test('返回前台补查和系统唤醒只下载，离线及短时失败恢复不改变两小时上传时点', {skip:!available,timeout:20000},async t=>{
  const {command,evaluate,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:notebookFixture+`
    fixture.changes={months:[],notebook:false};
    const baseListen=__TAURI__.event.listen;
    __TAURI__.event.listen=async(name,cb)=>{
      if(name==='calendar-navigate') fixture.wake=()=>cb({payload:'sync-wake'});
      return baseListen(name,cb);
    };
    window.probes=()=>fixture.calls.filter(c=>c.name==='sync_probe').map(c=>c.data.pullOnly);
    window.at=(h,m,event='focus')=>{
      clockDate=[2026,7,16,h,m];
      if(event==='wake')fixture.wake();
      else window.dispatchEvent(new Event(event));
    };
  `});
  await command('Page.navigate',{url});
  await until("window.probes?.().length===1 && !q('#manual-sync').disabled");
  await evaluate("at(12,1,'blur');at(12,4);at(12,5,'blur');at(12,10)");
  await until("probes().length===2 && !q('#manual-sync').disabled");
  assert.deepEqual(await evaluate("probes()"),[false,true]);
  await evaluate("at(12,10,'wake');at(12,11,'blur');Object.defineProperty(navigator,'onLine',{configurable:true,value:false});at(12,20)");
  assert.equal(await evaluate("probes().length"),2);
  await evaluate("delete navigator.onLine;fixture.syncError='无法连接 GitHub';at(12,20,'online')");
  await until("probes().length===3 && !q('#manual-sync').disabled");
  await evaluate("fixture.syncError='';at(12,21,'wake')");
  await until("probes().length===4 && !q('#manual-sync').disabled");
  await evaluate("at(13,59,'wake')");
  await until("probes().length===5 && !q('#manual-sync').disabled");
  await evaluate("at(14,0)");
  await until("probes().length===6 && !q('#manual-sync').disabled");
  assert.deepEqual(await evaluate("probes()"),[false,true,true,true,true,false]);
  await evaluate("click('#sync-resume');at(14,10,'wake')");
  assert.equal(await evaluate('probes().length'),6);
});

const githubMock = notebookFixture+`
  const nativeCall=__TAURI__.core.invoke;
  window.requests=[];
  window.actions=()=>requests.map(r=>r.action);
  window.signedOut=false;
  __TAURI__.core.invoke=async(name,args)=>{
    if(name==='snapshot')return {...await nativeCall(name,args),signedOut};
    if(name!=='github_account')return nativeCall(name,args);
    const r=args.request; requests.push(r);
    if(r.action==='config')return {client:'Iv1.TestSync',creator:'Iv1.TestCreate'};
    if(r.action==='start')return {code:'TEST-CODE',wait:.08};
    if(r.action==='poll')return {ready:true};
    if(r.action==='quick')return fixture.quick || {repo:fixture.repo || 'test/day-by-day-content'};
    if(r.action==='owner')return {owner:'test'};
    if(r.action==='list')return {repos:['test/new','me/calendar']};
    if(r.action==='bind'){fixture.repo=r.repo;signedOut=false}
    if(r.action==='logout'){
      if(fixture.logoutError) throw Error(fixture.logoutError);
      signedOut=true;
    }
    if(r.action==='create')return {repo:'test/new'};
  };
`;

test('高级设置可退出 GitHub，取消或钥匙串失败保留登录，重新登录直连原仓库', {skip:!available,timeout:20000},async t=>{
  const {command,evaluate,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:githubMock+";fixture.repo='me/calendar'"});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_probe') && !q('#account-action').disabled");
  await evaluate("click('#settings')");
  assert.deepEqual(await evaluate("[q('#account-action').hidden,q('#sync-connected').hidden,q('#sync-schedule').textContent.includes('上次同步检查'),q('#preferences').innerText.includes('me/calendar')]"),[true,false,true,false]);
  await evaluate("click('#manage-sync')");
  assert.ok(await evaluate("q('#account-summary').innerText.includes('me/calendar')"));
  await evaluate("click('#github-logout')");
  assert.deepEqual(await evaluate("[q('#connection').open,q('#github-exit').hidden,document.activeElement.id,actions().includes('logout')]"),[true,false,'github-cancel-exit',false]);
  await evaluate("click('#github-cancel-exit')");
  assert.deepEqual(await evaluate("[q('#preferences').open,q('#connection').open,actions().includes('logout')]"),[true,false,false]);
  await evaluate("fixture.logoutError='钥匙串失败';click('#manage-sync');click('#github-logout');click('#github-confirm-exit')");
  await until("!q('#connect-error').hidden && q('#connect-error').textContent.includes('钥匙串失败')");
  assert.deepEqual(await evaluate("[signedOut,q('#connection').open,q('#github-confirm-exit').disabled]"),[false,true,false]);
  await evaluate("fixture.logoutError='';fixture.calls.length=0;click('#github-confirm-exit');click('#github-confirm-exit')");
  await until("q('#account-action').textContent==='重新登录 GitHub' && !q('#connection').open");
  await evaluate("clockDate=[2026,7,18,8];window.dispatchEvent(new Event('online'));window.dispatchEvent(new Event('focus'))");
  assert.deepEqual(await evaluate("[actions().filter(a=>a==='logout').length,fixture.repo,fixture.calls.some(c=>c.name==='sync_probe')]"),[2,'me/calendar',false]);
  await evaluate("click('#account-action')");
  await until("q('#account-action').hidden && fixture.calls.some(c=>c.name==='sync_probe')");
  assert.equal(await evaluate("requests.find(r=>r.action==='bind').repo"),'me/calendar');
});

test('首次登录只需一个入口，安装授权后切回应用自动建库并同步一次', {skip:!available,timeout:20000},async t=>{
  const {command,evaluate,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:githubMock+";fixture.repo='';fixture.quick={install:'test/day-by-day-content'}"});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c=>c.name==='backup_run')");
  await evaluate("click('#settings')");
  assert.deepEqual(await evaluate("[actions(),q('#sync-connected').hidden,q('#account-action').hidden]"),[[],true,false]);
  await evaluate("click('#account-action')");
  await until("actions().includes('install')");
  assert.equal(await evaluate("actions().includes('bind')"),false);
  await evaluate("fixture.quick=null;window.dispatchEvent(new Event('focus'));window.dispatchEvent(new Event('focus'))");
  await until("!q('#connection').open && fixture.calls.some(c=>c.name==='sync_probe')");
  assert.deepEqual(await evaluate("[fixture.repo,actions().filter(a=>a==='bind').length,actions().includes('list'),actions().filter(a=>a==='start').length]"),['test/day-by-day-content',1,false,1]);
});

test('安装时取消，切回应用不能继续建库或上传', {skip:!available,timeout:20000},async t=>{
  const {command,evaluate,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:githubMock+";fixture.repo='';fixture.quick={install:'test/day-by-day-content'}"});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c=>c.name==='backup_run')");
  await evaluate("click('#settings');click('#account-action')");
  await until("actions().includes('install')");
  await evaluate("click('#connection [data-close]')");
  await until("actions().includes('cancel')");
  await evaluate("fixture.quick=null;window.dispatchEvent(new Event('focus'))");
  assert.deepEqual(await evaluate("[actions().filter(a=>a==='quick').length,actions().includes('bind'),fixture.repo]"),[1,false,'']);
});

test('设备登录只接受现有绑定、取消和退出不改变仓库，退出后暂停同步', {skip:!available,timeout:20000},async t=>{
  const {command,evaluate,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:githubMock});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_probe') && !q('#manage-sync').disabled");
  await evaluate("click('#settings');click('#manage-sync');click('#github-signin')");
  await until("actions().includes('open_device')");
  assert.equal(await evaluate("q('#github-new').hidden"),true);
  await evaluate("click('#github-back')");
  await until("actions().includes('cancel')");
  assert.equal(await evaluate("q('#github-code').textContent"),'');
  await evaluate("click('#github-signin')");
  await until("q('#github-repo').value==='me/calendar'");
  assert.equal(await evaluate("q('#github-repo').options.length"),1);
  await evaluate("click('#github-bind')");
  await until("actions().includes('bind') && !q('#connection').open && !q('#manual-sync').disabled");
  await evaluate("click('#settings');click('#manage-sync');click('#github-logout');click('#github-confirm-exit')");
  await until("q('#sync-schedule').textContent.includes('退出登录')");
  await evaluate("fixture.calls.length=0;clockDate=[2026,7,18,8];window.dispatchEvent(new Event('focus'));click('#manual-sync')");
  assert.deepEqual(await evaluate("[q('#connection').open,fixture.repo,fixture.calls.filter(c=>c.name==='sync_probe').length]"),[true,'me/calendar',0]);
});
test('新用户建库单独授权并二次确认，连接仓库时改用同步应用', {skip:!available,timeout:20000},async t=>{
  const {command,evaluate,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:githubMock+";fixture.repo=''"});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c=>c.name==='backup_run')");
  await evaluate("click('#settings')");
  assert.equal(await evaluate("q('#account-action').textContent"),'使用 GitHub 登录并开启同步');
  await evaluate("click('#manage-sync');click('#github-new');fill('#github-name','new');click('#github-authorize-create')");
  await until("!q('#github-confirm-create').hidden");
  assert.equal(await evaluate("actions().includes('create')"),false);
  await evaluate("click('#github-confirm-create')");
  await until("q('#github-status').textContent.includes('test/new')");
  assert.equal(await evaluate("actions().includes('bind')"),false);
  await evaluate("click('#github-signin')");
  await until("q('#github-repo').value==='test/new'");
  assert.deepEqual(await evaluate("requests.filter(r=>r.action==='start').map(r=>[r.client,r.create])"),[['Iv1.TestCreate',true],['Iv1.TestSync',false]]);
});

const planFixture=bootstrap+`
  window.q=s=>document.querySelector(s);
  window.row=d=>fixture.rows.get(d)?.body;
  window.put=(date,body)=>fixture.rows.set(date,{date,body,revision:1,conflict:null});
  put('2026-08-15','待办\\n- [x] 做完');
  put('2026-08-16','开会');
  const base=__TAURI__.core.invoke;
  __TAURI__.core.invoke=async(name,data)=>{
    const result=await base(name,data);
    if(name==='snapshot')return {...result,pending:1,pendingNotes:2};
    if(name==='check_update')return '0.7.1';
    if(name==='install_update')throw Error('下载或签名校验失败，未安装更新');
    if(name==='edit_plans'){
      for(const e of data.edits)if((row(e.date)??'')!==e.before)throw Error('内容已变化');
      for(const e of data.edits)put(e.date,e.body);
    }
    return result;
  };
`;

test('顺延可选择部分计划和撤销，重复保留原计划，过期撤销不会覆盖新内容', {skip:!available,timeout:20000},async t=>{
  const {command,evaluate,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:planFixture});
  await command('Page.navigate',{url});
  await until("window.q && !q('#carry-plans')?.hidden && q('#carry-plans')?.offsetWidth>0");
  await evaluate("put('2026-08-15','待办\\n- [x] 做完\\n留在昨天');fixture.changed()");
  await until("q('#carry-plans').textContent.includes('2 条')");
  await evaluate("q('#carry-plans').click();q('#carry-choices input[value=\"2\"]').click();q('#carry-apply').click()");
  await until("row('2026-08-16')==='开会\\n待办' && !q('#plan-undo').disabled");
  assert.equal(await evaluate("row('2026-08-15')"),'- [x] 做完\n留在昨天');
  await evaluate("q('#plan-undo').click()");
  await until("row('2026-08-16')==='开会' && !q('#plan-undo').disabled");
  await evaluate(`day('2026-08-16').querySelector('.plan-grip').click();
    q('#plan-mode').value='repeat';q('#plan-mode').dispatchEvent(new Event('input'));
    q('#plan-count').value=2;q('#plan-apply').click()`);
  await until("row('2026-08-30')==='开会' && !q('#plan-undo').disabled");
  assert.deepEqual(await evaluate("[row('2026-08-16'),row('2026-08-23')]"),['开会','开会']);
  await evaluate("put('2026-08-23','后来编辑');q('#plan-undo').click()");
  await until("q('#plan-message').textContent.includes('内容已变化')");
  assert.equal(await evaluate("row('2026-08-23')"),'后来编辑');
});

test('工作日重复预览补班日期，跳过整个春节假期', {skip:!available,timeout:20000},async t=>{
  const {command,evaluate,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:planFixture+
    ";clockDate=[2026,1,13,12];put('2026-02-13','值班')"});
  await command('Page.navigate',{url});
  await until("day('2026-02-13')?.querySelector('.plan-grip')");
  await evaluate(`day('2026-02-13').querySelector('.plan-grip').click();
    q('#plan-mode').value='repeat';q('#plan-period').value='workday';q('#plan-count').value=2;
    q('#plan-period').dispatchEvent(new Event('input'));`);
  assert.match(await evaluate("q('#repeat-preview').textContent"),/2026-02-14 到 2026-02-24/);
  await evaluate("q('#plan-apply').click()");
  await until("row('2026-02-24')==='值班'");
  assert.deepEqual(await evaluate("['2026-02-14','2026-02-15','2026-02-23'].map(d=>row(d)??null)"),['值班',null,null]);
});

test('拖动手柄悬停下月箭头，跨月放置后可撤销', {skip:!available,timeout:20000},async t=>{
  const {command,evaluate,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:planFixture});
  await command('Page.navigate',{url});
  await until("window.q && day('2026-08-16')?.querySelector('.plan-grip')");
  const center=sel=>evaluate(`(()=>{const r=q('${sel}').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  const mouse=(type,p,buttons)=>command('Input.dispatchMouseEvent',{type,...p,button:'left',buttons,clickCount:1});
  const start=await center('[data-date="2026-08-16"] .plan-grip');
  await mouse('mouseMoved',start,0);
  await mouse('mousePressed',start,1);
  await mouse('mouseMoved',await center('#next'),1);
  await until("q('#month').textContent==='九月'");
  const end=await center('[data-date="2026-09-10"]');
  await mouse('mouseMoved',end,1);
  await mouse('mouseReleased',end,0);
  await until("row('2026-09-10')==='开会' && !q('#plan-undo').disabled");
  assert.equal(await evaluate("row('2026-08-16')"),'');
  await evaluate("q('#plan-undo').click()");
  await until("row('2026-08-16')==='开会' && row('2026-09-10')===''");
});

test('同步详情区分日期和笔记，手动检查更新和安装签名错误可恢复', {skip:!available,timeout:20000},async t=>{
  const {command,evaluate,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:planFixture});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_probe') && !q('#manage-sync').disabled");
  await evaluate("q('#status').click()");
  assert.match(await evaluate("q('#sync-detail').textContent"),/1 个日期，2 条笔记记录/);
  await evaluate("q('#app-update').click()");
  await until("q('#app-update').textContent==='更新并重启'");
  assert.equal(await evaluate("fixture.calls.some(c=>c.name==='install_update')"),false);
  await evaluate("q('#app-update').click()");
  await until("q('#update-state').textContent.includes('签名校验失败')");
  assert.deepEqual(await evaluate("[q('#app-update').disabled,q('#install-progress').open,fixture.calls.find(c=>c.name==='install_update').data.version]"),[false,false,'0.7.1']);
});

test('自动检查新版本可关闭，重新开启后仅提示，不自动安装', {skip:!available,timeout:20000},async t=>{
  const {command,evaluate,until,url}=await browser(t);
  const source=planFixture+`
    localStorage.setItem('rili.update.auto','false');
    const originalTimer=window.setTimeout;
    window.setTimeout=(cb,delay,...args)=>originalTimer(cb,delay===6000?50:delay,...args);
    window.countUpdates=()=>fixture.calls.filter(c=>c.name==='check_update').length;
  `;
  await command('Page.addScriptToEvaluateOnNewDocument',{source});
  await command('Page.navigate',{url});
  await until("window.fixture?.calls.some(c=>c.name==='sync_probe') && !q('#manage-sync').disabled");
  await evaluate("q('#settings').click();window.dispatchEvent(new Event('online'));new Promise(resolve=>setTimeout(resolve,110))");
  assert.deepEqual(await evaluate("[q('#auto-update').checked,countUpdates()]"),[false,0]);
  await evaluate("q('#auto-update').click()");
  await until("countUpdates()===1 && q('#settings').classList.contains('has-update')");
  assert.equal(await evaluate("fixture.calls.some(c=>c.name==='install_update')"),false);
});

const agendaFixture=planFixture+`
  window.input=(selector,value)=>{
    const el=q(selector);
    el.value=value;
    el.dispatchEvent(new Event('input',{bubbles:true}));
  };
  window.alarms=()=>fixture.calls.filter(c=>c.name==='sync_plan_notifications').at(-1)?.data.times;
  const previousInvoke=__TAURI__.core.invoke;
  __TAURI__.core.invoke=async(name,args)=>{
    const result=await previousInvoke(name,args);
    if(name==='plan_permission' && fixture.denied)throw Error('未允许通知');
    if(name==='snapshot')return {...result,scheduled:result.days.filter(d=>/天〕|⏰/.test(d.body)),
      days:result.days.filter(d=>d.date>=args.start && d.date<=args.end)};
    return result;
  };
`;

test('日程快捷添加与取消提醒，中文输入、通知拒绝和重复提交不会误写', {skip:!available,timeout:20000},async t=>{
  const {command,evaluate,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:agendaFixture});
  await command('Page.navigate',{url});
  await until("window.q && day('2026-08-16')?.querySelector('.plan-grip')");
  await evaluate("window.dispatchEvent(new KeyboardEvent('keydown',{code:'Digit4',metaKey:true}))");
  await until("q('#agenda').open && q('.agenda-row')");
  assert.equal(await evaluate("document.activeElement.getAttribute('aria-label')"),'快捷添加计划');
  await evaluate(`
    const field=q('#agenda-add input');
    field.dispatchEvent(new CompositionEvent('compositionstart'));
    input('#agenda-add input','今天到后天下午三点出差');
    q('#agenda-add').requestSubmit();
    field.dispatchEvent(new CompositionEvent('compositionend'));
    q('#agenda-add .alarm input').click();
    fixture.denied=true;
    q('#agenda-add').requestSubmit();
  `);
  await until("q('#agenda .quick-preview').textContent.includes('未允许通知')");
  assert.equal(await evaluate("row('2026-08-16')"),'开会');
  assert.equal(await evaluate("q('#agenda .end-day').value"),'2026-08-18');
  await evaluate("fixture.denied=false;q('#agenda-add').requestSubmit();q('#agenda-add').requestSubmit()");
  await until("alarms()?.length===1 && day('2026-08-18').querySelector('.continuation')");
  assert.equal(await evaluate("row('2026-08-16')"),'开会\n⏰15:00 〔3天〕 出差');
  assert.equal(await evaluate("row('2026-08-17')??null"),null);
  assert.equal(await evaluate("fixture.calls.filter(c=>c.name==='edit_plans').length"),1);
  assert.equal(await evaluate("alarms()[0]===new Date(2026,7,16,15).getTime()/1000"),true);
  await until("q('#agenda-list').textContent.includes('出差')");
  await evaluate("q('#agenda [aria-label=\"标为完成 · 出差\"]').click()");
  await until("alarms().length===0 && day('2026-08-17').querySelector('.continuation .check').getAttribute('aria-checked')==='true'");
  await evaluate("q('#agenda [data-close]').click();day('2026-08-18').querySelector('.continuation .check').click()");
  await until("alarms().length===1");
  await evaluate("q('#settings').click();q('#plan-notifications').click()");
  await until("alarms().length===0");
  assert.ok(await evaluate("row('2026-08-16').includes('⏰15:00')"));
});

test('月历安排跨月计划，从后续日期修改同一条计划，保留其他行', {skip:!available,timeout:20000},async t=>{
  const {command,evaluate,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:agendaFixture});
  await command('Page.navigate',{url});
  await until("window.q && day('2026-08-31')?.querySelector('.plan-grip')");
  await evaluate(`
    day('2026-08-31').querySelector('.plan-grip').click();
    input('#plan-mode','schedule');input('#schedule-options .end-day','2026-10-02');
    input('#schedule-options .start-time','10:25');q('#schedule-options .alarm input').click();
    q('#plan-apply').click();
  `);
  await until("row('2026-08-31').includes('⏰10:25') && alarms()?.length===1 && !q('#plan-apply').disabled");
  await evaluate("q('#next').click();q('#next').click()");
  await until("day('2026-10-02')?.querySelector('.continuation') && !day('2026-10-03').querySelector('.continuation')");
  await evaluate("day('2026-10-02').querySelector('.continuation .line-text').click()");
  assert.equal(await evaluate("q('#schedule-options .start-day').value"),'2026-08-31');
  await evaluate("input('#schedule-options .end-day','2026-09-15');q('#schedule-options .alarm input').click();q('#plan-apply').click()");
  await until("alarms().length===0 && !day('2026-10-02').querySelector('.continuation')");
  assert.equal(await evaluate("row('2026-08-31')"),'10:25 〔16天〕 first line');
  await evaluate("q('#view-agenda').click()");
  await until("q('#agenda .agenda-row .line-text')?.textContent==='开会'");
});

test('随手记快捷计划识别时间，不生成普通笔记，待保存时拦截关窗', {skip:!available,timeout:20000},async t=>{
  const {command,evaluate,until,url}=await browser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:agendaFixture});
  await command('Page.navigate',{url:url+'/jot.html#quick'});
  await until("window.q && q('#jot-tabs')?.hidden===false");
  await evaluate("q('#jot-plan').click();input('#jot-add input','明天下午三点半拿快递');window.closeJot()");
  await until("fixture.calls.some(c=>c.name==='book_close' && !c.data.saved)");
  assert.equal(await evaluate("q('#jot-add .start-time').value"),'15:30');
  await evaluate("input('#jot-add .start-time','16:00');q('#jot-add').requestSubmit()");
  await until("fixture.calls.some(c=>c.name==='book_close' && c.data.saved)");
  assert.equal(await evaluate("row('2026-08-17')"),'16:00 拿快递');
  assert.equal(await evaluate("fixture.calls.some(c=>c.name==='notebook_put')"),false);
});
