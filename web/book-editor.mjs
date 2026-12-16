import {
  Editor, Extension, Mark, Node, getSchema, Plugin, Decoration, DecorationSet, StarterKit,
  TaskList, TaskItem, Highlight, TableKit, MarkdownManager, Marked, CodeBlockLowlight, lowlight,
} from './book-vendor.mjs';

const limit = 4 * 1024 * 1024;
const imageType = /^image\/(png|jpe?g|gif|webp|avif|bmp)$/i;
const marker = '\n<!--rili:book-v1:';
const palette = {red:'朱红', gold:'琥珀', green:'松绿', blue:'靛蓝', purple:'紫藤'};

function safeURL(url) {
  try { return typeof url === 'string' && /^https?:\/\//i.test(url) && !/[\s<>"]/.test(url) && !!new URL(url).hostname; }
  catch { return false; }
}

function fileAttrs(name, data, width = 75) {
  if (typeof data !== 'string' || data.length > Math.ceil(limit / 3) * 4 + 80) return null;
  const comma = data.indexOf(',');
  const mime = data.slice(5, comma - 7);
  if (!data.startsWith('data:') || !data.slice(0, comma).endsWith(';base64') ||
    (!imageType.test(mime) && mime !== 'application/octet-stream')) return null;
  const payload = data.slice(comma + 1);
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  if (payload.length % 4 || /[^a-zA-Z0-9+/]/.test(payload.slice(0,payload.length - padding)) ||
      payload.length * .75 - padding > limit) return null;
  return {name:String(name || '附件').replace(/[\r\n/\\]/g,'_').slice(0,255),
    data, width:Math.max(15, Math.min(100, Number(width) || 75))};
}

const Media = Node.create({
  name:'image', group:'block', atom:true, draggable:false,
  addAttributes:() => ({name:{}, data:{}, width:{default:75}}),
  renderHTML({node}) {
    const {name, data, width} = node.attrs;
    if (data.startsWith('data:image/')) {
      return ['figure', {class:'be-photo', style:'width:' + width + '%'},
        ['img', {src:data, alt:name, draggable:'false', title:'双击放大'}],
        ['span', {class:'be-grip', title:'拖动调整宽度'}]];
    }
    return ['div', {class:'be-file', title:'下载附件'}, ['span', {}, name], ['span', {}, '↓ 下载']];
  },
  renderText:({node}) => node.attrs.name,
  renderMarkdown:({attrs}) => (attrs.data.startsWith('data:image/') ? '!' : '') +
    '[' + attrs.name.replace(/[\[\]<>]/g, '_') + '](' + attrs.data + ')',
  parseMarkdown(token) {
    const attrs = fileAttrs(token.text, token.href);
    return attrs ? {type:'image', attrs} :
      {type:'paragraph', content:[{type:'text', text:token.raw || '图片'}]};
  },
});

const Ink = Mark.create({
  name:'ink',
  addAttributes:() => ({tone:{}}),
  renderHTML:({mark}) => ['span', {'data-ink':mark.attrs.tone}, 0],
  renderMarkdown: (node, helpers) => helpers.renderChildren(node),
});

const Hint = Node.create({
  name:'hint', group:'block', content:'block+', defining:true,
  renderHTML:() => ['aside', {class:'be-hint'}, 0],
  renderMarkdown: (node, helpers) => '> [!NOTE]\n> ' + helpers.renderChildren(node, '\n\n').replaceAll('\n','\n> '),
});

// Decorate ordinary text instead of converting references to opaque tokens.
// A partially typed reference remains editable, including after a title changes.
const references = Extension.create({
  name:'references',
  addProseMirrorPlugins() {
    function decorate(doc) {
      const links = [];
      doc.descendants((node, pos) => {
        if (!node.isTextblock) return;
        if (node.type.spec.code) return false;
        const text = node.textBetween(0, node.content.size, '', '\n');
        for (const match of text.matchAll(/\[\[([^\[\]\n]+)\]\]/g)) {
          const start = pos + 1 + match.index;
          links.push(Decoration.inline(start, start + match[0].length,
            {class:'be-wiki', 'data-title':match[1], title:'打开笔记 · ' + match[1]}));
        }
        return false;
      });
      return DecorationSet.create(doc, links);
    }
    return [new Plugin({
      state:{init:(_, state) => decorate(state.doc), apply:(tr, old) => tr.docChanged ? decorate(tr.doc) : old},
      props:{decorations(state) { return this.getState(state); }},
    })];
  },
});

const extensions = [
  StarterKit.configure({codeBlock:false, link:{openOnClick:false, defaultProtocol:'https',
    isAllowedUri:safeURL, markdownLinks:true}}),
  TaskList, TaskItem.configure({nested:true, a11y:{checkboxLabel:() => '切换待办状态'}}),
  TableKit.configure({table:{renderWrapper:true}}), Highlight, Ink, Media, Hint, references,
  CodeBlockLowlight.configure({lowlight, enableTabIndentation:true, tabSize:2}),
];
// No HTML parser runs over imported or pasted text. Only the editor schema can
// produce elements. In particular a Markdown URL can never become a remote img.
const markdown = new MarkdownManager({
  marked:new Marked({tokenizer:{html(){}, tag(){}}}), extensions,
});
const schema = getSchema(extensions);

function cleanContent(node) {
  const {type, attrs = {}, content, marks, text} = node;
  const clean = {type};
  if (type === 'text') clean.text = String(text);
  if (type === 'image') {
    clean.attrs = fileAttrs(attrs.name, attrs.data, attrs.width);
    if (!clean.attrs) throw Error('附件数据无效');
  }
  if (type === 'heading') clean.attrs = {level:[1,2,3,4,5,6].includes(attrs.level) ? attrs.level : 2};
  if (type === 'codeBlock' && /^[\w+#.-]{1,40}$/.test(attrs.language || '')) clean.attrs = {language:String(attrs.language)};
  if (type === 'orderedList') clean.attrs = {start:parseInt(attrs.start,10) || 1};
  if (type === 'taskItem') clean.attrs = {checked:!!attrs.checked};
  if (content) clean.content = content.map(cleanContent);
  if (type === 'blockquote' && !content?.length) clean.content = [{type:'paragraph'}];
  if (marks) {
    clean.marks = marks.flatMap(mark => {
      if (mark.type === 'link') {
        const href = mark.attrs.href;
        return safeURL(href) ? [{type:'link', attrs:{href}}] : [];
      }
      if (mark.type === 'ink') {
        const tone = mark.attrs.tone;
        return typeof tone === 'string' && Object.hasOwn(palette, tone) ? [{type:'ink',attrs:{tone}}] : [];
      }
      return [{type:mark.type}];
    });
  }
  return clean;
}

function validated(content) {
  const doc = schema.nodeFromJSON(cleanContent(content));
  if (doc.type !== schema.topNodeType) throw Error('文档格式错误');
  doc.check();
  return doc.toJSON();
}

function plainMarkdown(doc) {
  return markdown.serialize(doc).replaceAll('\\[\\[','[[').replaceAll('\\]\\]',']]');
}

// The visible Markdown is authoritative. Store a lossless editing snapshot
// for styles and nested blocks, but keep each binary payload only in the body.
// An external edit invalidates the snapshot, in which case we parse the body.
export function writeBookMarkdown(doc) {
  const body = plainMarkdown(doc);
  if (!body && doc.content?.length === 1 && doc.content[0].type === 'paragraph') return '';
  let count = 0;
  const json = JSON.stringify(doc, (key, value) => key === 'data' ? count++ : value);
  const bytes = new TextEncoder().encode(json);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i,i+8192));
  return body + marker + btoa(binary) + '-->';
}

export function readBookMarkdown(value) {
  const trimmed = value.trimEnd();
  const end = trimmed.endsWith('-->') ? trimmed.lastIndexOf(marker) : -1;
  const body = end < 0 ? value : value.slice(0, end);
  if (end >= 0) {
    try {
      const files = [...body.matchAll(/\]\((data:[^)]+)\)/g)];
      const binary = atob(trimmed.slice(end + marker.length,-3));
      const json = new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
      const doc = validated(JSON.parse(json, (key, val) => key === 'data' ? files[val]?.[1] : val));
      if (plainMarkdown(doc) === body) return doc;
    } catch { /* A damaged snapshot must never hide the readable body. */ }
  }
  if (body) {
    try {
      const input = body.replace(/^(\[[^\]\n]*\]\(data:application\/octet-stream;base64,)/gm,'!$1');
      const doc = markdown.parse(input);
      doc.content = doc.content.map(block => {
        if (block.type === 'paragraph' && block.content?.length === 1 && block.content[0].text === '- ') {
          return {type:'bulletList',content:[{type:'listItem',content:[{type:'paragraph'}]}]};
        }
        return block;
      });
      return validated(doc);
    } catch { /* Keep even unsupported Markdown fully editable as text. */ }
  }
  return {type:'doc', content:body.split('\n').map(line =>
    line ? {type:'paragraph', content:[{type:'text', text:line}]} : {type:'paragraph'})};
}

