import {copyFile, readFile, writeFile} from 'node:fs/promises';

const from = name => new URL('../node_modules/quill/' + name, import.meta.url);
const into = name => new URL('../web/' + name, import.meta.url);
await copyFile(from('dist/quill.js'), into('quill.js'));
const notice = await readFile(from('dist/quill.js.LICENSE.txt'), 'utf8');
const license = await readFile(from('LICENSE'), 'utf8');
await writeFile(into('quill.js.LICENSE.txt'), notice + '\n' + license);
