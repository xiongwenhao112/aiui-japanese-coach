import { mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
await mkdir(new URL('dictionary-source/', root), { recursive: true });
await mkdir(new URL('assets/dictionary/', root), { recursive: true });
for (const [source, target] of [
  ['https://www.edrdg.org/pub/Nihongo/JMdict_e.gz', 'dictionary-source/JMdict_e.gz'],
  ['https://www.edrdg.org/edrdg/licence.html', 'assets/dictionary/EDRDG-LICENCE.html'],
  ['https://www.edrdg.org/wiki/JMdict-EDICT_Dictionary_Project.html', 'assets/dictionary/JMDICT-DOCUMENTATION.html'],
  ['https://creativecommons.org/licenses/by-sa/4.0/legalcode.txt', 'assets/dictionary/CC-BY-SA-4.0.txt'],
]) {
  const temporary = new URL(target + '.download', root);
  console.log(`下载：${new URL(source).hostname} → ${target}`);
  try {
    const response = await fetch(source, { signal: AbortSignal.timeout(300000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length < 1000 || bytes.length > 30 * 1024 * 1024) throw new Error('下载文件大小异常');
    await writeFile(temporary, bytes);
    await rename(temporary, new URL(target, root));
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw new Error(`词典更新失败：${target}（${error.message}）`);
  }
}
const result = spawnSync('python3', [fileURLToPath(new URL('tools/build-dictionary.py', root))], { stdio: 'inherit' });
if (result.status !== 0) process.exit(result.status || 1);
console.log('词库已更新。请运行 npm test 和 npm run build，然后重新导入眼镜。');
