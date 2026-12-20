// pnpm play [NAME] [--fresh] [game options...]: runs the game with its
// pieces folder at examples/godot/local-pieces/NAME (default "default"),
// which git ignores - so downloads land somewhere you can see and delete.
// Give each window its own NAME to play as two machines with separate
// downloads (`pnpm play a`, `pnpm play b`); the same NAME shares a folder.
//   --fresh   deletes that folder first
// Anything else is passed to the game (see game/scripts/game.gd), e.g.
// `pnpm play a --name=Alice`.
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { findGodot } from "./godot.js";
import { EXAMPLE_DIR, GAME_DIR } from "./paths.js";

const args = process.argv.slice(2).filter((arg) => arg !== "--");
const name = args[0] && !args[0].startsWith("-") ? args.shift()! : "default";
if (!/^[\w.-]+$/.test(name) || name === "." || name === "..") {
  console.error(`"${name}" isn't a folder name`);
  process.exit(1);
}
const fresh = args.includes("--fresh");
const gameArgs = args.filter((arg) => arg !== "--fresh");

const godot = findGodot();
if (!godot) {
  console.error("Couldn't find Godot: set GODOT=/path/to/godot");
  process.exit(1);
}

const piecesFolder = join(EXAMPLE_DIR, "local-pieces", name);
if (fresh) {
  rmSync(piecesFolder, { recursive: true, force: true });
  console.log(`Deleted ${piecesFolder}`);
}
console.log(`Pieces folder: ${piecesFolder}`);

const game = spawn(godot, ["--path", GAME_DIR, "--", `--pieces=${piecesFolder}`, ...gameArgs], { stdio: "inherit" });
game.on("exit", (code) => process.exit(code ?? 0));
