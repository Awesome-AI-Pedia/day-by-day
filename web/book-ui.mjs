import {icon} from './book-icons.mjs';

export function el(tag, cls = '', text = '') {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}
export function action(name, label, run, show = false) {
  const button = el('button', 'bk-action');
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  if (name) button.append(icon(name));
  if (show) button.append(el('span','',label));
  button.onclick = run;
  return button;
}
export function field(label, type, value = '') {
  const node = el('input');
  node.type = type;
  node.setAttribute('aria-label', label);
  node.placeholder = label;
  node.autocomplete = 'off';
  node.value = value;
  return node;
}
function modal(title, cls) {
  const dialog = el('dialog','bk-dialog ' + cls);
  dialog.setAttribute('aria-label', title);
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove(), {once:true});
  return dialog;
}
export function ask(title, inputs = [], submit = '确定', detail = '', required = false) {
  const dialog = modal(title,'');
  const form = el('form','panel');
  dialog.append(form);
  form.append(el('h2','',title));
  if (detail) form.append(el('p','',detail));
  const fields = [];
  for (const [key,label,type,value,options] of inputs) {
    const wrap = el('label','',label);
    const input = type === 'select' ? el('select') : field(label,type,value);
    if (options) {
      for (const [id,name] of options) input.add(new Option(name,id));
      input.value = value;
    }
    if (type === 'password') input.required = true;
    if (type === 'date') { input.min = '0001-01-01'; input.max = '9999-12-31'; }
    input.name = key;
    fields.push(input);
    wrap.append(input);
    form.append(wrap);
  }
  const buttons = el('div','actions');
  if (!required) buttons.append(action(null,'取消',() => dialog.close(), true));
  const confirm = el('button','primary',submit);
  confirm.type = 'submit';
  buttons.append(confirm);
  form.append(buttons);
  if (required) dialog.oncancel = e => e.preventDefault();
  return new Promise(resolve => {
    form.onsubmit = e => {
      e.preventDefault();
      resolve(Object.fromEntries(new FormData(form)));
      dialog.close();
    };
    dialog.addEventListener('close', () => {
      for (const item of fields) item.value = '';
      resolve(null);
    });
    dialog.showModal();
    fields[0]?.focus();
  });
}

export function choose(title, entries, anchor) {
  const dialog = modal(title, 'bk-menu');
  if (!anchor) dialog.append(el('h3','',title));
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(null));
    dialog.onclick = e => {
      const r = dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
    };
    for (const [key,label,symbol] of entries) {
      dialog.append(action(symbol,label, () => { resolve(key); dialog.close(); }, true));
    }
    if (!entries.length) dialog.append(el('p','','暂无记录'));
    dialog.showModal();
    if (anchor) {
      const r = anchor.getBoundingClientRect();
      dialog.style.margin = '0';
      dialog.style.left = Math.max(8, Math.min(r.left, innerWidth - dialog.offsetWidth - 12)) + 'px';
      const below = r.bottom + 5;
      const above = r.top - dialog.offsetHeight - 5;
      const top = below + dialog.offsetHeight > innerHeight - 12 && above >= 8 ? above : below;
      dialog.style.top = Math.max(8, Math.min(top, innerHeight - dialog.offsetHeight - 12)) + 'px';
    }
  });
}

export function saveMarkdown(invoke, title, text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768) {
    binary += String.fromCharCode(...bytes.subarray(i,i+32768));
  }
  return invoke('book_download', {name:(title || '笔记').replace(/[/:]/g,'-') + '.md', base64:btoa(binary)});
}
