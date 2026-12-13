
export interface RoomMachine {
  machineId: string;
  publicKey: string;
  displayName: string;
  playerCount: number;
}

export type CreateRoomBody = {
  rosterConfig: any;

  rosterConfigHash: string;
  machines: RoomMachine[];
  // The game coordinator this matchmaker delegates to - the relay doesn't
  // register coordinators, it trusts the one a registered matchmaker names.
  coordinator: {
    successWebhookUrl: string;
    failureWebhookUrl?: string;
    // Per-room, derived from the api key shared with the coordinator.
    webhookKey: string;
    webhookKeyNonce: string;
  };

  publicKey: string;
  signature: string;
};
