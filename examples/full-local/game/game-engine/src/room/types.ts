import { ISimpleEventEmitter } from "../utils/SimpleEvent";
export interface Room {
  userIds: Array<string>
  onAction: ISimpleEventEmitter<[userId: string, actionType: string, body: any]>
  broadcastAction(actionType: string, body: any): void
  // Fired when the transport loses a user (their data channel closed, their tab
  // went away). Optional: the Game also learns about leaves through an explicit
  // "player-left" action, so a Room that can't detect disconnects still works for
  // players who leave on purpose.
  onUserLeave?: ISimpleEventEmitter<[userId: string]>
  // Fired when the room can't carry on (transport error, broken relay). Unlike a
  // leave, nobody wins: the game loop throws with this reason.
  onRoomInvalid?: ISimpleEventEmitter<[reason: string]>
}
