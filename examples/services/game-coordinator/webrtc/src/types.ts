
import type { RoomWebhookPayload } from "@roster-lock/types";
export type { RoomMachine, RoomWebhookPayload, RoomFailureWebhookPayload } from "@roster-lock/types";
// What this coordinator knows about a room: the relay's webhook body (the
// room's config, minus the coordinator itself), without the timestamp.
export type RoomConfig = Omit<RoomWebhookPayload, "timestamp">;
