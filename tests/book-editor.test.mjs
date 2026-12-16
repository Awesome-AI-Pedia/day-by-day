import test from 'node:test';
import assert from 'node:assert/strict';
import {readBookMarkdown as read, writeBookMarkdown as write} from '../web/book-editor.mjs';

const body = value => value.split('\n<!--rili:book-v1:')[0];

test('Markdown 保留待办、双链、代码语言、表格与空引用模板', () => {
  const source = [
    '## 进度', '**今日** [[读书笔记]]', '- [ ] 整理\n- [x] 核对', '> ',
    '```js\nconst x = 1\n```', '|事项|状态|\n|---|---|\n|记录|完成|',
  ].join('\n\n');
  const doc = read(source);
  assert.deepEqual(doc.content.map(n => n.type),['heading','paragraph','taskList','blockquote','codeBlock','table']);
  assert.deepEqual(doc.content[2].content.map(item => item.attrs.checked),[false,true]);
  assert.equal(doc.content[4].attrs.language,'js');
  assert.equal(doc.content[5].content[1].content.length,2);
  const stored = write(doc);
  assert.ok(body(stored).includes('**今日** [[读书笔记]]'));
  assert.deepEqual(read(stored),doc);
  assert.equal(write(read('')),'');
});

test('正文可独立阅读，修改 Markdown 或破坏文末快照后仍以正文为准', () => {
  const doc = read('原文');
  doc.content[0].content[0].marks = [{type:'ink',attrs:{tone:'green'}}];
  const stored = write(doc);
  assert.equal(body(stored),'原文');
  assert.equal(read(stored + '\n').content[0].content[0].marks[0].attrs.tone,'green');
  assert.deepEqual(read(stored.replace('原文','新内容')),read('新内容'));
  assert.deepEqual(read(stored.replace(/:[A-Za-z0-9+/=]+-->$/,':?-->')),read('原文'));
});

test('图片缩放、提示块、普通附件可无损恢复，二进制仅存一份', () => {
  const doc = read('![封面](data:image/png;base64,AAECAw==)\n\n[文档](data:application/octet-stream;base64,SGVsbG8=)');
  assert.equal(doc.content[0].type,'image');
  assert.equal(doc.content[1].attrs.name,'文档');
  doc.content[0].attrs.width = 35;
  doc.content.push({type:'hint',content:read('注意事项').content});
  const stored = write(doc);
  assert.match(body(stored),/> \[!NOTE\]\n> 注意事项/);
  assert.deepEqual(read(stored),doc);
  const decoded = atob(stored.split('book-v1:')[1].slice(0,-3));
  assert.doesNotMatch(decoded,/AAECAw==|SGVsbG8=/);
  assert.equal(read(body(stored)).content[1].attrs.data,'data:application/octet-stream;base64,SGVsbG8=');
});

test('HTML 和远程图片只作为文本，链接仅允许网页地址', () => {
  const doc = read([
    '<script>alert(1)</script>', '![远端](https://example.com/image.png)',
    '![脚本](data:image/svg+xml;base64,PHN2Zz4=)', '[无效](javascript:alert(1))',
    '[正常](https://example.com/)',
  ].join('\n\n'));
  assert.ok(doc.content.every(node => node.type === 'paragraph'));
  assert.equal(doc.content[0].content[0].text,'<script>alert(1)</script>');
  assert.equal(doc.content[3].content[0].marks,undefined);
  assert.equal(doc.content[4].content[0].marks[0].attrs.href,'https://example.com/');
  assert.ok(!body(write(doc)).includes('<script>'));
});

test('文末快照不能引入远程地址、脚本属性或不合法的图片尺寸', () => {
  const doc = read('![测试](data:image/webp;base64,AA==)');
  const image = doc.content[0];
  image.attrs.width = 300;
  image.attrs.onerror = 'alert(1)';
  const stored = write(doc);
  const attrs = read(stored).content[0].attrs;
  assert.equal(attrs.width,100);
  assert.equal(attrs.onerror,undefined);
  assert.equal(read(stored.replace('data:image/webp;base64,AA==','https://example.com/x')).content[0].type,'paragraph');
});
