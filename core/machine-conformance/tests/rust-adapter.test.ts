import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runMachineConformanceSuite } from "../src/index.js";
import { findCargo } from "./rust-toolchain.js";

// Runs the suite against native/rust's conformance adapter. Skipped when no
// Rust toolchain is installed.
const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACE = join(PACKAGE_DIR, "../../native/rust");
const ADAPTER = join(WORKSPACE, "target/release/roster-lock-conformance-adapter");

const cargo = findCargo();
if(cargo){
  // Built here rather than in beforeAll: the suite needs the adapter's path
  // when it registers its tests. Incremental, so cheap after the first run.
  execFileSync(cargo, ["build", "--release", "--bin", "roster-lock-conformance-adapter", "--features", "untrusted-script-ts"], {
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
