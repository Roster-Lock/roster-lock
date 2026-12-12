import { describe, it, expect } from 'vitest';
import { runLuaScript } from '../src/run-script';
import LUA_RUNNER from '../src/index';
import json5 from '@roster-lock/untrusted-config-json5';

type Source = { type: 'script', content: string } | { type: 'config', value: unknown };

// A stand-in for plugin-runtime's requireScript: looks `path` up as written
// (no relative resolution - that's plugin-runtime's job and tested there) and
// records every call, so tests can check the fromPath the runner passes.
function makeGlobals(sources: Record<string, Source> = {}, overrides: Record<string, unknown> = {}) {
  const requireCalls: Array<{ path: string, fromPath: string }> = [];
  const globals = {
    randomFloat: () => 0.5,
    randomInt: (min: number) => min,
    shuffleIndexes: (length: number) => Array.from({ length }, (_, i) => i),
    getPieceMeta: (_type: string, id: string) => ({ id }),
    getAvailablePieces: () => [] as string[],
    log: () => {},
    requireScript: (path: string, fromPath: string) => {
      requireCalls.push({ path, fromPath });
      const source = sources[path];
      if (source === undefined) throw new Error(`Module not found: ${path}`);
      return { path, ...source };
    },
    ...overrides,
  } as any;
  return { globals, requireCalls };
}

const basicInput = {
  type: 'piece-user-validation' as const,
  pieceType: 'character',
  userId: 'user1',
  input: [],
};

function run(globals: unknown, script: string, method = 'main', scriptPath = 'main.lua') {
  return runLuaScript(globals as any, basicInput, script, method, scriptPath);
}

