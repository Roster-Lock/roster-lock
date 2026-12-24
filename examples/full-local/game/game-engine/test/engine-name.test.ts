import * as fs from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { ENGINE_NAME } from "../src";

describe("ENGINE_NAME", () => {
  it("matches the example roster config's engine", () => {
    const configPath = path.resolve(__dirname, "../../../simple-game.roster-lock.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(ENGINE_NAME).toBe(config.engine.name);
  });
});
