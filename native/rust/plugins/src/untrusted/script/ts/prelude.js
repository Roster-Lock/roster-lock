// Roster Lock TS/JS script runner prelude, runtime version 1.
//
// Runs as a global script before the lock's script, in a context built
// without Date, performance or WeakRef/FinalizationRegistry (see mod.rs).
// The host puts its functions on globalThis.__rl and the inputs on
// __rl.input (JSON); this removes __rl, installs the script globals, and
// leaves globalThis.__rl_finish, which the host takes (and deletes) before
// the script runs and later uses to turn the result into JSON.
//
// JSON.parse/stringify are captured here, before the script runs, so a
// script that replaces them can't change how inputs or results convert.
(function () {
  "use strict";
  const host = globalThis.__rl;
  delete globalThis.__rl;
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const define = (name, value) => Object.defineProperty(globalThis, name, {
    value, writable: true, configurable: true, enumerable: false,
  });

  define("log", (...args) => host.log(args.map((arg) => {
    if (typeof arg === "string") return arg;
    try { return stringify(arg); } catch (e) { return String(arg); }
  }).join(" ")));
  define("randomFloat", () => host.randomFloat());
  define("randomInt", (min, max) => host.randomInt(min, max));
  define("shuffleIndexes", (length) => parse(host.shuffleIndexes(length)));
  define("getPieceMeta", (pieceType, pieceId) => parse(host.pieceMeta(String(pieceType), String(pieceId))));
  define("getAvailablePieces", (pieceType) => parse(host.availablePieces(String(pieceType))));
  // The same as the TS runner: scripts that reach for Math.random get the
  // shared PRNG.
  Math.random = globalThis.randomFloat;

  const input = parse(host.input);
  define("scriptPurpose", input.type);
  if (input.type === "piece-user-validation") {
    define("pieceType", input.pieceType);
    define("selection", input.input);
  } else if (input.type === "piece-merge") {
    define("pieceType", input.pieceType);
    define("users", input.users);
    define("selection", input.input);
  } else if (input.type === "global-validation") {
    define("pieceTypes", input.pieceTypes);
    define("users", input.users);
    define("selection", input.input);
  } else {
    throw new Error("Unknown Input Type");
  }

  // undefined (no return value) becomes null, as in the Lua runner.
  define("__rl_finish", (value) => {
    const text = stringify(value);
    return text === undefined ? "null" : text;
  });
})();
