import { describe, it, expect } from 'vitest';
import { runLuaScript } from '../src/run-script';
import { RUNNER_LUA } from '../src/runner-lua/index.generated';

import { readRunner, readRunnerPart, partConstName, RUNNER_PARTS } from '../scripts/sync-runner.mjs';

const globals = {
  randomFloat: () => 0.5,
  randomInt: (min: number) => min,
  shuffleIndexes: (length: number, start: number) => Array.from({ length }, (_, i) => i + start),
  getPieceMeta: () => ({}),
  getAvailablePieces: () => [] as string[],
  log: () => {},
  requireScript: () => { throw new Error('no modules'); },
} as any;
const input = { type: 'global-validation' as const, pieceTypes: [], users: [], input: {} };
const run = (script: string) => runLuaScript(globals, input, script, 'main', 'main.lua');

describe('shared runtime', () => {
  it('embeds exactly native/shared/lua/runner/*.lua (run `pnpm run sync-runner` after editing them)', () => {
    expect(RUNNER_LUA).toBe(readRunner());
  });

  it.each(RUNNER_PARTS)('embeds %s exactly', async (part) => {
    const generated = await import(`../src/runner-lua/${part.replace(/\.lua$/, '.generated')}`);
    expect(generated[partConstName(part)]).toBe(readRunnerPart(part));
  });
});

describe('predictable iteration', () => {
  it('pairs visits numbers ascending, then strings by byte, then false before true', async () => {
    const script = `function main()
      local t = { z = 1, a = 2, ["b2:0"] = 3, ["a1:0"] = 4, [10] = 5, [2] = 6, [true] = 7, [false] = 8, B = 9 }
      local order = {}
      for k in pairs(t) do order[#order + 1] = tostring(k) end
      return table.concat(order, ",")
    end`;
    expect(await run(script)).toBe('2,10,B,a,a1:0,b2:0,z,false,true');
  });

  it('next walks the same order', async () => {
    const script = `function main()
      local t = { c = 1, a = 2, b = 3 }
      local order, k = {}, next(t)
      while k ~= nil do order[#order + 1] = k k = next(t, k) end
      return table.concat(order, ",")
    end`;
    expect(await run(script)).toBe('a,b,c');
  });

  it('gives the same order on every run', async () => {
    const script = `function main()
      local t = {}
      for _, k in ipairs({ "h8:0", "e5:0", "a1:0", "c3:0", "g7:0", "b2:0", "f6:0", "d4:0" }) do t[k] = true end
      local order = {}
      for k in pairs(t) do order[#order + 1] = k end
      return table.concat(order, ",")
    end`;
    const results = new Set<unknown>();
    for (let i = 0; i < 10; i++) results.add(await run(script));
    expect(Array.from(results)).toEqual(['a1:0,b2:0,c3:0,d4:0,e5:0,f6:0,g7:0,h8:0']);
  });

  it('skips entries removed during the loop, as Lua does', async () => {
    const script = `function main()
      local t = { a = 1, b = 2, c = 3 }
      local seen = {}
      for k in pairs(t) do seen[#seen + 1] = k if k == "a" then t.b = nil end end
      return table.concat(seen, ",")
    end`;
    expect(await run(script)).toBe('a,c');
  });

  it('refuses to order table keys rather than pick an arbitrary order', async () => {
    // Two table keys have no order to sort by (one key needs no ordering).
    await expect(run(`function main() for k in pairs({ [{}] = 1, [{}] = 2 }) do end return 1 end`)).rejects.toThrow(/predictable order/);
  });
});

describe('sandbox', () => {
  it('hides addresses and host details', async () => {
    expect(await run(`function main() return { tostring({}), tostring(print), collectgarbage == nil, package == nil, os == nil, io == nil, debug == nil } end`))
      .toEqual(['table', 'function', true, true, true, true, true]);
  });

  it('only loads text chunks', async () => {
    expect(await run(`function main() local f = load("return 1 + 1") return f() end`)).toBe(2);
    await expect(run(`function main() local f, err = load(string.dump(function() return 1 end)) return err end`))
      .resolves.toMatch(/attempt to load a binary chunk/);
  });

  it("can't catch the gas error and keep running", async () => {
    const script = `function main()
      local caught = 0
      while true do
        pcall(function() while true do end end)
        caught = caught + 1
      end
    end`;
    await expect(run(script)).rejects.toThrow('Script gas limit exceeded');
  });

  it("can't escape the gas limit by replacing functions the runner uses", async () => {
    // The runner's uncounted work (decoding, encoding, sorting keys) must
    // never call script code.
    const spin = 'function() while true do end end';
    for (const setup of [`string.find = ${spin}`, `string.sub = ${spin}`, `string.format = ${spin}`, `ipairs = ${spin}`, `tonumber = ${spin}`, `table.sort = ${spin}`]) {
      const script = `function main() ${setup} local t = {} for k in pairs({ b = 1, a = 2 }) do t[#t+1] = k end return { getPieceMeta('x', 'y'), t, 1 } end`;
      await expect(run(script), setup).resolves.toEqual([{}, ['a', 'b'], 1]);
    }
  });

  it('rejects fractional numbers in results, keeps whole floats as integers', async () => {
    expect(await run(`function main() return 2.0 end`)).toBe(2);
    await expect(run(`function main() return 1.5 end`)).rejects.toThrow(/Non-integer number/);
  });
});
