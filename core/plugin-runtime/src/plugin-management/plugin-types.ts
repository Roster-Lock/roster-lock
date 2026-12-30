import { z } from "zod";
import {
  UntrustedScript, UntrustedConfig, ArchiveHandler, Decompressor, ProtocolHandler, PieceSelectionSortPlugin,
  AnyGameLauncherPlugin,
} from "@roster-lock/types";

export type PluginType = (
  | "dl-protocol" | "dl-compression" | "dl-archive"
  | "untrusted-script" | "untrusted-config"
  | "piece-selection-sort"
  | "game-launcher"
);

export const PLUGIN_TYPES = new Set<PluginType>([
  "dl-protocol", "dl-compression", "dl-archive",
  "untrusted-script", "untrusted-config",
  "piece-selection-sort",
  "game-launcher"
]);

export type PluginTypeMap = {
  "dl-protocol": ProtocolHandler;
  "dl-compression": Decompressor;
  "dl-archive": ArchiveHandler;
  "untrusted-script": UntrustedScript<any>;
  "untrusted-config": UntrustedConfig
  "piece-selection-sort": PieceSelectionSortPlugin;
  "game-launcher": AnyGameLauncherPlugin;
};

// Plugin methods are checked with a plain type guard rather than z.function():
// z.function() parses into a *wrapped* implementation, and we want to validate
// the plugin object as-is. Only use safeParse for its success/error - the
// parsed output is a stripped plain copy that loses class prototypes.
type AnyFn = (...args: any[]) => any;
const zodFn = () => z.custom<AnyFn>((v) => typeof v === "function", { message: "should be a function" });

const stringArray = z.array(z.string());
const setValue = (hint: string) => z.unknown().refine((v) => v !== undefined, `should be set (${hint})`);

const publicInfo = z.object({ title: z.string(), description: z.string() });

const connectionMode = z.object({
  title: z.string(),
  description: z.string(),
  userArgs: z.record(z.string(), z.unknown(), "should be a JSON Schema (use {} if it takes none)"),
  // z.unknown() keys must be present (value may be undefined) - same as an `in` check
  defaultArgs: z.unknown(),
  testConnection: zodFn().optional(),
});

export const PLUGIN_TYPE_SCHEMAS = {
  "dl-protocol": z.object({ name: z.string(), validateURL: zodFn(), download: zodFn() }),
  "dl-compression": z.object({ name: z.string(), extensions: stringArray, decompress: zodFn() }),
  "dl-archive": z.object({ name: z.string(), extensions: stringArray, extractFiles: zodFn() }),
  "untrusted-script": z.object({
    name: z.string(), runtimeVersion: z.number().int().min(1),
    extensions: stringArray, directoryFile: stringArray, runScript: zodFn(),
  }),
  "untrusted-config": z.object({ name: z.string(), extensions: stringArray, runConfig: zodFn() }),
  "piece-selection-sort": z.object({
    name: z.string(),
    publicInfo,
    sortPieces: zodFn(),
    handleFullSelection: zodFn(),
    handleGameComplete: zodFn(),
  }),
  "game-launcher": z.object({
    name: z.string(),
    publicInfo: publicInfo.extend({
      supportedPlatforms: z.array(z.unknown(), "should be an array of { platform, arch }"),
    }),
    canSupport: zodFn(),
    supportedConnectionModes: z.record(
      z.string(), connectionMode,
      "should be a record of coordinator type to connection mode",
    ),
    gameConfigSchema: setValue("use {} if the game takes no shared config"),
    localConfigSchema: setValue("use {} if the game takes no per-machine config"),
    getLocalVersion: zodFn(),
    getSupportedVersion: zodFn(),
    getBinary: zodFn().optional(),
    startGame: zodFn(),
  }),
} satisfies Record<PluginType, z.ZodType>;

// Throws a readable, path-prefixed error listing every problem with the plugin.
export function validatePluginType(type: PluginType, plugin: unknown): void {
  const result = PLUGIN_TYPE_SCHEMAS[type].safeParse(plugin);
  if(!result.success) throw new Error(z.prettifyError(result.error));
}
