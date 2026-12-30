import { syncSha256FromJSON } from "../hash";
import { IKEMEN_ENGINE_CONFIG } from "./config";

export * from "./config";

// The "Engine Sha": a hash of the whole engine section (./config.ts), so a roster
// lock runs on this plugin only when its engine section is exactly
// IKEMEN_ENGINE_CONFIG - name, version, pieceDefinitions, gameConfigSchema
// and suggestedSelections alike. package.json's "roster-lock".engineSha has
// to be updated by hand alongside it (test/engineConfig.test.ts checks).
export const IKEMEN_ENGINE_SHA = syncSha256FromJSON(IKEMEN_ENGINE_CONFIG);

