// Everything here is imported directly by titled-room (a Cloudflare Worker) as well as by
// match-agent locally and by this plugin's own buildArgs.ts - see the package's "exports" field
// (the "./selection-validation" subpath) and this package's readme. That means NOTHING in this
// file may import anything Node-only (no "node:fs", "node:child_process", "node:crypto", etc),
// nor anything that needs "eval"/"new Function" at runtime (Ajv's schema compilation does -
// confirmed the hard way: titled-room's Worker crashed outright at boot with "Code generation
// from strings disallowed for this context" the moment this file's top-level ajv.compile() call
// actually ran inside workerd). @cfworker/json-schema interprets a schema directly instead of
// compiling it to a function, at the cost of raw validation speed - fine here, since a room's
// gameConfig is a handful of fields checked once per room-create, not a hot loop.
import { Validator } from "@cfworker/json-schema";
import { Count, RosterLockV1Config } from "@roster-lock/types";
import { createShaFromJSON } from "@roster-lock/utils";
import { CHARACTER_PIECE_TYPE, MOTIF_PIECE_TYPE } from "./pieceTypes";
import { gameConfigSchema } from "./engineConfig/gameConfigSchema";
import {
  IkemenGameConfig, IkemenRoomConfig, IkemenTeamMode, SUPPORTED_TEAM_MODES, TEAM_MODE_SELECTION_COUNTS,
  assertSupportedTeamMode, isEngineTeamMode,
} from "./teamMode";

export {
  IkemenGameConfig, IkemenRoomConfig, IkemenTeamMode, SUPPORTED_TEAM_MODES, TEAM_MODE_SELECTION_COUNTS,
  assertSupportedTeamMode,
};

// An Ikemen engine config is expected to publish one selection config per team mode - the room
// everyone joined already agreed on one of those, so the mode follows from it rather than being a
// separate setting that can disagree with how many characters people actually picked. Throws if
// the matched tag is "simul" (assertSupportedTeamMode) - a config that's officially registered for
// an unsupported mode should say so loudly, not fall through to a guess.
export async function resolveOfficialTeamMode(
  rosterConfig: RosterLockV1Config
): Promise<IkemenTeamMode | undefined> {
  const official = rosterConfig.engine.officialSelections;
  if (!official || official.length === 0) return undefined;
  const hash = await createShaFromJSON(rosterConfig.selection);
  const tag = official.find((entry) => entry.hash === hash)?.tag;
  if (tag === undefined || !isEngineTeamMode(tag)) return undefined;
  assertSupportedTeamMode(tag);
  return tag;
}

function describeCount(count: Count): string {
  if (count === "*") return "unlimited";
  if (Array.isArray(count)) return `${count[0]}-${count[1] === "*" ? "unlimited" : count[1]}`;
  return String(count);
}

// Compares what a selection config *declares* it'll ever hand out (rosterConfig.selection's
// validation.count - a fixed number, "*", or a [min, max] range) against what teamMode requires.
// This is a static check on the rule, not on any actual picks - see buildArgs.ts for the dynamic
// per-match check against real picks, which is the only place actual picks exist.
export function validateSelectionCount(teamMode: IkemenTeamMode, count: Count): Array<string> {
  const { min, max } = TEAM_MODE_SELECTION_COUNTS[teamMode];
  const [declaredMin, declaredMax] = Array.isArray(count)
    ? [count[0], count[1] === "*" ? Infinity : count[1]]
    : count === "*" ? [0, Infinity] : [count, count];

  if (declaredMin < min || declaredMax > max) {
    return [
      `"${teamMode}" team mode expects ${min === max ? `exactly ${min}` : `${min}-${max}`} ` +
      `character(s) per side, but this selection config allows ${describeCount(count)}`
    ];
  }
  return [];
}

// engineConfig/gameConfigSchema.ts's JSONSchemaType<IkemenGameConfig> annotation (ajv, type-only - see that
// file's own import) keeps this schema's shape checked against IkemenGameConfig at compile time;
// @cfworker/json-schema's own Schema type is intentionally loose ([key: string]: any), so this
// cast doesn't lose that guarantee, it just isn't the type the interpreter itself declares.
const gameConfigValidator = new Validator(gameConfigSchema as ConstructorParameters<typeof Validator>[0]);

// A JSON Schema's properties' `default`s - what a lock with no gameConfig of its own runs with.
export function gameConfigDefaults(schema: unknown): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  if (typeof schema !== "object" || schema === null) return values;
  const properties = (schema as { properties?: unknown }).properties;
  if (typeof properties !== "object" || properties === null) return values;
  for (const [name, property] of Object.entries(properties)) {
    if (typeof property === "object" && property !== null && "default" in property) {
      values[name] = (property as { default: unknown }).default;
    }
  }
  return values;
}

// The settings every match on this roster runs with: the lock's gameConfig (authoritative - the
// roster author's call, not a room's), exactly as written - nothing is filled in, so a required
// setting the lock leaves out is reported rather than quietly taken from this plugin. Only a lock
// with no gameConfig at all gets this plugin's schema defaults. Not validated here - see
// validateGameConfig for the reporting version, and buildArgs.ts for the throwing one.
export function resolveGameConfig(rosterConfig: RosterLockV1Config): IkemenGameConfig {
  return (rosterConfig.gameConfig ?? gameConfigDefaults(gameConfigSchema)) as unknown as IkemenGameConfig;
}

// Where a setting lives in the lock, for error messages.
function settingPath(name?: string): string {
  return name ? `gameConfig.${name}` : "gameConfig";
}

