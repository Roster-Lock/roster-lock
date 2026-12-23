import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

// The Godot binary: $GODOT, ~/.local/bin/godot, or godot on PATH - the
// first that runs. undefined if none does.
export function findGodot(): string | undefined {
  for (const candidate of [process.env.GODOT, join(homedir(), ".local/bin/godot"), "godot"]) {
    if (!candidate) continue;
    try { execFileSync(candidate, ["--version", "--headless"], { stdio: "ignore" }); return candidate; }
    catch { /* next */ }
  }
}