function element(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text != null) el.textContent = text;
  return el;
}
function button(label, title, action) {
  const b = element('button','be-action',label);
  b.type = 'button';
  b.title = title;
  b.setAttribute('aria-label', title);
  b.onmousedown = e => e.preventDefault();
  b.onclick = action;
  return b;
}

export function createBookEditor(host, {
  markdown:source = '', onChange = () => {}, onLink = () => {}, getTitles = () => [], onSchedule,
} = {}) {
  const controller = new AbortController();
  const events = {signal:controller.signal};
  const scroll = element('div','be-scroll');
  const popup = element('div','be-popup');
  const status = element('div','be-status');
  status.setAttribute('role','status');
  const outline = button('☷ 目录','文章目录',showOutline);
  outline.classList.add('be-outline');
  const add = button('+','插入内容  /',() => commands('',null));
  add.classList.add('be-add');
  const picker = element('input','');
  picker.type = 'file';
  picker.multiple = true;
  picker.onchange = () => { insertFiles([...picker.files]); picker.value = ''; };
  host.classList.add('be-host');
  host.replaceChildren(scroll,popup,status,outline,add,picker);
  popup.hidden = status.hidden = outline.hidden = add.hidden = picker.hidden = true;

  let current = source, menu = '', timer, active = 0, choices = [], composing = false;
  // Provide the trailing writing space before mounting. Otherwise the first
  // focus adds an empty paragraph and changes the note's revision.
  const content = readBookMarkdown(source);
  if (content.content.at(-1)?.type !== 'paragraph') content.content.push({type:'paragraph'});
  const editor = new Editor({
    element:scroll, extensions, injectCSS:false,
    content,
    editorProps:{
      attributes:{class:'be-body', role:'textbox', 'aria-label':'笔记正文', 'aria-multiline':'true', spellcheck:'false'},
      handleKeyDown(view, e) {
        if (e.isComposing || composing) return false;
        // "- " is already a bullet by the time "[ ] " arrives. Lift just
        // this list item so surrounding bullets keep their original type.
        if (e.key === ' ' && view.state.selection.empty && editor.isActive('listItem')) {
          const {$from, to} = view.state.selection;
          const match = /^\[([ xX]?)\]$/.exec($from.parent.textBetween(0,$from.parentOffset));
          if (match) {
            editor.chain().deleteRange({from:$from.start(),to}).liftListItem('listItem')
              .toggleTaskList().updateAttributes('taskItem',{checked:match[1].toLowerCase() === 'x'}).run();
            return true;
          }
        }
        if (e.key === 'Escape' && menu) { dismiss(); e.stopPropagation(); return true; }
        if (menu === 'choose') {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            choose(active + (e.key === 'ArrowDown' ? 1 : -1));
            return true;
          }
          if (e.key === 'Enter' || e.key === 'Tab') { choices[active].click(); return true; }
        }
        if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'k') { linkBox(); return true; }
        return false;
      },
      handleDOMEvents:{
        compositionstart() { composing = true; dismiss(); },
        compositionend() {
          composing = false;
          requestAnimationFrame(() => { if (!editor.isDestroyed) refresh(); });
        },
        paste(_view,e) {
          e.preventDefault();
          const data = e.clipboardData;
          if (data.files.length) insertFiles([...data.files]);
          else paste(data.getData('text/plain'));
          return true;
        },
        dragover(_view,e) { e.preventDefault(); return true; },
        drop(view,e) {
          e.preventDefault();
          const target = view.posAtCoords({left:e.clientX, top:e.clientY});
          if (target) editor.commands.setTextSelection(target.pos);
          const data = e.dataTransfer;
          if (data.files.length) insertFiles([...data.files]);
          else paste(data.getData('text/plain'));
          return true;
        },
        click(_view,e) {
          const wiki = e.target.closest('.be-wiki');
          if (wiki) { e.preventDefault(); dismiss(); onLink(wiki.dataset.title); return true; }
          const a = e.target.closest('a');
          if (a) {
            e.preventDefault();
            const url = a.getAttribute('href');
            if (safeURL(url)) {
              if (window.__TAURI__) window.__TAURI__.core.invoke('book_browse',{url}).catch(notify);
              else window.open(url,'_blank','noopener,noreferrer');
            }
            return true;
          }
          return false;
        },
      },
      handleClickOn(_view,_pos,node,nodePos,e,direct) {
        if (!direct || node.type.name !== 'image') return false;
        editor.commands.setNodeSelection(nodePos);
        if (e.target.closest('.be-file')) download(node.attrs);
        return true;
      },
    },
    onUpdate({editor}) {
      current = writeBookMarkdown(editor.getJSON());
      updateOutline();
      onChange(current);
    },
    onTransaction({transaction}) {
      if (transaction.docChanged || transaction.selectionSet) refresh();
    },
    onFocus:refresh,
    onBlur({event}) {
      if (!host.contains(event.relatedTarget)) { dismiss(); add.hidden = true; }
    },
  });
  const field = editor.view.dom;
  updateOutline();
  function notify(message) {
    clearTimeout(timer);
    status.hidden = false;
    status.textContent = String(message);
    timer = setTimeout(() => { status.hidden = true; },3200);
  }
  function paste(text) {
    if (!text) return;
    if (editor.isActive('codeBlock')) { insertText(text); return; }
    if (!editor.state.selection.empty && safeURL(text)) {
      editor.commands.setLink({href:text});
      return;
    }
    if (/[\n*_~`#>\[<]|^https?:/.test(text)) {
      const parsed = readBookMarkdown(text);
      const [first] = parsed.content;
      const content = parsed.content.length === 1 && first.type === 'paragraph' ? first.content : parsed.content;
      if (content?.length) { editor.commands.insertContent(content); return; }
    }
    insertText(text);
  }
  function insertText(text) {
    const {state, view} = editor;
    view.focus();
    view.dispatch(state.tr.insertText(String(text)).scrollIntoView());
  }
  async function insertFiles(files) {
    for (const file of files) {
      if (editor.isDestroyed) return;
      await insertFile(file);
    }
  }
  async function insertFile(file) {
    if (!file || editor.isDestroyed) return false;
    if (file.size > limit) { notify('单个文件不能超过 4 MB'); return false; }
    try {
      const data = await new Promise((resolve,reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file.slice(0,file.size,imageType.test(file.type) ? file.type : 'application/octet-stream'));
      });
      if (editor.isDestroyed) return false;
      const attrs = fileAttrs(file.name,data);
      if (!attrs || !editor.chain().focus().insertContent({type:'image',attrs}).run()) throw Error();
      return true;
    } catch {
      notify('无法插入文件，请在正文中重试');
      return false;
    }
  }
  function download({name,data}) {
    if (window.__TAURI__) {
      window.__TAURI__.core.invoke('book_download',{name,base64:data.split(',')[1]}).catch(notify);
    } else {
      const a = element('a','');
      a.download = name;
      a.href = data;
      a.click();
    }
  }
  function zoom({name,data}) {
    dismiss();
    const dialog = element('dialog','be-preview');
    const photo = element('img','');
    photo.src = data;
    photo.alt = name;
    dialog.append(photo, button('↓ 下载','下载图片',() => download({name,data})), button('×','关闭',() => dialog.close()));
    dialog.onclick = e => { if (!e.target.closest('button')) dialog.close(); };
    dialog.onclose = () => dialog.remove();
    host.append(dialog);
    dialog.showModal();
  }
  field.addEventListener('dblclick', e => {
    const photo = e.target.closest('.be-photo');
    if (photo) zoom(editor.state.doc.nodeAt(editor.view.posAtDOM(photo,0)).attrs);
  }, events);
  field.addEventListener('pointerdown', e => {
    if (!e.target.closest('.be-grip')) return;
    e.preventDefault();
    const grip = e.target;
    const photo = grip.closest('.be-photo');
    const pos = editor.view.posAtDOM(photo,0);
    const origin = photo.getBoundingClientRect().left;
    const full = photo.parentElement.clientWidth;
    let width = editor.state.doc.nodeAt(pos).attrs.width;
    grip.setPointerCapture(e.pointerId);
    grip.onpointermove = e => {
      width = Math.min(100,Math.max(15,Math.round((e.clientX - origin) / full * 100)));
      photo.style.width = width + '%';
    };
    grip.onlostpointercapture = () => {
      grip.onpointermove = null;
      if (!editor.isDestroyed && photo.isConnected) editor.chain().setNodeSelection(pos).updateAttributes('image',{width}).run();
    };
  }, events);

  function dismiss() {
    popup.hidden = true;
    menu = '';
    choices = [];
  }
  function open(kind, ...contents) {
    menu = kind;
    popup.className = 'be-popup be-' + kind;
    popup.replaceChildren(...contents);
    popup.hidden = false;
    position();
  }
  function position() {
    if (!menu || !host.clientHeight) return;
    const {from,to} = editor.state.selection;
    const box = host.getBoundingClientRect();
    const rect = editor.view.coordsAtPos(from);
    const end = editor.view.coordsAtPos(to);
    const w = popup.offsetWidth, h = popup.offsetHeight;
    let x = rect.left - box.left, y = rect.top - box.top - h - 8;
    if (menu === 'outline-menu') { x = box.width - w; y = 36; }
    else {
      if (rect.top > box.bottom || end.bottom < box.top) { dismiss(); return; }
      if (menu === 'choose' && end.bottom + h + 8 < box.bottom || y < 0) y = end.bottom - box.top + 8;
      if (menu !== 'choose') x += (end.left - rect.left - w) / 2;
    }
    popup.style.left = Math.max(0,Math.min(x,box.width - w)) + 'px';
    popup.style.top = Math.max(0,Math.min(y,box.height - h)) + 'px';
  }
  function updateOutline() {
    outline.hidden = !field.querySelector('h1,h2,h3,h4,h5,h6');
    field.classList.toggle('be-empty',editor.isEmpty);
  }
  function showOutline() {
    if (menu === 'outline-menu') { dismiss(); return; }
    const items = [];
    editor.state.doc.descendants((node,pos) => {
      if (node.type.name !== 'heading') return;
      const text = node.textContent || '未命名标题';
      const item = button(text,text,() => {
        dismiss();
        editor.commands.setTextSelection(pos + 1);
        editor.view.nodeDOM(pos).scrollIntoView({block:'center',behavior:'smooth'});
        editor.view.focus();
      });
      item.style.paddingLeft = 10 + (node.attrs.level - 1) * 12 + 'px';
      items.push(item);
    });
    open('outline-menu', ...items);
  }
  function linkBox() {
    const href = editor.getAttributes('link').href || '';
    const input = element('input','be-url');
    input.placeholder = 'https://';
    input.value = href;
    input.setAttribute('aria-label','网页地址');
    const apply = () => {
      const url = input.value.trim();
      if (url && !safeURL(url)) { notify('请输入 http 或 https 开头的网址'); return; }
      dismiss();
      const chain = editor.chain().focus().extendMarkRange('link');
      if (!url) chain.unsetLink().run();
      else if (!href && editor.state.selection.empty) {
        chain.insertContent({type:'text',text:url,marks:[{type:'link',attrs:{href:url}}]}).run();
      } else chain.setLink({href:url}).run();
    };
    const items = [input,button('确定','保存链接',apply)];
    if (href) items.push(button('移除','移除链接',() => { input.value = ''; apply(); }));
    open('link', ...items);
    input.onkeydown = e => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.isComposing) apply();
      if (e.key === 'Escape') { dismiss(); editor.view.focus(); }
    };
    input.focus();
    input.select();
  }

  function formatting() {
    const {from,to} = editor.state.selection;
    const text = editor.state.doc.textBetween(from,to,'\n');
    const items = [
      ['B','粗体  ⌘B','bold','toggleBold'], ['I','斜体  ⌘I','italic','toggleItalic'],
      ['U','下划线  ⌘U','underline','toggleUnderline'], ['S','删除线','strike','toggleStrike'],
      ['‹›','行内代码','code','toggleCode'], ['荧光','高亮','highlight','toggleHighlight'],
    ].map(([label,title,name,cmd]) => {
      const item = button(label,title,() => editor.chain().focus()[cmd]().run());
      item.dataset.mark = name;
      item.setAttribute('aria-pressed',editor.isActive(name));
      return item;
    });
    items.push(button('链接','链接  ⌘⇧K',linkBox),button('字色','文字颜色',() => {
      const tones = Object.entries(palette).map(([tone,name]) => {
        const b = button('●',name,() => editor.chain().focus().setMark('ink',{tone}).run());
        b.dataset.ink = tone;
        return b;
      });
      open('toolbar', ...tones,button('默认','恢复默认字色',() => editor.chain().focus().unsetMark('ink').run()));
    }));
    items.push(button('段落','段落格式',() => commands('',null,true)));
    if (onSchedule && text.trim()) items.push(button('日程','添加到日历',() => { dismiss(); onSchedule(text); }));
    open('toolbar', ...items);
  }

  function choose(index) {
    active = (index + choices.length) % choices.length;
    choices.forEach((item,i) => item.setAttribute('aria-selected',i === active));
    const selected = choices[active];
    if (selected.offsetTop < popup.scrollTop) popup.scrollTop = selected.offsetTop;
    if (selected.offsetTop + selected.offsetHeight > popup.scrollTop + popup.clientHeight)
      popup.scrollTop = selected.offsetTop + selected.offsetHeight - popup.clientHeight;
  }
  function suggestions(items, range) {
    if (!items.length) { dismiss(); return; }
    choices = items.map(([label,key,run]) => {
      const item = button(label,label,() => {
        dismiss();
        const chain = editor.chain().focus();
        if (range) chain.deleteRange(range);
        run(chain);
      });
      item.append(element('small','',key));
      return item;
    });
    open('choose', ...choices);
    choose(0);
  }
  function commands(filter, range, blocksOnly = false) {
    const items = [
      ['一级标题','#', c => c.toggleHeading({level:1}).run()],
      ['二级标题','##', c => c.toggleHeading({level:2}).run()],
      ['三级标题','###', c => c.toggleHeading({level:3}).run()],
      ['待办列表','[ ]', c => c.toggleTaskList().run()],
      ['无序列表','-', c => c.toggleBulletList().run()],
      ['有序列表','1.', c => c.toggleOrderedList().run()],
      ['引用','>', c => c.toggleBlockquote().run()],
      ['提示块','!', c => c.toggleWrap('hint').run()],
      ['代码块','```', c => c.toggleCodeBlock().run()],
      ['正文','Aa', c => c.clearNodes().run()],
    ];
    if (!blocksOnly) items.push(
      ['表格','3 × 3', c => c.insertTable({rows:3,cols:3,withHeaderRow:true}).run()],
      ['分割线','---', c => c.setHorizontalRule().run()],
      ['笔记双链','[[', c => c.insertContent({type:'text',text:'[['}).run()],
      ['网页链接','⌘⇧K', c => { c.run(); linkBox(); }],
      ['图片与附件','≤ 4 MB', c => { c.run(); picker.click(); }],
    );
    suggestions(items.filter(([name,key]) => (name + key).includes(filter)),range);
  }
  function completeTitle(query,range) {
    const names = [...new Set(getTitles())].filter(name => name && name.toLowerCase().includes(query.toLowerCase())).slice(0,12);
    if (query.trim() && !names.includes(query.trim())) names.push(query.trim());
    suggestions(names.map(name => [name,'↗', c => c.insertContent({type:'text',text:'[[' + name + ']]'}).run()]),range);
  }

  function refresh() {
    add.hidden = true;
    if (!editor.isFocused || composing) { dismiss(); return; }
    const {empty,$from,from,node} = editor.state.selection;
    if (node?.type.name === 'image') {
      const actions = [button('下载','下载文件',() => download(node.attrs))];
      if (node.attrs.data.startsWith('data:image/')) {
        for (const width of [35,65,100]) actions.push(button(width + '%','宽度 ' + width + '%',
          () => editor.commands.updateAttributes('image',{width})));
        actions.push(button('放大','查看原图',() => zoom(node.attrs)));
      }
      open('toolbar',...actions);
      return;
    }
    if (!empty && !node && !editor.isActive('codeBlock')) { formatting(); return; }
    if (empty && $from.parent.isTextblock && !$from.parent.type.spec.code) {
      const start = $from.parent.textBetween(0,$from.parentOffset,'','\n');
      const wiki = /\[\[([^\[\]\n]*)$/.exec(start);
      const slash = /(?:^|\s)([/／][^\s/／]*)$/.exec(start);
      if (wiki && !$from.parent.textBetween($from.parentOffset,$from.parent.content.size).includes(']]')) {
        completeTitle(wiki[1],{from:from - wiki[0].length,to:from}); return;
      }
      if (slash) { commands(slash[1].slice(1),{from:from - slash[1].length,to:from}); return; }
    }
    if (editor.isActive('table')) {
      open('toolbar',...[
        ['＋行','addRowAfter'],['＋列','addColumnAfter'],['删行','deleteRow'],['删列','deleteColumn'],['删表','deleteTable'],
      ].map(([label,cmd]) => button(label,label,() => editor.chain().focus()[cmd]().run())));
      return;
    }
    dismiss();
    if (empty && $from.parent.type.name === 'paragraph' && !$from.parent.content.size) {
      const rect = editor.view.coordsAtPos(from);
      const bounds = host.getBoundingClientRect();
      if (rect.top >= bounds.top && rect.bottom < bounds.bottom) {
        add.style.top = (rect.top + rect.bottom) / 2 - bounds.top - 11 + 'px';
        add.hidden = false;
      }
    }
  }
  scroll.addEventListener('scroll', () => { add.hidden = true; position(); },events);
  window.addEventListener('resize',position,events);
  document.addEventListener('pointerdown', e => {
    if (!popup.contains(e.target) && !outline.contains(e.target)) dismiss();
  },events);
  return {
    destroy() {
      clearTimeout(timer);
      controller.abort();
      editor.destroy();
      host.classList.remove('be-host');
      host.replaceChildren();
    },
    locate(match) {
      let range;
      editor.state.doc.descendants((node,pos) => {
        if (range || !node.isTextblock) return !range;
        const text = node.textBetween(0,node.content.size,'',' ');
        const hit = match(text);
        if (hit) range = {from:pos+1+hit[0],to:pos+1+hit[1]};
        return false;
      });
      if (!range) return false;
      editor.commands.setTextSelection(range);
      editor.view.focus();
      editor.commands.scrollIntoView();
      return true;
    },
    focus:() => editor.commands.focus(),
    getMarkdown:() => current,
    getText:() => editor.getText({blockSeparator:'\n'}),
    insertFile, insertText,
  };
}