// Problems with the lock's gameConfig, checked against this plugin's own schema - never the lock's
// engine.gameConfigSchema, which is only there for editors and is only as trustworthy as whoever
// wrote the lock.
export function validateLockGameConfig(rosterConfig: RosterLockV1Config): Array<string> {
  const problems: Array<string> = [];
  const { valid, errors } = gameConfigValidator.validate(resolveGameConfig(rosterConfig));
  if (!valid) {
    // @cfworker/json-schema reports a "properties" keyword error at the parent location
    // ("Property "roundTime" does not match schema.") *alongside* the specific leaf error it
    // wraps ("roundTime": type mismatch) - both real OutputUnits, not a single composite one like
    // ajv's default output. gameConfigSchema is flat (no nested allOf/anyOf), so every violation
    // in practice has exactly one of these wrapper entries per leaf failure; dropping the wrapper
    // keeps the reported message specific instead of doubling up on every schema problem.
    // additionalProperties: false is the other way round - the wrapper ("Property "x" does not
    // match additional properties schema.") is the readable one, and the leaf under it is just
    // "False boolean schema."
    for (const error of errors) {
      if (error.keyword === "properties") continue;
      if (error.keyword === "false") continue;
      const name = error.instanceLocation.replace(/^#\/?/, "").split("/")[0];
      if (error.keyword === "required") {
        const missing = /"([^"]+)"/.exec(error.error)?.[1];
        problems.push(`${settingPath(missing)}: required, but the lock doesn't set it`);
      } else if (error.keyword === "additionalProperties") {
        const extra = /"([^"]+)"/.exec(error.error)?.[1];
        problems.push(`${settingPath(extra)}: ikemen-go has no "${extra}" setting`);
      } else {
        problems.push(`${settingPath(name)}: ${error.error}`);
      }
    }
  }
  return problems;
}

// A match runs one motif, so a roster gets at most one. Zero (or no motif roster at all) means
// whatever motif the Ikemen install itself is configured with.
export function validateMotifCount(rosterConfig: RosterLockV1Config): Array<string> {
  const motifs = rosterConfig.rosters[MOTIF_PIECE_TYPE] ?? [];
  if (motifs.length <= 1) return [];
  return [
    `ikemen-go runs one motif per match, but this roster lists ${motifs.length} ` +
    `(${motifs.map((piece) => piece.id).join(", ")})`
  ];
}

export function teamModeMismatch(teamMode: IkemenTeamMode, officialTeamMode: IkemenTeamMode): string {
  return (
    `${settingPath("teamMode")} is "${teamMode}", but this roster's selection config is ` +
    `registered in engine.officialSelections as "${officialTeamMode}"`
  );
}

// Reports every problem with a proposed room before it's even created: the room's own gameConfig
// (which must be empty - the lock's gameConfig decides everything), the lock's
// gameConfig against this plugin's schema, the motif count, the lock's teamMode
// against the selection config's official tag, and the selection count for that mode. Never
// throws - this is a "report problems" call for a client or matchmaker to render, not a hard-fail
// one (see buildArgs.ts for the throwing equivalent used at match-start).
export async function validateGameConfig(
  roomConfig: unknown, rosterConfig: RosterLockV1Config
): Promise<Array<string>> {
  const problems: Array<string> = [];

  if (roomConfig !== undefined && roomConfig !== null) {
    if (typeof roomConfig !== "object" || Array.isArray(roomConfig)) {
      problems.push("gameConfig must be an object");
    } else if (Object.keys(roomConfig).length > 0) {
      problems.push(
        "ikemen-go takes its match settings from the roster lock's gameConfig; " +
        `a room can't set them (got ${Object.keys(roomConfig).join(", ")})`
      );
    }
  }

  problems.push(...validateMotifCount(rosterConfig));

  // An unsupported-but-real mode ("simul") gets its specific reason instead of the schema's
  // generic enum error; anything else wrong with teamMode is left to the schema check.
  const { teamMode } = resolveGameConfig(rosterConfig);
  const teamModeValid = (SUPPORTED_TEAM_MODES as readonly string[]).includes(teamMode);
  if (!teamModeValid && typeof teamMode === "string" && isEngineTeamMode(teamMode)) {
    try { assertSupportedTeamMode(teamMode); } catch (e) { problems.push((e as Error).message); }
    problems.push(...validateLockGameConfig(rosterConfig).filter((p) => !p.includes(".teamMode")));
  } else {
    problems.push(...validateLockGameConfig(rosterConfig));
  }

  let officialTeamMode: IkemenTeamMode | undefined;
  try {
    officialTeamMode = await resolveOfficialTeamMode(rosterConfig);
  } catch (e) {
    problems.push((e as Error).message);
  }
  // Nothing more to say about a team mode that's already been reported as wrong.
  if (!teamModeValid) return dedupe(problems);

  if (officialTeamMode !== undefined && officialTeamMode !== teamMode) {
    problems.push(teamModeMismatch(teamMode, officialTeamMode));
  }

  const characterSelection = rosterConfig.selection.piece[CHARACTER_PIECE_TYPE];
  if (characterSelection?.type === "normal") {
    problems.push(...validateSelectionCount(teamMode, characterSelection.validation.count));
  }

  return dedupe(problems);
}

// The "simul" reason can come from both the lock's teamMode and the selection config's tag.
function dedupe(problems: Array<string>): Array<string> {
  return [...new Set(problems)];
}
