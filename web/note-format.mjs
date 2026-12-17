import {parseLine} from './calendar.mjs';

export const tones = {
  yellow: '鹅黄', orange: '杏橙', pink: '樱粉', purple: '雾紫',
  blue: '天蓝', mint: '薄荷', green: '鼠尾草绿',
};

// Only lines written by the formatter interpret inline markup. Older Markdown,
// pasted HTML and unformatted lines keep their literal text.
const signature = '<!--rili:format-v1-->';
const entities = {'&amp;':'&', '&lt;':'<', '&gt;':'>'};
const escapeText = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function encodeLine(runs) {
  if (!runs.some(run => Object.keys(run.attributes || {}).length)) return runs.map(run => run.insert).join('');
  return runs.map(({insert, attributes = {}}) => {
    let text = escapeText(insert);
    if (attributes.bold) text = '<strong>' + text + '</strong>';
    if (attributes.strike) text = '<s>' + text + '</s>';
    if (Object.hasOwn(tones, attributes.color)) text = '<span data-ink="' + attributes.color + '">' + text + '</span>';
    if (Object.hasOwn(tones, attributes.background)) text = '<mark data-bg="' + attributes.background + '">' + text + '</mark>';
    return text;
  }).join('') + signature;
}

export function decodeLine(raw) {
  const plain = [{insert:raw}];
  if (!raw.endsWith(signature)) return plain;
  const runs = [], stack = [];
  const attributes = {};
  for (const part of raw.slice(0, -signature.length).split(/(<[^<>]*>)/)) {
    if (!part) continue;
    if (part[0] !== '<') {
      runs.push({insert:part.replace(/&(?:amp|lt|gt);/g, token => entities[token]), attributes:{...attributes}});
      continue;
    }
    if (part.startsWith('</')) {
      const last = stack.pop();
      if (!last || part !== '</' + last.tag + '>') return plain;
      delete attributes[last.format];
      continue;
    }
    let tag, format, value = true;
    if (part === '<strong>') { tag = 'strong'; format = 'bold'; }
    else if (part === '<s>') { tag = 's'; format = 'strike'; }
    else {
      const match = /^<(span data-ink|mark data-bg)="([a-z]+)">$/.exec(part);
      if (!match || !Object.hasOwn(tones, match[2])) return plain;
      tag = match[1].split(' ')[0];
      format = tag === 'span' ? 'color' : 'background';
      value = match[2];
    }
    if (format in attributes) return plain;
    attributes[format] = value;
    stack.push({tag, format});
  }
  return stack.length || !runs.some(run => Object.keys(run.attributes).length) ? plain : runs;
}

const lists = {ordered: /^(\d+\. )([\s\S]*)<!--rili:ol-->$/, bullet: /^(- )([\s\S]*)<!--rili:ul-->$/};

export function noteLine(raw) {
  let list, prefix;
  for (const [type, pattern] of Object.entries(lists)) {
    const match = pattern.exec(raw);
    if (match) { list = type; prefix = match[1]; raw = match[2]; break; }
  }
  let runs = decodeLine(raw);
  const plain = runs.map(run => run.insert).join('');
  const {start} = parseLine(plain);
  const task = plain.slice(0, start);
  if (start) {
    let skip = start;
    runs = runs.flatMap(run => {
      const insert = run.insert.slice(skip);
      skip = Math.max(0, skip - run.insert.length);
      return insert ? [{...run, insert}] : [];
    });
  }
  return {list, prefix, runs, task};
}

function lineBody(runs, list, prefix, task = '') {
  const inline = task + encodeLine(runs);
  return list ? prefix + inline + (list === 'ordered' ? '<!--rili:ol-->' : '<!--rili:ul-->') : inline;
}

export function skipPrefix(runs,skip) {
  const title=[];
  for (const run of runs) {
    const insert=run.insert.slice(skip);
    skip=Math.max(0,skip-run.insert.length);
    if (insert) title.push({...run,insert});
  }
  return title;
}

export function replaceLinePrefix(raw,skip,text) {
  const {runs,list,prefix,task}=noteLine(raw);
  const title=skipPrefix(runs,skip);
  if (text) title.unshift({insert:text});
  return lineBody(title,list,prefix,task);
}

export function editorContents(body) {
  const ops = [];
  for (const raw of body.replace(/\r\n?/g, '\n').split('\n')) {
    const {runs, list, task} = noteLine(raw);
    for (const run of runs) if (run.insert) ops.push(run);
    const attributes = {};
    if (list) attributes.list = list;
    if (task) attributes.task = task;
    ops.push({insert:'\n', attributes});
  }
  return {ops};
}

// Quill stores paragraph formats on the terminating newline, including on its
// final paragraph. The calendar file uses one Markdown line per paragraph.
export function encodeContents(ops, newline = '\n') {
  const lines = [];
  let runs = [], ordinal = 0;
  for (const {insert, attributes} of ops) {
    const parts = insert.split('\n');
    for (const [i, part] of parts.entries()) {
      if (i) {
        const list = attributes?.list;
        ordinal = list === 'ordered' ? ordinal + 1 : 0;
        lines.push(lineBody(runs, list, ordinal ? ordinal + '. ' : '- ', attributes?.task));
        runs = [];
      }
      if (part) runs.push({insert:part, attributes});
    }
  }
  return lines.join(newline);
}

export function toggleNoteTask(body, index) {
  const lines = body.split('\n');
  const raw = lines[index];
  if (raw === undefined) return body;
  const end = raw.endsWith('\r') ? '\r' : '';
  const {runs, list, prefix, task} = noteLine(end ? raw.slice(0, -1) : raw);
  if (!task && !runs.some(run => run.insert.trim())) return body;
  lines[index] = lineBody(runs, list, prefix, nextTask(task)) + end;
  return lines.join('\n');
}

export function nextTask(task) {
  if (!task) return '- [x] ';
  return task.slice(0, 3) + (task[3] === ' ' ? 'x' : ' ') + task.slice(4);
}

export function previewText(container, runs) {
  for (const {insert, attributes = {}} of runs) {
    if (!insert) continue;
    let node = document.createTextNode(insert);
    function wrap(tag, className) {
      const parent = document.createElement(tag);
      if (className) parent.className = className;
      parent.append(node);
      node = parent;
    }
    if (attributes.bold) wrap('strong');
    if (attributes.strike) wrap('s');
    if (attributes.color) wrap('span', 'ql-color-' + attributes.color);
    if (attributes.background) wrap('mark', 'ql-bg-' + attributes.background);
    container.append(node);
  }
}
