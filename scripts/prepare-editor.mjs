import {copyFile, readFile, readdir, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

const from = name => new URL('../node_modules/quill/' + name, import.meta.url);
const into = name => new URL('../web/' + name, import.meta.url);
await copyFile(from('dist/quill.js'), into('quill.js'));
const notice = await readFile(from('dist/quill.js.LICENSE.txt'), 'utf8');
const license = await readFile(from('LICENSE'), 'utf8');
await writeFile(into('quill.js.LICENSE.txt'), notice + '\n' + license);

// The notebook is loaded on demand. Ship its editor and languages locally so
// the calendar startup stays small, and editing also works fully offline.
const root = fileURLToPath(new URL('../', import.meta.url));
const result = await build({
  absWorkingDir:root, bundle:true, format:'esm', minify:true, target:'safari16',
  outfile:'web/book-vendor.mjs', metafile:true, legalComments:'inline',
  stdin:{resolveDir:root, contents:`
    export {Editor, Extension, Mark, Node, getSchema} from '@tiptap/core';
    export {Plugin} from '@tiptap/pm/state';
    export {Decoration, DecorationSet} from '@tiptap/pm/view';
    export {StarterKit} from '@tiptap/starter-kit';
    export {TaskList, TaskItem} from '@tiptap/extension-list';
    export {Highlight} from '@tiptap/extension-highlight';
    export {TableKit} from '@tiptap/extension-table';
    export {MarkdownManager} from '@tiptap/markdown';
    export {Marked} from 'marked';
    export {CodeBlockLowlight} from '@tiptap/extension-code-block-lowlight';
    import {createLowlight, common} from 'lowlight';
    export const lowlight = createLowlight(common);
  `},
});
const dependencies = new Set(Object.keys(result.metafile.inputs)
  .map(file => file.match(/^node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]).filter(Boolean));
dependencies.add('node_modules/lucide');
const licenses = [];
for (const path of [...dependencies].sort()) {
  const directory = new URL('../' + path + '/', import.meta.url);
  const license = (await readdir(directory)).find(name => /^licen[sc]e(\.|$)/i.test(name));
  if (license) licenses.push(path.slice(13) + '\n' + await readFile(new URL(license, directory), 'utf8'));
}
await writeFile(into('book-vendor.mjs.LICENSE.txt'), licenses.join('\n\n'));
await build({
  absWorkingDir:root, bundle:true, format:'esm', minify:true, target:'safari16',
  entryPoints:['web/book-icons-src.mjs'], outfile:'web/book-icons.mjs', legalComments:'inline',
});
