import {deserialize,fresh,metadata} from './book-store.mjs';
import {ask} from './book-ui.mjs';

const privateMark = 'rili:private:1\n';

export async function recover({invoke,store,keys,schedulePlan,goToDate,openNote}) {
  const choice = await ask('从本机备份恢复',[
    ['key','备份日期','select',keys[0],keys.map(k => [k,k.replace('-manual',' · 手动')])]
  ],'选择内容','日历计划会追加到原日期，笔记会恢复为副本。原有内容会保留。');
  if (!choice) return;
  const key = choice.key;
  const items = await invoke('backup_index',{key});
  const options = [];
  const session = store.session;
  const secret = item => item.private || store.encrypted.has(item.id) || store.notes.get(item.id)?.private;
  const read = id => invoke('backup_record',{key,id});
  async function decode(item) {
    const data = await read(item.id);
    if (secret(item) && (!store.unlocked || session !== store.session)) throw Error('请先解锁私密空间');
    const plain = data.startsWith(privateMark) ? await store.open(data.slice(privateMark.length)) : data;
    if (session !== store.session || (secret(item) && !store.unlocked)) throw Error('私密空间状态已改变，请重新选择');
    return deserialize(item.id,plain,!!secret(item));
  }
  let hidden = 0;
  for (const item of items) {
    if (item.id.length === 10) {
      options.push([item.id,'计划 · '+item.id]);
      continue;
    }
    if (secret(item) && !store.unlocked) { hidden++; continue; }
    let note;
    try {
      note = secret(item) ? await decode(item) : metadata(item.header || '');
    } catch { hidden++; continue; }
    if (note?.kind) continue;
    options.push([item.id,(secret(item) ? '私密' : '笔记')+' · '+(note?.title || '无标题 '+item.id.slice(0,6))]);
  }
  if (session !== store.session) return;
  const info = hidden ? '部分笔记不可用。恢复私密笔记前请先解锁对应的私密空间。' : '恢复后按正常同步规则保存到已连接的私有仓库。';
  if (!options.length) throw Error('没有可恢复的记录。'+info);
  const selected = await ask('选择要恢复的记录',[
    ['item','计划或笔记','select',options[0][0],options]
  ],'恢复副本',info);
  if (!selected || session !== store.session) return;
  const item = items.find(entry => entry.id === selected.item);
  if (item.id.length === 10) {
    await schedulePlan(item.id,await read(item.id));
    document.getElementById('preferences').close();
    goToDate(item.id);
  } else {
    const original = await decode(item);
    const note = fresh({...original,id:crypto.randomUUID(),title:(original.title || '无标题')+'（恢复副本）',
      folder:'',deleted:false,reminder:'',created:Date.now()});
    store.edit(note);
    await store.flush();
    document.getElementById('preferences').close();
    openNote(note.id);
  }
}
