import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runMachineConformanceSuite } from "../src/index.js";

// Runs the suite against native/rust's conformance adapter. Skipped when no
// Rust toolchain is installed. rustup installs into ~/.cargo/bin, which
// isn't always on PATH (e.g. editor-launched shells).
const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACE = join(PACKAGE_DIR, "../../native/rust");
const ADAPTER = join(WORKSPACE, "target/release/roster-lock-conformance-adapter");

function findCargo(): string | null {
  for(const candidate of ["cargo", join(homedir(), ".cargo/bin/cargo")]){
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore" });
      return candidate;
    }catch{ /* not this one */ }
  }
  return null;
}

const cargo = findCargo();
if(cargo){
  // Built here rather than in beforeAll: the suite needs the adapter's path
  // when it registers its tests. Incremental, so cheap after the first run.
  execFileSync(cargo, ["build", "--release", "--bin", "roster-lock-conformance-adapter"], {
    cwd: WORKSPACE, stdio: ["ignore", "ignore", "inherit"],
  });
}

if(cargo && existsSync(ADAPTER)){
  runMachineConformanceSuite({ command: ADAPTER, args: [] }, { describe, it, expect, beforeAll, afterAll });
} else {
  describe.skip("machine conformance (rust): no Rust toolchain found", () => {
    it("needs cargo", () => {});
  });
}
