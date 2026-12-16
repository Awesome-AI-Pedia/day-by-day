import {BookStore,checkpoint,fresh,deserialize} from './book-store.mjs';
import {createBookEditor} from './book-editor.mjs';

const invoke = (name, args) => window.__TAURI__.core.invoke(name, args);
const title = document.querySelector('.bk-title');
const status = document.querySelector('[role=status]');
const id = location.hash.slice(1);
let closing = false;
const store = new BookStore(invoke, (state, error) => {
  if (state === 'dirty') status.textContent = '正在保存…';
  if (state === 'error') status.textContent = error;
  if (state === 'saved') {
    status.textContent = '已存本机';
    void invoke('book_changed');
  }
});
window.closeJot = async () => {
  if (closing) return;
  closing = true;
  document.activeElement?.blur();
  try {
    await store.flush();
    await invoke('book_close',{saved:true});
  } catch (error) {
    closing = false;
    status.textContent = String(error);
    await invoke('book_close',{saved:false});
  }
};
document.querySelector('button').onclick = window.closeJot;
window.addEventListener('keydown',e => {
  if (e.isComposing) return;
  if (e.key === 'Escape' || e.key === 'Enter' && e.metaKey) {
    e.preventDefault();
    void window.closeJot();
  }
});
async function init() {
  let note;
  if (id === 'quick') note = fresh();
  else {
    const row = await invoke('notebook_get',{id});
    if (!row || row.data.startsWith('rili:private:')) throw Error('请从记事本重新打开笔记');
    note = deserialize(id,row.data);
    store.revisions.set(id,row.rev);
    title.value = note.title;
    document.body.dataset.paper = note.paper;
  }
  function change(key,value) {
    if (note[key] === value) return;
    checkpoint(note);
    note[key] = value;
    store.edit(note);
  }
  const editor = createBookEditor(document.querySelector('#book-content'),{
    markdown:note.body, onChange:value => change('body',value)
  });
  title.oninput = () => change('title',title.value);
  title.onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing && !e.metaKey) editor.focus();
  };
  title.disabled = false;
  editor.focus();
}
title.disabled = true;
init().catch(error => { status.textContent = String(error); });
