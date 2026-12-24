import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  fetchPinnedManifest, comparePluginsToManifest, isCommitHash, resetPinnedManifestCache, PinnedManifestError,
} from '../src/plugin-management/pinned-manifest';
import { syncPluginsToPinnedManifest } from '../src/plugin-management';
import { importPluginModule, clearPluginModuleCache } from '../src/plugin-management/module';

const COMMIT = 'a'.repeat(40);
const OLD_COMMIT = 'b'.repeat(40);
const OUTSIDER_COMMIT = 'c'.repeat(40);
const SAME_AS_MAIN_COMMIT = 'e'.repeat(40);
const STALE_COMMIT = 'f'.repeat(40);

const CURRENT_PLUGINS = { '@roster-lock/untrusted-lua': { version: '1.1.0' }, '@roster-lock/dl-protocol-http': { version: '1.0.0' } };

// A stand-in for raw.githubusercontent.com/Roster-Lock/roster-lock: serves
// /<ref>/plugin-manifest.json from this table and counts requests.
const files: Record<string, unknown> = {
  [COMMIT]: { plugins: CURRENT_PLUGINS },
  // An older commit whose plugin list is still the same as main's.
  [SAME_AS_MAIN_COMMIT]: { plugins: { '@roster-lock/dl-protocol-http': { version: '1.0.0' }, '@roster-lock/untrusted-lua': { version: '1.1.0' } } },
  // An older commit main has moved past, with nothing revoked.
  [STALE_COMMIT]: { plugins: { '@roster-lock/untrusted-lua': { version: '1.1.0' }, '@roster-lock/dl-protocol-http': { version: '0.9.0' } } },
  [OLD_COMMIT]: { plugins: { '@roster-lock/untrusted-lua': { version: '1.0.3' } } },
  [OUTSIDER_COMMIT]: { plugins: { 'not-roster-lock': { version: '1.0.0' } } },
  main: { plugins: CURRENT_PLUGINS, revoked: { '@roster-lock/untrusted-lua': ['<1.1.0'] } },
};
let requests: Array<string> = [];
let server: Server;
let repoUrl: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(req.url!);
    const ref = req.url!.split('/')[1];
    if (!(ref in files)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(files[ref]));
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  repoUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => { requests = []; resetPinnedManifestCache(); });

describe('isCommitHash', () => {
  it('accepts only full 40-character lowercase hex', () => {
    expect(isCommitHash(COMMIT)).toBe(true);
    expect(isCommitHash('main')).toBe(false);
    expect(isCommitHash('a'.repeat(7))).toBe(false);
    expect(isCommitHash('A'.repeat(40))).toBe(false);
  });
});

