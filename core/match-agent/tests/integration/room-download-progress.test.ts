import { describe, it, expect } from "vitest";
import { MessageBridge } from "@roster-lock/utils";
import { ROSTERLOCK_DOWNLOAD_STATE, RosterLockPeerDownloadUpdate } from "@roster-lock/types";
import { bindStepsToBridge } from "../../src/handle-room/version-1/room-handler-bridge/steps";

// The relay's "download-progress" events, as bindStepsToBridge receives them
// and hands them to onDownloadProgress - validated and filtered to the room's
// machines before they reach the client.
describe("room download-progress forwarding", () => {
  function setup() {
    const received: Array<RosterLockPeerDownloadUpdate> = [];
    const bridge = new MessageBridge(() => {});
    const room = bindStepsToBridge({
      bridge,
      // Never reached: the room doesn't get past plugin-check here.
      fileDB: undefined as never,
      pluginRuntime: undefined as never,
      machines: [{ publicKey: "pk-a", playerCount: 1 }, { publicKey: "pk-b", playerCount: 1 }],
      ownMachinePublicKey: "pk-a",
      ownSelections: {},
      lockConfig: undefined as never,
      gameControlledSelections: {},
    }, { onDownloadProgress: (update) => received.push(update) });
    room.catch(() => {});

    const relay = (value: unknown) => bridge.handleMessage({ messageType: "event", path: "download-progress", value } as never);
    const end = () => bridge.handleMessage({ messageType: "event", path: "error", value: "test over" } as never);
    // MessageBridge runs event handlers on a microtask.
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    return { received, relay, end, flush };
  }

  const piece = { pieceType: "character", pieceVersions: { logic: "l1", media: "m1" } };

  it("passes on well-formed updates from machines in the room, publicKey included", async () => {
    const { received, relay, end, flush } = setup();
    relay({ ...piece, type: ROSTERLOCK_DOWNLOAD_STATE.downloadProgress, progress: 40, publicKey: "pk-b" });
    relay({ type: ROSTERLOCK_DOWNLOAD_STATE.downloadAllComplete, publicKey: "pk-a" });
    await flush();
    end();
    expect(received).toEqual([
      { ...piece, type: ROSTERLOCK_DOWNLOAD_STATE.downloadProgress, progress: 40, publicKey: "pk-b" },
      { type: ROSTERLOCK_DOWNLOAD_STATE.downloadAllComplete, publicKey: "pk-a" },
    ]);
  });

  it("drops untagged, malformed, and unknown-machine updates", async () => {
    const { received, relay, end, flush } = setup();
    relay({ ...piece, type: ROSTERLOCK_DOWNLOAD_STATE.downloadProgress, progress: 40 });
    relay({ ...piece, type: ROSTERLOCK_DOWNLOAD_STATE.downloadProgress, progress: "40", publicKey: "pk-b" });
    relay({ type: "not-a-download-state", publicKey: "pk-b" });
    relay({ ...piece, type: ROSTERLOCK_DOWNLOAD_STATE.downloadFinished, publicKey: "pk-stranger" });
    await flush();
    end();
    expect(received).toEqual([]);
  });
});
