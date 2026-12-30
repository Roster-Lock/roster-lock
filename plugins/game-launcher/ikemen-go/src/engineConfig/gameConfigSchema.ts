import { JSONSchemaType } from "ajv";
import { IkemenGameConfig, IkemenRoomConfig, SUPPORTED_TEAM_MODES } from "../teamMode";

// Split out of src/index.ts so ../selectionValidation.ts's validateGameConfig can compile and run this
// same schema (ajv) rather than a second, hand-maintained description of the same shape. Imports
// from ../teamMode rather than ../selectionValidation specifically to avoid a cycle:
// ../selectionValidation.ts itself imports this schema object.

// The schema for a roster lock's gameConfig - published as the lock's engine.gameConfigSchema (see
// ./index.ts's IKEMEN_ENGINE_CONFIG) so an editor can render the form without this plugin,
// prefilled from the `default`s below. The roster author's values in gameConfig are
// authoritative - every match on that lock uses them. A lock with no gameConfig at all runs on
// the `default`s below.
export const gameConfigSchema: JSONSchemaType<IkemenGameConfig> = {
  type: "object",
  title: "Ikemen GO Match Settings",
  description: "Set by the roster author; every match played with this roster uses these.",
  properties: {
    teamMode: {
      type: "string",
      title: "Team Mode",
      enum: SUPPORTED_TEAM_MODES,
      default: "single",
      description:
        "Applies to both sides. The character selection config has to fit it: exactly 1 " +
        "character for single, 1-4 for tag and turns.",
    },
    roundTime: {
      type: "integer",
      minimum: -1,
      default: -1,
      title: "Round Time",
      description: "Round time in ticks; -1 disables the timer.",
    },
    rounds: {
      type: "integer",
      minimum: 1,
      default: 3,
      title: "Rounds",
      description: "Number of rounds before Ikemen quits.",
    },
  },
  required: ["teamMode", "roundTime", "rounds"],
  additionalProperties: false,
};

// GameLauncherPlugin.gameConfigSchema - what a room creator fills in. Empty: the lock's
// gameConfig is authoritative, so there's nothing left for a room to decide. No
// properties also means titled-room's create form doesn't render a settings section at all.
export const roomConfigSchema: JSONSchemaType<IkemenRoomConfig> = {
  type: "object",
  required: [],
  additionalProperties: false,
} as unknown as JSONSchemaType<IkemenRoomConfig>;
