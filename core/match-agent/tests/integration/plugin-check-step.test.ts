import { describe, it, expect } from "vitest";
import { MessageBridge } from "@roster-lock/utils";
import { bindStepsToBridge } from "../../src/handle-room/version-1/room-handler-bridge/steps";

// The room's first step (docs/v2/room-protocol-v1.md section 5.0), driven
// straight through bindStepsToBridge's bridge as the relay would.
describe("plugin-check step", () => {
  function setup(checkPlugins?: (commit: string | null) => Promise<void>) {
    const responses: Array<{ id: string, valueType: string, value: unknown }> = [];
    const states: Array<string> = [];
    const bridge = new MessageBridge((message: any) => {
      if (message.messageType === "response") responses.push(message);
    });
    const room = bindStepsToBridge({
      bridge,
      fileDB: undefined as never,
      pluginRuntime: undefined as never,
      machines: [{ publicKey: "pk-a", playerCount: 1 }, { publicKey: "pk-b", playerCount: 1 }],
      ownMachinePublicKey: "pk-a",
      ownSelections: { 0: {} },
      lockConfig: undefined as never,
      gameControlledSelections: {},
      checkPlugins,
    }, { onState: (state) => states.push(state) });
    room.catch(() => {});

    let nextId = 1;
    const request = async (path: string, value: unknown) => {
      const id = `r${nextId++}`;
      await bridge.handleMessage({ messageType: "request", id, path, value } as never);
      for (let i = 0; i < 20 && !responses.some((r) => r.id === id); i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return responses.find((r) => r.id === id);
    };
    const end = () => bridge.handleMessage({ messageType: "event", path: "error", value: "test over" } as never);
    return { request, states, end };
  }

  it("hands the room's commit to checkPlugins, then moves on to user-selection", async () => {
    const seen: Array<string | null> = [];
    const { request, states, end } = setup(async (commit) => { seen.push(commit); });
    const commit = "1".repeat(40);
    expect(await request("plugin-check", { pluginManifestCommit: commit })).toMatchObject({ valueType: "result", value: "ok" });
    expect(seen).toEqual([commit]);
    expect(states).toEqual(["user-selection"]);
    expect((await request("user-selection", {}))?.valueType).toBe("result");
    end();
  });

  it("answers with checkPlugins' error, so the relay fails the room with it", async () => {
    const { request, states, end } = setup(async () => { throw new Error("Plugins out of date: x"); });
    expect(await request("plugin-check", { pluginManifestCommit: null })).toMatchObject({
      valueType: "error", value: "Plugins out of date: x",
    });
    expect(states).toEqual([]);
    end();
  });

  it("refuses a malformed value and a repeat", async () => {
    const { request, end } = setup();
    expect((await request("plugin-check", {}))?.valueType).toBe("error");
    expect((await request("plugin-check", { pluginManifestCommit: null }))?.valueType).toBe("result");
    expect((await request("plugin-check", { pluginManifestCommit: null }))?.valueType).toBe("error");
    end();
  });

  it("lets a relay skip plugin-check, but not run it after user-selection", async () => {
    const { request, end } = setup();
    expect((await request("user-selection", {}))?.valueType).toBe("result");
    expect((await request("plugin-check", { pluginManifestCommit: null }))?.valueType).toBe("error");
    end();
  });
});
