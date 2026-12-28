import { GameLauncherPlugin } from "@roster-lock/types";
import { readLocalVersion, fetchSupportedVersion } from "./version";
import { getBinary } from "./getBinary";
import { IKEMEN_ENGINE_SHA } from "./engineConfig";
import { startGame, IkemenRoomConfig } from "./startGame";
import { validateBinaryLocation } from "./validateBinaryLocation";
import { roomConfigSchema } from "./engineConfig/gameConfigSchema";
import { validateGameConfig } from "./selectionValidation";
import { getPreview, useDefaultPreview } from "./preview";
import { canSupport, IKEMEN_PLATFORMS } from "./support";
import { DIRECT_IP_COORDINATOR, directIpConnectionMode } from "@roster-lock/direct-ip-coordinator";

const IkemenGo: GameLauncherPlugin<IkemenRoomConfig> = {
  name: "ikemen-go",
  publicInfo: {
    title: "Ikemen GO",
    description: "Launches Ikemen GO straight into a match via its Quick-VS command line, skipping its own menus and select screen.",
    supportedPlatforms: IKEMEN_PLATFORMS,
  },
  // Ikemen netplays over plain TCP: players connect through the direct-IP
  // coordinator (see startGame). Its settings (hosting port, hosting
  // preference) are each player's own.
  supportedConnectionModes: { [DIRECT_IP_COORDINATOR]: directIpConnectionMode },
  canSupport,
  engineSha: IKEMEN_ENGINE_SHA,
  // Empty: the roster lock's gameConfig (schema: engineConfig/gameConfigSchema.ts) sets every match
  // setting, so a room has nothing to pick - see validateGameConfig.
  gameConfigSchema: roomConfigSchema,
  // Nothing beyond binaryLocation is configurable - the hosting port and
  // hosting preference are the direct-IP coordinator's settings (its
  // connection mode's userArgs), not this plugin's.
  localConfigSchema: {},

  // Ikemen has no CLI flag for either of these - both are answered without
  // starting the engine, by reading the executable and by asking GitHub what
  // the current release is. See this package's readme.
  getLocalVersion: readLocalVersion,
  getSupportedVersion: fetchSupportedVersion,
  // Downloads+extracts the official release zip for `target` into its own
  // folder under match-agent's own data dir - a player never points this
  // at an external install themselves (no file dialog needed at all,
  // native or on-screen).
  getBinary,
  validateBinaryLocation: validateBinaryLocation,

  startGame: startGame,
  validateGameConfig,
  getPreview,
  useDefaultPreview,
};

export default IkemenGo;
