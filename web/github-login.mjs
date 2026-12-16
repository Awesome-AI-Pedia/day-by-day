const $ = id => document.getElementById('github-'+id);
const dialog = document.getElementById('connection');
const error = document.getElementById('connect-error');
const creatorKey = 'rili.github.creator';

export function githubLogin({invoke,connected,busy}) {
  let session, timer, configured, config = {}, bound, creating = false, preferred = '';
  const call = (action,fields = {},id = session) => invoke('github_account',{id,request:{action,...fields}});
  const current = id => dialog.open && session === id;
  function reset() {
    clearTimeout(timer);
    if (session) void call('cancel').catch(()=>{});
    session = crypto.randomUUID();
    $('code').textContent = '';
    $('repo').replaceChildren();
    $('client').value = '';
    $('slug').value = '';
    $('name').readOnly = false;
    document.getElementById('access-token').value = '';
  }
  function message(text = '') {
    $('status').textContent = text;
    $('status').hidden = !text;
  }
  function page(name) {
    const exiting = name === 'exit';
    document.getElementById('connect-title').textContent = exiting ? '退出 GitHub 登录？' : '同步设置';
    document.getElementById('account-summary').hidden = exiting;
    for (const step of ['home','setup','code-step','create','repos','exit']) $(step).hidden = step !== name;
    $('manual').hidden = name !== 'home';
    $('manual').open = false;
    $('back').hidden = name === 'home' || exiting;
    error.hidden = true;
    message();
    if (exiting) $('cancel-exit').focus();
  }
  function home() {
    reset();
    creating = false;
    page('home');
    $('signin').focus();
  }
  function task(fn,commit = false) {
    return async () => {
      const id = session;
      error.hidden = true;
      if (commit) busy(true);
      try { await fn(id); }
      catch (e) {
        if (!current(id)) return;
        message();
        if (!$('code-step').hidden) {
          $('code-step').hidden = true;
          $('code').textContent = '';
        }
        error.textContent = String(e).replace(/^AUTH_REQUIRED\s*/,'');
        error.hidden = false;
      } finally { if (commit) busy(false); }
    };
  }
  function appInfo(create) {
    if (!create) return config;
    return {
      client:localStorage.getItem(creatorKey) || config.creator || '',
      slug:localStorage.getItem(creatorKey+'.slug') || config.creatorSlug || ''
    };
  }
  function setup() {
    page('setup');
    const {client,slug} = appInfo(true);
    $('setup-info').textContent = '建库需要独立的 GitHub App，请启用 Device Flow 和 Administration 写权限。仅填写公开的 Client ID，请勿填写密钥或访问令牌。';
    $('client').value = client;
    $('slug').value = slug;
    $('client').focus();
  }
  $('save').onclick = task(() => {
    const client = $('client').value.trim(), slug = $('slug').value.trim();
    if (!/^[A-Za-z0-9_.-]{8,32}$/.test(client) || /^(gh[pousr]_|github_pat_)/i.test(client)) throw Error('请填写 GitHub App 的公开 Client ID');
    if (!/^[A-Za-z0-9-]{0,100}$/.test(slug)) throw Error('请填写 GitHub App 网址最后一段');
    if (client === config.client) throw Error('请为同步和建库使用不同的 GitHub App');
    localStorage.setItem(creatorKey,client);
    localStorage.setItem(creatorKey+'.slug',slug);
    newRepo();
    message('已保存 GitHub App 设置');
  });
  async function list(id) {
    page('repos');
    $('repo').replaceChildren();
    $('bind').disabled = $('refresh').disabled = true;
    message('正在获取可访问的私有仓库…');
    try {
      const {repos} = await call('list');
      if (!current(id)) return;
      const choices = repos.filter(name=>!bound || name.toLowerCase() === bound.toLowerCase());
      for (const name of choices) $('repo').add(new Option(name,name));
      const selected = choices.find(n=>n.toLowerCase() === preferred.toLowerCase());
      if (selected) $('repo').value = selected;
      else if (!bound) {
        $('repo').prepend(new Option('请选择私有仓库',''));
        $('repo').value = '';
      }
      $('bind').disabled = !$('repo').value;
      message(choices.length ? '' : '未找到可连接的仓库。请先将同步应用安装到目标私有仓库，授予 Contents 读写权限后刷新列表。');
    } finally { if (current(id)) $('refresh').disabled = false; }
  }
  $('repo').onchange = () => { $('bind').disabled = !$('repo').value; };
  function poll(wait,id) {
    timer = setTimeout(task(async () => {
      if (!current(id)) return;
      const result = await call('poll');
      if (!current(id)) return;
      if (!result.ready) return poll(result.wait,id);
      $('code').textContent = '';
      if (!creating) return list(id);
      const {owner} = await call('owner');
      if (!current(id)) return;
      page('create');
      message('将创建私有仓库 '+owner+'/'+$('name').value.trim());
      $('name').readOnly = true;
      $('authorize-create').hidden = true;
      $('confirm-create').hidden = false;
      $('creator-config').hidden = true;
    }),wait*1000);
  }
  async function begin(create) {
    if (create && !/^(?!\.{1,2}$)[\w.-]{1,100}$/.test($('name').value.trim())) throw Error('请填写有效仓库名');
    const starting = session;
    await configured;
    if (!current(starting)) return;
    const {client} = appInfo(create);
    if (!client && create) return setup();
    if (!client) throw Error('无法读取 GitHub 登录配置，请重新打开同步设置');
    if (create && client === config.client) throw Error('同步和建库需使用不同的 GitHub App');
    reset();
    creating = create;
    const id = session;
    page('code-step');
    $('open').disabled = true;
    message('正在申请一次性设备码…');
    try {
      const response = await call('start',{client,create});
      if (!current(id)) { void call('cancel',{},id).catch(()=>{}); return; }
      $('code').textContent = response.code;
      $('open').disabled = false;
      message(create ? '请核对建库应用的名称和管理权限。' : '请确认授权给 Day-by-Day for Mac。');
      poll(response.wait,id);
      await call('open_device');
    } catch (e) {
      if (current(id)) {
        message();
        if (!$('code').textContent) $('code-step').hidden = true;
        error.textContent = String(e);
        error.hidden = false;
      }
    }
  }
  function newRepo() {
    creating = true;
    page('create');
    $('authorize-create').hidden = $('creator-config').hidden = false;
    $('confirm-create').hidden = true;
    $('name').readOnly = false;
  }
  $('register').onclick = task(()=>call('register'));
  $('signin').onclick = task(()=>begin(false));
  $('back').onclick = home;
  $('open').onclick = task(()=>call('open_device'));
  $('new').onclick = newRepo;
  $('install-home').onclick = task(async()=>{ await configured; await call('install',{slug:config.slug}); });
  $('creator-config').onclick = setup;
  $('install').onclick = task(()=>call('install',{slug:appInfo(false).slug}));
  $('creator-install').onclick = task(()=>call('install',{slug:appInfo(true).slug}));
  $('refresh').onclick = task(list);
  $('authorize-create').onclick = task(()=>begin(true));
  $('logout').onclick = ()=>page('exit');
  function confirm(button,action,fields,done) {
    $(button).onclick = task(async id=>{
      $(button).disabled = $('back').disabled = $('cancel-exit').disabled = true;
      message('正在处理…');
      try {
        const result = await call(action,fields());
        if (current(id)) await done(result);
      } finally { $(button).disabled = $('back').disabled = $('cancel-exit').disabled = false; }
    },true);
  }
  confirm('bind','bind',()=>({repo:$('repo').value}),()=>connected());
  confirm('confirm-exit','logout',()=>({}),()=>connected(true));
  confirm('confirm-create','create',()=>({name:$('name').value.trim()}),result=>{
    preferred = result.repo;
    home();
    message('已创建 '+preferred+'。请用同步应用登录，并为新仓库授予 Contents 读写权限。');
  });
  dialog.addEventListener('close',()=>{ if (!dialog.open) reset(); });
  return {open(snapshot, exit = false) {
    bound = snapshot.repo;
    preferred = bound || '';
    document.getElementById('account-summary').textContent = bound
      ? (snapshot.signedOut ? '已退出登录，保留仓库 ' : '当前仓库 ')+bound+'。重新连接仅限此仓库。'
      : '首次使用，请先将 Day-by-Day for Mac 安装到专用私有仓库，再登录 GitHub。';
    $('new').hidden = !!bound;
    $('logout').hidden = !bound || !!snapshot.signedOut;
    if (exit && !$('logout').hidden) {
      reset();
      page('exit');
      return;
    }
    home();
    const id = session;
    configured = call('config').then(c=>{if(current(id)) config = c || {};}).catch(()=>{});
  }};
}
