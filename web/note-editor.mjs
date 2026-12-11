import {tones, editorContents, encodeContents, nextTask} from './note-format.mjs';

import {celebrateCompletion} from './ambience.mjs';
import {parseLine} from './calendar.mjs';

const Quill = window.Quill;
const {Attributor, Scope} = Quill.import('parchment');
const Delta = Quill.import('delta');
Quill.register(new Attributor('task', 'data-task', {
  scope:Scope.BLOCK, whitelist:['- [ ] ', '- [x] ', '- [X] ', '- [ ]', '- [x]', '- [X]'],
}), true);
for (const format of ['color', 'background']) {
  const attributor = Quill.import('attributors/class/' + format);
  attributor.whitelist = Object.keys(tones);
  Quill.register('formats/' + format, attributor, true);
}

function makeToolbar() {
  const bar = document.createElement('div');
  bar.className = 'note-tools';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', '选中文字的格式');
  bar.hidden = true;
  function button(row, format, value, label, caption) {
    const el = document.createElement('button');
    el.type = 'button';
    el.dataset.format = format;
    if (value) el.dataset.value = value;
    el.setAttribute('aria-label', label);
    el.title = label;
    el.textContent = caption;
    row.append(el);
  }
  const actions = document.createElement('div');
  actions.className = 'note-actions';
  button(actions, 'bold', '', '加粗', 'B');
  button(actions, 'strike', '', '删除线', 'S');
  button(actions, 'list', 'ordered', '有序列表', '有序列表');
  button(actions, 'list', 'bullet', '无序列表', '无序列表');
  bar.append(actions);
  for (const [format, label] of [['color','字色'], ['background','背景']]) {
    const row = document.createElement('div');
    row.className = 'note-palette';
    const caption = document.createElement('span');
    caption.textContent = label;
    row.append(caption);
    for (const [value, name] of Object.entries(tones)) button(row, format, value, name + label, '');
    bar.append(row);
  }
  return bar;
}

function attachTaskButton(quill, host, events) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'check editor-check';
  button.setAttribute('role', 'checkbox');
  button.hidden = true;
  host.append(button);
  let target = null;
  function update(line) {
    target = line;
    if (!line?.isConnected || !quill.root.contains(line) || !line.textContent.trim() || quill.composition.isComposing) {
      button.hidden = true;
      return;
    }
    const rect = line.getBoundingClientRect(), bounds = host.getBoundingClientRect();
    if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) { button.hidden = true; return; }
    const task = line.dataset.task || '';
    const checked = task ? task[3] !== ' ' : !!parseLine(line.textContent).checked;
    button.hidden = false;
    button.style.top = Math.max(0, Math.min(bounds.height - 19, rect.top - bounds.top + 1)) + 'px';
    button.setAttribute('aria-checked', String(checked));
    button.setAttribute('aria-label', checked ? '标为未完成' : '标为完成');
    button.title = button.getAttribute('aria-label');
  }
  host.addEventListener('pointermove', event => {
    if (event.target !== button) update(event.target.closest('p, li'));
  }, events);
  host.addEventListener('pointerleave', () => update(null), events);
  quill.root.addEventListener('scroll', () => update(null), events);
  quill.root.addEventListener('compositionstart', () => update(null), events);
  button.addEventListener('mousedown', event => event.preventDefault());
  button.addEventListener('click', () => {
    if (!target?.isConnected || quill.composition.isComposing) return;
    quill.update();
    const line = Quill.find(target);
    if (!line) return;
    const start = quill.getIndex(line);
    const text = quill.getText(start, line.length() - 1);
    const prefix = target.dataset.task ? '' : text.slice(0, parseLine(text).start);
    const task = nextTask(target.dataset.task || prefix);
    const delta = new Delta().retain(start).delete(prefix.length)
      .retain(text.length - prefix.length).retain(1, {task});
    quill.history.cutoff();
    quill.updateContents(delta, 'user');
    quill.history.cutoff();
    if (task[3] !== ' ') celebrateCompletion(button);
    update(quill.getLine(start)[0].domNode);
  });
}

