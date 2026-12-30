import { describe, it, expect, afterEach } from 'vitest';
import type { RosterLockV1Config } from '@roster-lock/types';
import { computeScriptUsage } from '@roster-lock/shared';

import { traceScriptImports, scanImportCalls } from '../src/run-untrusted';
import { createFixturePluginDir } from './helpers/plugin-dir';

const statuses = (usage: ReturnType<typeof computeScriptUsage>) => (
  Object.fromEntries(Object.entries(usage).map(([path, { status }]) => [path, status]))
);

const UNTRUSTED_PLUGINS = [
  '@roster-lock/untrusted-ts',
  '@roster-lock/untrusted-lua',
  '@roster-lock/untrusted-config-json',
];

function makeConfig(
  scriptDictionary: RosterLockV1Config['selection']['scriptDictionary'],
  globalValidation: RosterLockV1Config['selection']['globalValidation'] = [],
): RosterLockV1Config {
  return {
    configIdentity: { namespace: 'roster-lock', purpose: 'lock', version: 1 },
    author: 'test',
    title: 'Test Config',
    version: '1.0.0',
    engine: { name: 'test-engine', version: '1.0.0', pieceDefinitions: {} },
    rosters: {},
    selection: { piece: {}, globalValidation, scriptDictionary },
    pieceMeta: {},
  };
}

describe('scanImportCalls', () => {
  it('finds literal import()/require paths and flags computed ones', () => {
    expect(scanImportCalls(`const a = await import("./a.ts"); import b from "./b.ts";`))
      .toEqual({ literal: ['./a.ts'], dynamic: false });
    expect(scanImportCalls(`local x = require "lib/x" local y = require('lib/y')`))
      .toEqual({ literal: ['lib/x', 'lib/y'], dynamic: false });
    expect(scanImportCalls(`require(name)`).dynamic).toBe(true);
    expect(scanImportCalls(`import("./" + name)`).dynamic).toBe(true);
    expect(scanImportCalls('import(`./${name}`)').dynamic).toBe(true);
    // Not calls at all.
    expect(scanImportCalls(`const required = true; -- we require this`))
      .toEqual({ literal: [], dynamic: false });
  });
});

describe('traceScriptImports', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it('records static, lazy and nested imports per script', async () => {
    const fixture = await createFixturePluginDir(UNTRUSTED_PLUGINS);
    cleanups.push(fixture.cleanup);

    const config = makeConfig({
      'main.ts': { content: `
        import { helper } from "./lib/helper";
        async function main(){ const lazy = await import("./lib/lazy.ts"); return helper + lazy.default; }
      ` },
      'lib/helper.ts': { content: `import values from "../data/values.json"; export const helper = values.base;` },
      'lib/lazy.ts': { content: `export default 1;` },
      'data/values.json': { content: `{ "base": 41 }` },
      'main.lua': { content: `local limits = require("lib/limits") function main() local later = require "lib/later" return limits.max end` },
      'lib/limits.lua': { content: `return { max = 1 }` },
      'lib/later.lua': { content: `return {}` },
      'old.ts': { content: `export const unused = 1;` },
    }, [{ src: 'main.ts' }, { src: 'main.lua' }]);

    const graph = await traceScriptImports(fixture.pluginDir, config);
    expect(graph['main.ts']).toEqual({ imports: ['lib/helper.ts', 'lib/lazy.ts'], dynamic: false });
    expect(graph['lib/helper.ts']).toEqual({ imports: ['data/values.json'], dynamic: false });
    expect(graph['main.lua']).toEqual({ imports: ['lib/later.lua', 'lib/limits.lua'], dynamic: false });
    expect(graph['data/values.json']).toEqual({ imports: [], dynamic: false });

    expect(statuses(computeScriptUsage(config.selection, graph))).toEqual({
      'main.ts': 'used',
      'lib/helper.ts': 'used',
      'lib/lazy.ts': 'used',
      'data/values.json': 'used',
      'main.lua': 'used',
      'lib/limits.lua': 'used',
      'lib/later.lua': 'used',
      'old.ts': 'unused',
    });
  });

  it('marks a computed require dynamic and a script that fails to load as errored', async () => {
    const fixture = await createFixturePluginDir(UNTRUSTED_PLUGINS);
    cleanups.push(fixture.cleanup);

    const config = makeConfig({
      'dyn.lua': { content: `function main(name) return require(name) end` },
      'broken.lua': { content: `local m = require("missing") function main() end` },
      'old.lua': { content: `return {}` },
    }, [{ src: 'dyn.lua' }]);

    const graph = await traceScriptImports(fixture.pluginDir, config);
    expect(graph['dyn.lua']).toEqual({ imports: [], dynamic: true });
    expect(graph['broken.lua'].error).toMatch(/missing/);
    expect(computeScriptUsage(config.selection, graph)['old.lua'].status).toBe('unknown');
  });
});