describe('runLuaScript', () => {
  it('runs a basic script and returns a value', async () => {
    const { globals } = makeGlobals();
    expect(await run(globals, `function main() return 42 end`)).toBe(42);
  });

  it('declares a runtime version', () => {
    expect(LUA_RUNNER.runtimeVersion).toBe(2);
  });

  describe('require', () => {
    it('runs a required Lua module and returns its value', async () => {
      const { globals } = makeGlobals({ 'lib/limits.lua': { type: 'script', content: `return { maxPower = 5 }` } });
      const script = `
        local limits = require("lib/limits.lua")
        function main() return limits.maxPower end
      `;
      expect(await run(globals, script)).toBe(5);
    });

    it('passes the requiring script\'s own path as fromPath, including for nested requires', async () => {
      const { globals, requireCalls } = makeGlobals({
        'lib/a.lua': { type: 'script', content: `local b = require("b.lua") return { value = b.value + 1 }` },
        'b.lua': { type: 'script', content: `return { value = 10 }` },
      });
      const script = `
        local a = require("lib/a.lua")
        function main() return a.value end
      `;
      expect(await run(globals, script, 'main', 'scripts/main.lua')).toBe(11);
      expect(requireCalls).toEqual([
        { path: 'lib/a.lua', fromPath: 'scripts/main.lua' },
        { path: 'b.lua', fromPath: 'lib/a.lua' },
      ]);
    });

    it('runs each module once and caches it by resolved path', async () => {
      const { globals } = makeGlobals({
        'counter.lua': { type: 'script', content: `loads = (loads or 0) + 1 return { loads = loads }` },
      });
      const script = `
        local first = require("counter.lua")
        local second = require("counter.lua")
        function main() return { first == second, first.loads } end
      `;
      expect(await run(globals, script)).toEqual([true, 1]);
    });

    it('caches a module that returns nothing as true, like Lua', async () => {
      const { globals } = makeGlobals({ 'side-effect.lua': { type: 'script', content: `sideEffect = "ran"` } });
      const script = `
        local result = require("side-effect.lua")
        function main() return { result, sideEffect } end
      `;
      expect(await run(globals, script)).toEqual([true, 'ran']);
    });

    it('returns a config file\'s parsed value', async () => {
      // json5 allows comments, unlike plain JSON - a real reason to require it over ".json"
      const value = await json5.runConfig(`{
        // the piece's base value
        value: 99,
      }`);
      const { globals } = makeGlobals({ 'data.json5': { type: 'config', value } });
      const script = `
        local data = require("data.json5")
        function main() return data.value end
      `;
      expect(await run(globals, script)).toBe(99);
    });

    it('throws when a required module is not found', async () => {
      const { globals } = makeGlobals();
      const script = `
        local mod = require("./missing.lua")
        function main() return mod.value end
      `;
      await expect(run(globals, script)).rejects.toThrow('Module not found: ./missing.lua');
    });

    it('rejects a circular require', async () => {
      const { globals } = makeGlobals({
        'a.lua': { type: 'script', content: `return require("b.lua")` },
        'b.lua': { type: 'script', content: `return require("a.lua")` },
      });
      await expect(run(globals, `local a = require("a.lua") function main() return a end`))
        .rejects.toThrow(/Circular require: a\.lua/);
    });

    it('counts a required module toward the gas limit', async () => {
      const { globals } = makeGlobals({ 'spin.lua': { type: 'script', content: `while true do end` } });
      await expect(run(globals, `require("spin.lua") function main() return 1 end`))
        .rejects.toThrow('Script gas limit exceeded');
    });

    it('hides the host lookup from scripts', async () => {
      const { globals } = makeGlobals();
      expect(await run(globals, `function main() return { __requireSource == nil, __entryPath == nil } end`))
        .toEqual([true, true]);
    });
  });

  describe('math.random (Lua 5.4 ranges)', () => {
    // randomInt excludes its upper bound; returning max - 1 shows the highest
    // value math.random can produce.
    const top = () => makeGlobals({}, { randomInt: (_min: number, max: number) => max - 1 }).globals;
    const bottom = () => makeGlobals({}, { randomInt: (min: number) => min }).globals;

    it('math.random() is a float from randomFloat', async () => {
      // A fractional result can't leave a script, so check it in Lua.
      expect(await run(bottom(), `function main() return math.random() == 0.5 and math.type(math.random()) end`)).toBe('float');
    });

    it('math.random(m) covers 1..m inclusive', async () => {
      expect(await run(top(), `function main() return { math.random(5), math.random(1) } end`)).toEqual([5, 1]);
      expect(await run(bottom(), `function main() return math.random(5) end`)).toBe(1);
    });

    it('math.random(m, n) covers m..n inclusive, including 0 and negatives', async () => {
      expect(await run(top(), `function main() return { math.random(3, 7), math.random(-5, 0) } end`)).toEqual([7, 0]);
      expect(await run(bottom(), `function main() return math.random(-5, 5) end`)).toBe(-5);
    });

    it('accepts whole floats like Lua does', async () => {
      expect(await run(top(), `function main() return math.random(2.0) end`)).toBe(2);
    });

    it('rejects math.random(0), fractional arguments and empty intervals', async () => {
      await expect(run(top(), `function main() return math.random(0) end`)).rejects.toThrow(/math.random\(0\) is not supported/);
      await expect(run(top(), `function main() return math.random(1.5) end`)).rejects.toThrow(/no integer representation/);
      await expect(run(top(), `function main() return math.random(5, 3) end`)).rejects.toThrow(/interval is empty/);
    });

    it('disables math.randomseed', async () => {
      await expect(run(top(), `function main() math.randomseed(1) return 1 end`)).rejects.toThrow(/randomseed is disabled/);
    });
  });

  it('throws when the initial method is not defined', async () => {
    const { globals } = makeGlobals();
    await expect(run(globals, `function notMain() return 1 end`)).rejects.toThrow('No main function defined in script');
  });

  it('blocks filesystem access (io is nil)', async () => {
    const { globals } = makeGlobals();
    const script = `
      function main()
        if io == nil then return "blocked" end
        return "not blocked"
      end
    `;
    expect(await run(globals, script)).toBe('blocked');
  });

  it('enforces the gas limit on infinite loops', async () => {
    const { globals } = makeGlobals();
    await expect(run(globals, `function main() while true do end end`)).rejects.toThrow();
  });
});
