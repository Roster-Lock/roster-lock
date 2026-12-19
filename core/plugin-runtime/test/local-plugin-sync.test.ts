import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

import {
  fetchOfficialManifest, findLocalPluginPackages, syncPluginsToOfficialManifest, getInstalledPlugins,
} from '../src/plugin-management';

const _require = createRequire(__filename);
const HTTP_PLUGIN = '@roster-lock/dl-protocol-http';

const tempDirs: Array<string> = [];
async function tempDir(){
  const dir = await mkdtemp(join(tmpdir(), 'plugin-runtime-local-sync-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function writeJson(file: string, value: unknown){
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

describe('fetchOfficialManifest from a local file', () => {
  const manifest = { plugins: { [HTTP_PLUGIN]: { version: '1.0.0', priority: 2 } } };

  it('reads a plain path', async () => {
    const file = join(await tempDir(), 'plugin-manifest.json');
    await writeJson(file, manifest);
    expect(await fetchOfficialManifest(file)).toEqual(manifest);
  });

  it('reads a file:// URL', async () => {
    const file = join(await tempDir(), 'plugin-manifest.json');
    await writeJson(file, manifest);
    expect(await fetchOfficialManifest(pathToFileURL(file).href)).toEqual(manifest);
  });
});

describe('findLocalPluginPackages', () => {
  it('finds nested plugin packages and skips non-plugins, node_modules and dot folders', async () => {
    const root = await tempDir();
    await writeJson(join(root, 'package.json'), { name: 'root' });
    await writeJson(join(root, 'plugins/a/deep/package.json'), { name: '@x/a', version: '1.2.3', 'roster-lock': {} });
    await writeJson(join(root, 'plugins/not-plugin/package.json'), { name: '@x/lib', version: '1.0.0' });
    await writeJson(join(root, 'node_modules/@x/b/package.json'), { name: '@x/b', version: '1.0.0', 'roster-lock': {} });
    await writeJson(join(root, '.hidden/package.json'), { name: '@x/c', version: '1.0.0', 'roster-lock': {} });

    const found = await findLocalPluginPackages(root);
    expect([...found.keys()]).toEqual(['@x/a']);
    expect(found.get('@x/a')).toEqual({ folder: join(root, 'plugins/a/deep'), version: '1.2.3' });
  });
});

describe('syncPluginsToOfficialManifest with localPackages', () => {
  it('installs a listed plugin from its folder even when the manifest lists another version, and only once', async () => {
    const folder = dirname(_require.resolve(`${HTTP_PLUGIN}/package.json`));
    const localVersion = JSON.parse(await readFile(join(folder, 'package.json'), 'utf-8')).version;
    const pluginDir = await tempDir();
    const manifestFile = join(await tempDir(), 'plugin-manifest.json');
    // A version that was never published - npm would fail to install it.
    await writeJson(manifestFile, { plugins: { [HTTP_PLUGIN]: { version: '999.0.0', priority: 3 } } });
    const localPackages = new Map([[HTTP_PLUGIN, { folder, version: localVersion }]]);

    const first = await syncPluginsToOfficialManifest(pluginDir, manifestFile, { localPackages });
    expect(first.installed).toEqual([{ package: HTTP_PLUGIN, version: localVersion }]);
    expect(getInstalledPlugins(pluginDir)).toEqual([
      expect.objectContaining({ package: HTTP_PLUGIN, version: localVersion, priority: 3 }),
    ]);

    const second = await syncPluginsToOfficialManifest(pluginDir, manifestFile, { localPackages });
    expect(second.installed).toEqual([]);
  });
});
