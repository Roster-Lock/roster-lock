import { RosterLockV1Config } from "@roster-lock/types";

export * from "./id";
export * from "./downloadable-source";
export * from "./human";
export * from "./path-variables";
export * from "./required-pieces";
export * from "./utils";
export * from "./version";

import { validateVersions, validateVersionUniqueness } from "./version";
import { validateHumanInfo } from "./human";
import {
  validateDownloadableSourceList,
} from "./downloadable-source";
import {
  validateAllExpectedPathVariableNamesSet,
  validatePathVariableNameIsExpected,
  validatePathVariableValue,
} from "./path-variables";
import {
  validateAllExpectedRequiredPieceTypesSet,
  validateRequiredPieceType,
  validateRequiredPieceValue,
} from "./required-pieces";
import { validatePieceId, validatePieceIdUniqueness } from "./id";
export function validateRosterLockPieces(
  config: RosterLockV1Config
){
  const { engine, rosters } = config;
  validateAllEnginePiecesDefined(rosters, engine);
  for(const [pieceType, pieceList] of Object.entries(rosters)){
    for(let i = 0; i < pieceList.length; i++){
      const piece = pieceList[i];
      validatePieceInEngine(pieceType, engine);
      const pieceConfig = engine.pieceDefinitions[pieceType];
      if(i === 0) validateRosterPieceCount(pieceType, pieceList, pieceConfig);

      validatePieceId(piece.id);
      validatePieceIdUniqueness(piece.id, i, pieceList);

      validateVersions(piece.version);
      validateVersionUniqueness(piece.version, i, pieceList);

      validateHumanInfo(piece.humanInfo);
      // Download Sources
      validateDownloadableSourceList(piece.downloadSources);

      // Path Variables
      validateAllExpectedPathVariableNamesSet(piece.pathVariables, pieceConfig);
      for(const [variableName, variableValue] of Object.entries(piece.pathVariables)){
        validatePathVariableNameIsExpected(variableName, pieceConfig);
        validatePathVariableValue(variableValue);
      }

      // Required Pieces
      validateAllExpectedRequiredPieceTypesSet(piece.requiredPieces, pieceConfig);
      for(const [requiredPieceType, requiredPiece] of Object.entries(piece.requiredPieces)){
        validateRequiredPieceType(requiredPieceType, config);
        for(const pieceSha of requiredPiece.expected){
          validateRequiredPieceValue(requiredPieceType, pieceSha, rosters[requiredPieceType]);
        }
      }
    }
  }
}

export function validateAllEnginePiecesDefined(
  rosters: RosterLockV1Config["rosters"], engine: RosterLockV1Config["engine"]
){
  for(const pieceType of Object.keys(engine.pieceDefinitions)){
    if(!(pieceType in rosters)){
      throw new Error(`Piece type ${pieceType} is defined in engine but not in roster`);
    }
  }
}

export function validatePieceInEngine(
  pieceType: string, engine: RosterLockV1Config["engine"]
){
  if(!(pieceType in engine.pieceDefinitions)){
    throw new Error(`Piece type ${pieceType} is not defined in engine`);
  }
}

// A "mandatory" piece type's count (see the engine's pieceDefinitions) -
// every player downloads every piece on such a roster, so this is the only
// place its size is limited.
export function validateRosterPieceCount(
  pieceType: string,
  pieceList: RosterLockV1Config["rosters"][string],
  definition: RosterLockV1Config["engine"]["pieceDefinitions"][string],
){
  const count = definition.count;
  if(count === undefined || count === "*") return;
  const [min, max] = Array.isArray(count) ? count : [count, count];
  const actual = pieceList.length;
  if(actual >= min && (max === "*" || actual <= max)) return;
  const expected = (
    min === max ? `exactly ${min}` :
    max === "*" ? `at least ${min}` :
    `${min} to ${max}`
  );
  throw new Error(`Roster for ${pieceType} lists ${actual} pieces, but the engine expects ${expected}`);
}
