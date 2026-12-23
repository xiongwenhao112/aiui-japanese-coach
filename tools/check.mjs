import { readFile, readdir, stat, access, mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { resolve, dirname, extname } from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import page from '../modules/page.js';

const root = resolve(import.meta.dirname, '..');
const read = (path) => readFile(resolve(root, path), 'utf8');
const manifest = JSON.parse(await read('app.json'));
await access(resolve(root, 'AGENTS.md'));
assert.deepEqual(manifest.permissions.slice().sort(), ['CAMERA', 'RECORD_AUDIO']);
assert(!('workers' in manifest));
const sourceFiles = ['app.js', 'config.js', 'speech-config.js'];
for (const entry of await readdir(resolve(root, 'modules'))) if (entry.endsWith('.js')) sourceFiles.push(`modules/${entry}`);
let checked = 0;
for (const route of manifest.pages) {
  const source = await read(`${route}.ink`);
  for (const other of ['js', 'json', 'wxml', 'wxss']) {
    assert(!(await stat(resolve(root, `${route}.${other}`)).catch(() => null)), `Mixed Page format: ${route}`);
  }
  const blocks = {};
  for (const [name, pattern] of Object.entries({
    definition: /<script def>([\s\S]*?)<\/script>/g,
    setup: /<script setup>([\s\S]*?)<\/script>/g,
    template: /<page>([\s\S]*?)<\/page>/g,
    style: /<style>([\s\S]*?)<\/style>/g,
  })) {
    const matches = [...source.matchAll(pattern)];
    assert.equal(matches.length, 1, `${route}: expected one ${name} block`);
    blocks[name] = matches[0][1];
  }
  JSON.parse(blocks.definition);
  const syntax = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: blocks.setup, encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  assert.match(blocks.setup, /export default\s*\{/);
  for (const event of blocks.template.matchAll(/(?:bind|catch)[a-z]+="([A-Za-z]\w*)"/g)) {
    assert.equal(typeof page[event[1]], 'function', `Missing handler ${event[1]}`);
    assert(!(event[1] in page.data), `Handler/data name collision: ${event[1]}`);
  }
  for (const tag of blocks.template.matchAll(/<\/?([a-z][\w-]*)/g)) assert(['view', 'text', 'button', 'scroll-view'].includes(tag[1]), `Unverified tag ${tag[1]}`);
  assert(!/<widget>/.test(source));
  assert(!/\bwx:(?:if|elif|else|for|key)/.test(blocks.template), 'AIUI uses ink: directives');
  assert(!/\b(?:animation|white-space|word-break|visibility)\s*:/.test(blocks.style));
  for (const relative of blocks.setup.matchAll(/from\s+['"]([.][^'"]+)['"]/g)) await access(resolve(root, dirname(`${route}.ink`), relative[1]));
  checked += 1;
}
for (const file of sourceFiles) {
  const source = await read(file);
  const syntax = spawnSync(process.execPath, ['--check', resolve(root, file)], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, `${file}: ${syntax.stderr}`);
  assert(!/\b(?:Page|App|Widget)\s*\(/.test(source), `${file}: stale registration`);
  for (const relative of source.matchAll(/from\s+['"]([.][^'"]+)['"]/g)) await access(resolve(root, dirname(file), relative[1]));
  for (const relative of source.matchAll(/import\(['"]([.][^'"]+)['"]\)/g)) await access(resolve(root, dirname(file), relative[1]));
}
const dictionary = JSON.parse(await read('assets/dictionary/manifest.json'));
assert(dictionary.entries >= 200000, 'A full JMdict distribution is required');
assert.equal(Object.keys(dictionary.files).length, dictionary.buckets * 2);
for (const [file, expected] of Object.entries(dictionary.files)) {
  assert(/^(index|entries)-\d{3}\.js$/.test(file));
  const bytes = await readFile(resolve(root, 'assets/dictionary', file));
  assert.equal(bytes.length, expected.bytes, file);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expected.sha256, file);
}
for (const file of ['EDRDG-LICENCE.html', 'JMDICT-DOCUMENTATION.html', 'CC-BY-SA-4.0.txt']) {
  await access(resolve(root, 'assets/dictionary', file));
}
await mkdir(resolve(root, 'dist'), { recursive: true });
console.log(`通过：${checked} 个 Ink 页面、${sourceFiles.length} 个 JavaScript 模块、清单权限、事件绑定和本地导入。`);
