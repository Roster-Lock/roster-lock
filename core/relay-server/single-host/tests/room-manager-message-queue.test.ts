import { describe, it, expect } from "vitest";
import { InMemoryMessageQueue } from "../src/message-queue/versions/memory";
import { RoomManager_MessageQueue } from "../src/room/versions/message-queue";

// Rooms that are gone (failed, completed, or never created) have no
// controller to answer - these used to wait forever, so a machine connecting
// to one hung until its own 30s heartbeat gave up.
describe("RoomManager_MessageQueue with no controller for the room", () => {
  it("treats the room as missing instead of waiting forever", async () => {
    const manager = new RoomManager_MessageQueue(undefined as never, new InMemoryMessageQueue(), "server-1");
    const started = Date.now();
    expect(await manager.getConfig("no-such-room")).toBeNull();
    expect(await manager.connectMachine("no-such-room", { machineId: "m" } as never, undefined as never)).toBe(false);
    expect(Date.now() - started).toBeLessThan(12_000);
  }, 15_000);
});
