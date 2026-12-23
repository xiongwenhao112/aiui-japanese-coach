import { cp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(await readFile(resolve(root, 'package.json')));
const codeOnly = process.argv.includes('--code-only');
const target = resolve(root, `dist/dictionary-service-${pkg.version}${codeOnly ? '-code' : ''}`);
await rm(target, { recursive: true, force: true }); await mkdir(target, { recursive: true });
// Explicit whitelist: never copy .env, speech-config, AIX or other app secrets.
for (const path of ['dictionary-service', 'evaluation/legacy-curated-glossary.json', ...(!codeOnly ? ['assets/dictionary'] : []), 'modules/dictionary.js', 'modules/pronunciation.js', 'LICENSE', 'NOTICE'])
  await cp(resolve(root, path), resolve(target, path), { recursive: true });
await writeFile(resolve(target, 'package.json'), JSON.stringify({ name: 'aiui-japanese-dictionary-service', version: pkg.version, private: true, type: 'module', engines: { node: '>=20.11' } }, null, 2));
const manifest = JSON.parse(await readFile(resolve(codeOnly ? root : target, 'assets/dictionary/manifest.json')));
if (manifest.entries < 200000 || manifest.partial) throw Error('服务端必须包含完整词库');
const archive = resolve(root, `dist/japanese-dictionary-service-${pkg.version}${codeOnly ? '-code' : ''}.tar.gz`);
const result = spawnSync('tar', [...(process.platform === 'darwin' ? ['--no-xattrs'] : []), '-czf', archive, '-C', target, '.'], { stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } });
if (result.status !== 0) process.exit(result.status || 1);
console.log(`完整词典服务已打包：${manifest.entries}词条；${archive}`);
