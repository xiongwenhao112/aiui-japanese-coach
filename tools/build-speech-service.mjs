import { cp, mkdir, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(await readFile(resolve(root, 'package.json')));
// Server-only fixes stay compatible with the installed AIX. Give that service
// an independent release identity without forcing an unrelated client update.
const releaseIndex = process.argv.indexOf('--release');
const version = releaseIndex < 0 ? pkg.version : process.argv[releaseIndex + 1];
if (!/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/.test(version || '')) throw new Error('Invalid speech service release');
const target = resolve(root, `dist/verified-speech-service-${version}`);
await rm(target, { recursive: true, force: true });
await mkdir(resolve(target, 'speech-service'), { recursive: true });
await mkdir(resolve(target, 'dictionary-service'), { recursive: true });
for (const name of ['verified-server.mjs', 'verified-cache.mjs', 'verified-queue.mjs', 'verified-metrics.mjs', 'speech-failure.mjs', 'monitor.mjs']) {
  await cp(resolve(root, 'speech-service', name), resolve(target, 'speech-service', name));
}
await cp(resolve(root, 'speech-service/systemd'), resolve(target, 'speech-service/systemd'), { recursive: true });
await cp(resolve(root, 'dictionary-service/store.mjs'), resolve(target, 'dictionary-service/store.mjs'));
await cp(resolve(root, 'modules'), resolve(target, 'modules'), { recursive: true });
for (const file of ['LICENSE', 'NOTICE']) await cp(resolve(root, file), resolve(target, file));
await writeFile(resolve(target, 'package.json'), JSON.stringify({
  name: 'aiui-verified-speech', version, type: 'module', private: true, engines: { node: '>=20' },
}, null, 2));
await writeFile(resolve(target, 'DEPLOYMENT.txt'),
  'Requires read-only assets/dictionary pointing to the full matching JMdict release. No credentials are included. Configure the service through a root-owned EnvironmentFile. See docs/verified-speech-service.md.\n');
// Explicit source whitelist: never copy .env, generated client config or AIX.
async function audit(path) {
  for (const item of await readdir(path, { withFileTypes: true })) {
    if (/\.env|speech-config|\.aix$/.test(item.name)) throw new Error('Unexpected private artifact in service release');
    if (item.isDirectory()) await audit(resolve(path, item.name));
  }
}
await audit(target);
const archive = `${target}.tar.gz`;
const result = spawnSync('tar', [...(process.platform === 'darwin' ? ['--no-xattrs'] : []),
  '-czf', archive, '-C', target, '.'], { stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } });
if (result.status) throw new Error('Service archive creation failed');
console.log(archive);
