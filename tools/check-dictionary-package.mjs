import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const project = resolve(root, process.argv[2] || '.');
const archive = resolve(root, process.argv[3] || 'dist/japanese-coach.aix');
const manifest = JSON.parse(await readFile(join(project, 'assets/dictionary/manifest.json'), 'utf8'));
const temporary = await mkdtemp(join(tmpdir(), 'aiui-dictionary-package-'));
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
try {
  // Extract only dictionary assets; never extract the speech credentials.
  const script = `import json,sys,zipfile,pathlib
target=pathlib.Path(sys.argv[2])
with zipfile.ZipFile(sys.argv[1]) as archive:
    data=json.loads(archive.read('assets/dictionary/manifest.json'))
    for name in data['files']:
        if '/' in name or '..' in name: raise ValueError('unsafe path')
        (target/name).write_bytes(archive.read('assets/dictionary/'+name))
    for name in ['EDRDG-LICENCE.html','JMDICT-DOCUMENTATION.html','CC-BY-SA-4.0.txt']:
        if len(archive.read('assets/dictionary/'+name))<1000: raise ValueError('missing license')
    config=json.loads(archive.read('app.json'))
    if 'modules/dictionary-hot.js' in archive.namelist():
        (target/'dictionary-hot.js').write_bytes(archive.read('modules/dictionary-hot.js'))
    print(json.dumps({'version':config['nativeVersion'],'entries':data['entries'],'files':len(data['files'])}))
`;
  const result = spawnSync('python3', ['-c', script, archive, temporary], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const info = JSON.parse(result.stdout);
  const pkg = JSON.parse(await readFile(join(project, 'package.json'), 'utf8'));
  assert.equal(info.version, pkg.version);
  assert.equal(info.entries, manifest.entries);
  assert.equal(info.files, Object.keys(manifest.files).length);
  await writeFile(join(temporary, 'package.json'), '{"type":"module"}');
  let entries = 0;
  for (const file of Object.keys(manifest.files)) {
    const source = await import(pathToFileURL(join(project, 'assets/dictionary', file)));
    const packed = await import(pathToFileURL(join(temporary, file)));
    const actual = typeof packed.default === 'function' ? packed.default() : packed.default;
    const original = typeof source.default === 'function' ? source.default() : source.default;
    assert.equal(digest(actual), digest(original), `${file}: dictionary changed during packaging`);
    if (file.startsWith('entries-')) entries += Object.keys(typeof actual === 'string' ? JSON.parse(actual) : actual).length;
    if (file === 'download-check.js') entries += actual.entries.reduce((count, shard) => count + Object.keys(shard).length, 0);
  }
  assert.equal(entries, manifest.entries);
  const packedHot = await import(pathToFileURL(join(temporary, 'dictionary-hot.js'))).catch((error) => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  });
  if (packedHot) {
    const sourceHot = await import(pathToFileURL(join(project, 'modules/dictionary-hot.js')));
    assert.equal(digest(packedHot.default), digest(sourceHot.default), 'Hot dictionary changed during packaging');
    assert.equal(packedHot.default.edition, manifest.edition);
    console.log(`常用词快速索引：${Object.keys(packedHot.default.index).length}个查询及全部真实记录打包前后一致。`);
  }
  console.log(`AIX ${info.version}：${entries} 个词条、${info.files} 个分片和许可文件均完整，压缩后数据与源码一致。`);
} finally { await rm(temporary, { recursive: true, force: true }); }
