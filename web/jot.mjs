import {BookStore,checkpoint,fresh,deserialize} from './book-store.mjs';
import {createBookEditor} from './book-editor.mjs';
import {quickPlan} from './quick-plan.mjs';

const invoke = (name, args) => window.__TAURI__.core.invoke(name, args);
const title = document.querySelector('.bk-title');
const status = document.querySelector('.bk-bottom [role=status]');
const planForm=document.getElementById('jot-add');
let quick;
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
  if (quick?.busy() || quick?.dirty()) {
    document.getElementById('jot-plan').click();
    planForm.querySelector('.quick-preview').textContent='计划尚未保存，请先添加或取消';
    await invoke('book_close',{saved:false});
    return;
  }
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
document.getElementById('jot-done').onclick = window.closeJot;
window.addEventListener('keydown',e => {
  if (e.isComposing || e.keyCode===229 || e.defaultPrevented) return;
  if (quick && e.metaKey && e.code==='KeyP') {
    e.preventDefault();
    document.getElementById(planForm.hidden?'jot-plan':'jot-note').click();
    return;
  }
  if (!planForm.hidden) {
    if (e.key==='Escape') document.getElementById('jot-cancel').click();
    return;
  }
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
  if (id==='quick') {
    const noteButton=document.getElementById('jot-note'),planButton=document.getElementById('jot-plan');
    document.getElementById('jot-tabs').hidden=false;
    quick=quickPlan(planForm,{invoke,prepare:async()=>{await store.flush();return true;},added:window.closeJot});
    function switchMode(plan) {
      if (quick.busy() || closing) return;
      noteButton.setAttribute('aria-pressed',String(!plan));
      planButton.setAttribute('aria-pressed',String(plan));
      planForm.hidden=document.getElementById('jot-plan-foot').hidden=!plan;
      title.hidden=document.getElementById('book-content').hidden=status.parentElement.hidden=plan;
      if (plan) quick.focus();
      else editor.focus();
    }
    noteButton.onclick=()=>switchMode(false);
    planButton.onclick=()=>switchMode(true);
    document.getElementById('jot-cancel').onclick=()=>{
      if (quick.busy()) return;
      quick.reset();
      void window.closeJot();
    };
  }
  editor.focus();
}
title.disabled = true;
init().catch(error => { status.textContent = String(error); });