describe('fetchPinnedManifest', () => {
  it('fetches the manifest at the pinned commit from the repo', async () => {
    const manifest = await fetchPinnedManifest(COMMIT, { repoUrl });
    expect(manifest.plugins['@roster-lock/untrusted-lua']).toEqual({ version: '1.1.0' });
    expect(requests).toContain(`/${COMMIT}/plugin-manifest.json`);
  });

  it('refuses anything that isn\'t a commit hash, so a relay can\'t pin a moving branch', async () => {
    await expect(fetchPinnedManifest('main', { repoUrl })).rejects.toThrow(PinnedManifestError);
    expect(requests).toEqual([]);
  });

  it('refuses a manifest listing a package outside the @roster-lock scope', async () => {
    await expect(fetchPinnedManifest(OUTSIDER_COMMIT, { repoUrl })).rejects.toThrow(/isn't an official @roster-lock\/ package/);
  });

  it('refuses a commit pinning a version that main has since revoked', async () => {
    await expect(fetchPinnedManifest(OLD_COMMIT, { repoUrl })).rejects.toThrow(/untrusted-lua@1.0.3, which has been revoked \(<1.1.0\)/);
  });

  it('fetches a commit\'s manifest once, since it can\'t change', async () => {
    await fetchPinnedManifest(COMMIT, { repoUrl });
    await fetchPinnedManifest(COMMIT, { repoUrl });
    expect(requests.filter((url) => url.startsWith(`/${COMMIT}/`))).toHaveLength(1);
  });

  it('accepts an older commit whose plugins are the same as main\'s', async () => {
    const manifest = await fetchPinnedManifest(SAME_AS_MAIN_COMMIT, { repoUrl });
    expect(manifest.plugins).toEqual(CURRENT_PLUGINS);
  });

  it('refuses a commit whose plugins main has moved past, naming what changed', async () => {
    await expect(fetchPinnedManifest(STALE_COMMIT, { repoUrl })).rejects.toThrow(
      /out of date with main: @roster-lock\/dl-protocol-http 0\.9\.0 -> 1\.0\.0/,
    );
  });

  it('refuses a commit listing a package main doesn\'t', async () => {
    const extra = '9'.repeat(40);
    files[extra] = { plugins: { ...CURRENT_PLUGINS, '@roster-lock/extra': { version: '1.0.0' } } };
    try {
      await expect(fetchPinnedManifest(extra, { repoUrl })).rejects.toThrow(/out of date with main/);
    } finally {
      delete files[extra];
    }
  });

  it('refuses a commit whose priorities differ from main\'s', async () => {
    const reprioritized = '8'.repeat(40);
    files[reprioritized] = { plugins: { ...CURRENT_PLUGINS, '@roster-lock/untrusted-lua': { version: '1.1.0', priority: 5 } } };
    try {
      await expect(fetchPinnedManifest(reprioritized, { repoUrl })).rejects.toThrow(/out of date with main \(priorities/);
    } finally {
      delete files[reprioritized];
    }
  });

  it('refuses the pin when main has never been reachable, since it can\'t be checked', async () => {
    const saved = files.main;
    delete files.main;
    try {
      await expect(fetchPinnedManifest(COMMIT, { repoUrl })).rejects.toThrow(/Couldn't fetch the plugin manifest on main/);
    } finally {
      files.main = saved;
    }
  });

  it('falls back to the last copy of main, with a warning, when main stops being reachable', async () => {
    await fetchPinnedManifest(COMMIT, { repoUrl });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const saved = files.main;
    delete files.main;
    try {
      const manifest = await fetchPinnedManifest(COMMIT, { repoUrl, mainCacheMs: 0 });
      expect(manifest.plugins).toEqual(CURRENT_PLUGINS);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/using the copy from/));
    } finally {
      files.main = saved;
      warn.mockRestore();
    }
  });

  it('fails when the commit has no manifest', async () => {
    await expect(fetchPinnedManifest('d'.repeat(40), { repoUrl })).rejects.toThrow(/404/);
  });
});

describe('comparePluginsToManifest', () => {
  const manifest = { plugins: { '@roster-lock/a': { version: '1.1.0' }, '@roster-lock/b': { version: '2.0.0' }, '@roster-lock/c': { version: '1.0.0' } } };

  it('reports missing, older and newer installs - only an exact match counts', () => {
    const installed = [
      { package: '@roster-lock/a', version: '1.0.0' },
      { package: '@roster-lock/b', version: '2.1.0' },
      { package: '@roster-lock/other', version: '9.9.9' },
    ];
    expect(comparePluginsToManifest(installed, manifest)).toEqual([
      { package: '@roster-lock/a', installedVersion: '1.0.0', pinnedVersion: '1.1.0' },
      { package: '@roster-lock/b', installedVersion: '2.1.0', pinnedVersion: '2.0.0' },
      { package: '@roster-lock/c', installedVersion: null, pinnedVersion: '1.0.0' },
    ]);
  });

  it('is empty when everything matches', () => {
    expect(comparePluginsToManifest([{ package: '@roster-lock/a', version: '1.1.0' }], { plugins: { '@roster-lock/a': { version: '1.1.0' } } })).toEqual([]);
  });
});

describe('syncPluginsToPinnedManifest', () => {
  it('installs every mismatched plugin at its exact pinned version, including downgrades', async () => {
    const pluginDir = await mkdtemp(join(tmpdir(), 'pinned-sync-'));
    try {
      await writeFile(join(pluginDir, 'plugins.json'), JSON.stringify({ plugins: [
        { package: '@roster-lock/a', version: '1.1.0', type: 'dl-protocol', priority: 0 },
        { package: '@roster-lock/b', version: '2.1.0', type: 'dl-protocol', priority: 0 },
      ] }));
      const installs: Array<string> = [];
      const result = await syncPluginsToPinnedManifest(pluginDir, {
        plugins: { '@roster-lock/a': { version: '1.1.0' }, '@roster-lock/b': { version: '2.0.0' }, '@roster-lock/c': { version: '1.0.0' } },
      }, async (_dir, spec) => { installs.push(spec); });
      expect(installs).toEqual(['@roster-lock/b@2.0.0', '@roster-lock/c@1.0.0']);
      expect(result.installed.map((m) => m.package)).toEqual(['@roster-lock/b', '@roster-lock/c']);
    } finally {
      await rm(pluginDir, { recursive: true, force: true });
    }
  });
});

describe('clearPluginModuleCache', () => {
  it('makes the next import load a reinstalled plugin\'s new code', async () => {
    const pluginDir = await mkdtemp(join(tmpdir(), 'plugin-cache-'));
    try {
      const packageDir = join(pluginDir, 'node_modules', '@roster-lock', 'fake');
      await mkdir(packageDir, { recursive: true });
      const pkg = { name: '@roster-lock/fake', main: 'index.js' } as any;
      await writeFile(join(packageDir, 'index.js'), 'module.exports = { version: 1 };');
      expect((await importPluginModule(pluginDir, '@roster-lock/fake', pkg)).version).toBe(1);

      await writeFile(join(packageDir, 'index.js'), 'module.exports = { version: 2 };');
      expect((await importPluginModule(pluginDir, '@roster-lock/fake', pkg)).version).toBe(1);

      clearPluginModuleCache(pluginDir);
      expect((await importPluginModule(pluginDir, '@roster-lock/fake', pkg)).version).toBe(2);
    } finally {
      await rm(pluginDir, { recursive: true, force: true });
    }
  });
});