export function mountNoteEditor(host, body, label, onChange) {
  const quill = new Quill(host, {
    formats:['bold', 'strike', 'color', 'background', 'list', 'task'],
    modules:{
      toolbar:false, history:{userOnly:true},
      // A literal "- " must stay available for the calendar's "- [ ] " tasks.
      keyboard:{bindings:{'list autofill':false}},
    },
  });
  const field = quill.root;
  field.spellcheck = false;
  field.setAttribute('role', 'textbox');
  field.setAttribute('aria-multiline', 'true');
  field.setAttribute('aria-label', label);
  const newline = body.includes('\r\n') && !/(^|[^\r])\n/.test(body) ? '\r\n' : '\n';
  quill.setContents(editorContents(body), 'silent');
  quill.history.clear();

  const bar = makeToolbar();
  (host.closest('dialog') || document.body).append(bar);
  const controller = new AbortController();
  const events = {signal:controller.signal};
  attachTaskButton(quill, host, events);
  let selected = null;
  function showTools() {
    if (bar.contains(document.activeElement)) return;
    const range = quill.getSelection();
    selected = range?.length && !quill.composition.isComposing ? range : null;
    bar.hidden = !selected;
    if (!selected) return;
    const format = quill.getFormat(selected);
    for (const button of bar.querySelectorAll('button')) {
      const {format:key, value} = button.dataset;
      button.setAttribute('aria-pressed', String(format[key] === (value || true)));
    }
    const anchor = getSelection().getRangeAt(0).getBoundingClientRect();
    const bounds = field.getBoundingClientRect();
    const top = Math.max(anchor.top, bounds.top), bottom = Math.min(anchor.bottom, bounds.bottom);
    const left = (Math.max(bounds.left, anchor.left) + Math.min(bounds.right, anchor.right) - bar.offsetWidth) / 2;
    bar.style.left = Math.max(6, Math.min(innerWidth - bar.offsetWidth - 6, left)) + 'px';
    bar.style.top = (top > bar.offsetHeight + 12 ? top - bar.offsetHeight - 6
      : Math.max(6, Math.min(innerHeight - bar.offsetHeight - 6, bottom + 6))) + 'px';
  }
  bar.addEventListener('mousedown', event => event.preventDefault());
  bar.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || !selected) return;
    const range = selected, {format, value} = button.dataset;
    const next = button.getAttribute('aria-pressed') === 'true' ? false : (value || true);
    quill.setSelection(range, 'silent');
    quill.history.cutoff();
    if (format === 'list') quill.formatLine(range.index, range.length, format, next, 'user');
    else quill.formatText(range.index, range.length, format, next, 'user');
    quill.history.cutoff();
    quill.setSelection(range, 'silent');
    showTools();
  });
  field.addEventListener('keydown', event => {
    if (!bar.hidden && event.altKey && event.key === 'F10') {
      event.preventDefault();
      bar.querySelector('button').focus();
    }
  }, events);
  bar.addEventListener('keydown', event => {
    if (event.key === 'Escape' && selected) {
      event.preventDefault();
      quill.setSelection(selected, 'silent');
    }
  });
  quill.on('selection-change', showTools);
  quill.on('text-change', onChange);
  window.addEventListener('resize', showTools, events);
  field.addEventListener('scroll', showTools, events);
  field.addEventListener('compositionstart', () => { bar.hidden = true; selected = null; }, events);
  return {
    field, bar,
    value:() => encodeContents(quill.getContents().ops, newline),
    flush:() => quill.update(),
    selection() {
      const range = quill.getSelection() || selected;
      return range && [range.index, range.index + range.length];
    },
    select(range) {
      const end = quill.getLength() - 1;
      const [from, to] = range || [end, end];
      quill.setSelection(Math.min(from, end), Math.max(0, Math.min(to, end) - from), 'silent');
      showTools();
    },
    destroy() {
      quill.off('text-change', onChange);
      quill.off('selection-change', showTools);
      controller.abort();
      bar.remove();
      host.remove();
    },
  };
}
