import { RosterLockV1Config } from "@roster-lock/types";
import { validateCount } from "../../../../shared/count";
type PieceDefinition = RosterLockV1Config["engine"]["pieceDefinitions"][string];

// A piece definition's count limits how many pieces a "mandatory" type's
// roster lists. Other strategies already have their limits in the selection
// config (how many a player picks), so the field means nothing there and is
// refused rather than silently ignored.
export function validatePieceCount(definition: PieceDefinition){
  if(definition.count === undefined) return;
  if(definition.selectionStrategy !== "mandatory"){
    throw new Error(
      `count is only allowed on "mandatory" piece types, not "${definition.selectionStrategy}"`
    );
  }
  validateCount(definition.count);
}
