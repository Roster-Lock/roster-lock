import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

// rustup installs into ~/.cargo/bin, which isn't always on PATH (e.g.
// editor-launched shells).
export function findCargo(): string | null {
  for(const candidate of ["cargo", join(homedir(), ".cargo/bin/cargo")]){
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore" });
      return candidate;
    }catch{ /* not this one */ }
  }
  return null;
}
