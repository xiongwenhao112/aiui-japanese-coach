import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readInkRuntimeEntry } from '../tools/ink-runtime.mjs';
import { InkView, getInkVersion } from '../node_modules/@yodaos-pkg/ink/index.js';

const runtime = resolve(import.meta.dirname, '../node_modules/@yodaos-pkg/ink');

test('published public InkView.create fails while the locally adapted public SDK creates and destroys without network', async t => {
  const entry = pathToFileURL(resolve(runtime, 'index.js'));
  const originalSource = await readFile(entry, 'utf8');
  const wasm = await readFile(resolve(runtime, 'pkg/ink_web_bg.wasm'));
  let networkRequests = 0;
  t.mock.method(globalThis, 'fetch', async () => { networkRequests++; throw Error('Network prohibited by SDK fixture'); });
  const options = { width: 480, height: 352, scaleFactor: 1, appFps: 30, layoutMode: 'bounded',
    permissionChecks: true, wasm: { moduleOrPath: wasm } };
  await assert.rejects(InkView.create(options), error => error instanceof TypeError
    && error.message === "Cannot read properties of null (reading 'length')");

  const adapted = await readInkRuntimeEntry(runtime);
  // An in-memory module needs absolute imports/import.meta.url. Production
  // serves the adapted source at the unchanged /runtime/index.js URL instead.
  const executable = adapted
    .replaceAll("'./pkg/ink_web.js'", JSON.stringify(new URL('./pkg/ink_web.js', entry).href))
    .replaceAll("'./env.js'", JSON.stringify(new URL('./env.js', entry).href))
    .replaceAll('import.meta.url', JSON.stringify(entry.href));
  const sdk = await import('data:text/javascript;base64,' + Buffer.from(executable).toString('base64'));
  const view = await sdk.InkView.create(options);
  assert(view instanceof sdk.InkView);
  assert.equal(sdk.getInkVersion(), getInkVersion(), 'The adapter must not change or relabel the actual WASM version');
  // This is the actual version embedded in the currently published npm 0.19.0 artifact.
  assert.equal(sdk.getInkVersion(), '0.20.0');
  view.destroy();
  assert.equal(networkRequests, 0);
  assert.equal(await readFile(entry, 'utf8'), originalSource, 'No vendor file may be patched on disk');
});

test('the local SDK adapter fails closed on a different package, constructor shape, or ambiguous source match', async t => {
  const [manifestText, source, rawSource] = await Promise.all([
    readFile(resolve(runtime, 'package.json'), 'utf8'), readFile(resolve(runtime, 'index.js'), 'utf8'),
    readFile(resolve(runtime, 'pkg/ink_web.js'), 'utf8'),
  ]);
  const manifest = JSON.parse(manifestText);
  for (const mode of ['version', 'package', 'manifest', 'raw-signature', 'wrapper', 'duplicate-wrapper']) {
    await t.test(mode, async t => {
      const folder = await mkdtemp(join(tmpdir(), 'aiui-sdk-contract-'));
      t.after(() => rm(folder, { recursive: true, force: true }));
      await mkdir(join(folder, 'pkg'));
      const metadata = mode === 'version' ? { ...manifest, version: '0.20.0' }
        : mode === 'package' ? { ...manifest, name: 'unrelated-sdk' } : manifest;
      await writeFile(join(folder, 'package.json'), mode === 'manifest' ? '{' : JSON.stringify(metadata));
      await writeFile(join(folder, 'index.js'), mode === 'wrapper' ? source.replace('      loopbackRoutingPolicy,', '      unexpectedPolicy,')
        : mode === 'duplicate-wrapper' ? source + source : source);
      await writeFile(join(folder, 'pkg/ink_web.js'), mode === 'raw-signature'
        ? rawSource.replace('permission_requests, loopback_routing_policy', 'unknown_permission_flag, loopback_routing_policy') : rawSource);
      await assert.rejects(readInkRuntimeEntry(folder), /Local Ink preview compatibility check failed/);
    });
  }
});
