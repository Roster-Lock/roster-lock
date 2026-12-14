import { describe, it, expect } from 'vitest';
import { runTSScript } from '../src/run-script';
import TS_RUNNER from '../src/index';
import json5 from '@roster-lock/untrusted-config-json5';

type Source = { type: 'script', content: string } | { type: 'config', value: unknown };

// A stand-in for plugin-runtime's requireScript. Mirrors its resolution for
// the simple cases here: "./" and a leading "/" are dropped, and an
// extensionless name also matches "<name>.ts". Records every call so tests can
// check the base path the runner passes.
function makeGlobals(sources: Record<string, Source> = {}, requireCalls: Array<{ path: string, fromPath: string }> = []) {
  return {
    randomFloat: () => 0.5,
    randomInt: (min: number) => min,
    shuffleIndexes: (length: number) => Array.from({ length }, (_, i) => i),
    getPieceMeta: (_type: string, id: string) => ({ id }),
    getAvailablePieces: () => [] as string[],
    log: () => {},
    requireScript: (path: string, fromPath: string) => {
      requireCalls.push({ path, fromPath });
      const key = path.replace(/^(\.?\/)+/, '');
      const found = [key, key + '.ts'].find((candidate) => sources[candidate]);
      if (!found) throw new Error(`Module not found: ${key}`);
      return { path: found, ...sources[found] };
    },
  } as any;
}

function run(globals: unknown, script: string, method = 'main', scriptPath = 'main.ts') {
  return runTSScript(globals as any, basicInput, script, method, scriptPath);
}

const basicInput = {
  type: 'piece-user-validation' as const,
  pieceType: 'character',
  userId: 'user1',
  input: [],
};

describe('runTSScript', () => {
  it('declares a runtime version', () => {
    expect(TS_RUNNER.runtimeVersion).toBe(2);
  });

  it('has no Date, so scripts cannot read the host clock or time zone', async () => {
    const result = await run(makeGlobals(), `function main() { return typeof Date; }`);
    expect(result).toBe('undefined');
  });

  it('resolves imports relative to the importing module, including nested ones', async () => {
    const requireCalls: Array<{ path: string, fromPath: string }> = [];
    const globals = makeGlobals({
      'lib/a.ts': { type: 'script', content: `import { b } from "./b.ts"; export const a: number = b + 1;` },
      'lib/b.ts': { type: 'script', content: `export const b: number = 10;` },
    }, requireCalls);
    // The fake drops "./" rather than resolving it, so it needs the full key
    // in the nested import's resolved name - what matters here is fromPath.
    globals.requireScript = ((inner) => (path: string, fromPath: string) => (
      inner(path === './b.ts' ? 'lib/b.ts' : path, fromPath)
    ))(globals.requireScript);
    const script = `
      async function main() {
        const { a } = await import("./lib/a.ts");
        return a;
      }
    `;
    expect(await run(globals, script, 'main', 'scripts/main.ts')).toBe(11);
    expect(requireCalls.filter((c) => c.fromPath !== '')).toEqual([
      { path: './lib/a.ts', fromPath: 'scripts/main.ts' },
      { path: 'lib/b.ts', fromPath: 'lib/a.ts' },
    ]);
  });

  it('counts imported code toward the cycle limit', async () => {
    const globals = makeGlobals({ 'spin.ts': { type: 'script', content: `while (true) {} export {};` } });
    const script = `async function main() { await import("./spin.ts"); return 1; }`;
    await expect(run(globals, script)).rejects.toThrow();
  });

  it('runs a basic script and returns a value', async () => {
    const script = `async function main() { return 42; }`;
    const result = await run(makeGlobals(), script);
    expect(result).toBe(42);
  });

  it('imports a module via dynamic import', async () => {
    const modules = { 'module.ts': { type: 'script' as const, content: `export const value = 99;` } };
    const script = `
      async function main() {
        const { value } = await import("./module");
        return value;
      }
    `;
    const result = await run(makeGlobals(modules), script);
    expect(result).toBe(99);
  });

  it('imports a json5 config file via dynamic import', async () => {
    // json5 allows comments, unlike plain JSON — a real reason to require it over ".json"
    const configSource = `{
      // the piece's base value
      value: 99,
    }`;
    // Parse ahead of time and keep requireScript synchronous — see the note
    // above makeGlobals about QuickJS hanging on the Asyncify suspension path.
    const parsed = await json5.runConfig(configSource);
    const globals = makeGlobals({ 'data.json5': { type: 'config', value: parsed } });
    const script = `
      async function main() {
        const data = await import("./data.json5");
        return data.default.value;
      }
    `;
    const result = await run(globals, script);
    expect(result).toBe(99);
  });

  it('throws when a required module is not found', async () => {
    const script = `
      async function main() {
        const mod = await import("./missing");
        return mod.value;
      }
    `;
    await expect(
      run(makeGlobals(), script)
    ).rejects.toThrow('Module not found: missing');
  });

  it('throws when the initial method is not defined', async () => {
    const script = `async function notMain() { return 1; }`;
    await expect(
      run(makeGlobals(), script)
    ).rejects.toThrow('No main function defined in script');
  });

  it('enforces the cycle limit on infinite loops', async () => {
    const script = `async function main() { while (true) {} }`;
    await expect(
      run(makeGlobals(), script)
    ).rejects.toThrow();
  });

  it('uses our RNG for Math.random', async () => {
    const script = `async function main() { return Math.random(); }`;
    const result = await run(makeGlobals(), script);
    expect(result).toBe(0.5);
  });

  it('completes when main finishes even with unresolved pending background jobs', async () => {
    const script = `
      async function background() {
        await new Promise(() => {}); // never resolves
      }
      async function main() {
        background(); // fire and forget
        return 'done';
      }
    `;
    const result = await run(makeGlobals(), script);
    expect(result).toBe('done');
  });
});
