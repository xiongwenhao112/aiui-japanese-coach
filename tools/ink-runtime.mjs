import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// The published 0.19.0 Web SDK wrapper passes the old 15 arguments to the
// bundled 17-argument raw constructor. Serve this narrow compatibility fix
// only from the local preview server; never modify node_modules or AIX files.
const affectedVersion = '0.19.0';
const rawSignature = 'constructor(width, height, scale_factor, app_fps, layout_mode, theme_name, theme_css, system_agent, permission_checks, permission_requests, loopback_routing_policy, navigator_host, host_packages, host_fonts_dir, display_color_mode, display_color_bits, script_execution) {';
const oldConstructor = `    const rawView = new bindings.InkWebView(
      physicalWidth,
      physicalHeight,
      scaleFactor,
      appFps,
      layoutMode,
      themeName,
      themeCss,
      Boolean(config.systemAgent),
      Boolean(config.permissionChecks),
      loopbackRoutingPolicy,
      configuredNavigatorHost,
      normalizeHostPackages(config.hostPackages),
      normalizeHostFontsDir(config.hostFontsDir),
      displayColor.mode,
      displayColor.bits,
    );`;

const occurrences = (source, value) => source.split(value).length - 1;
const mismatch = () => new Error('Local Ink preview compatibility check failed; review the installed SDK before serving it.');

/** Read the installed SDK entry and adapt only the verified 0.19.0 preview bug. */
export async function readInkRuntimeEntry(runtimeRoot) {
  const [manifestText, source, rawSource] = await Promise.all([
    readFile(resolve(runtimeRoot, 'package.json'), 'utf8'),
    readFile(resolve(runtimeRoot, 'index.js'), 'utf8'),
    readFile(resolve(runtimeRoot, 'pkg/ink_web.js'), 'utf8'),
  ]);
  let manifest;
  try { manifest = JSON.parse(manifestText); } catch { throw mismatch(); }
  if (manifest.name !== '@yodaos-pkg/ink' || manifest.version !== affectedVersion
      || occurrences(rawSource, rawSignature) !== 1
      || occurrences(source, oldConstructor) !== 1) throw mismatch();

  const corrected = oldConstructor
    // Do not enable permission requests or weaken the original permissionChecks.
    .replace('      Boolean(config.permissionChecks),\n', '      Boolean(config.permissionChecks),\n      false,\n')
    // Null selects the bundled runtime's default script-execution settings.
    .replace('      displayColor.bits,\n', '      displayColor.bits,\n      null,\n');
  return source.replace(oldConstructor, corrected);
}
