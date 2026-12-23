import { join } from "path";
import { SIGNATURE, SymmetricSignatureKey } from "@roster-lock/utils";
import { checkIssuer } from "../router/admin/external-auth";

// src/globals -> src -> single-host -> relay-server
const RELAY_SERVER_DIR = join(__dirname, "../../..");

// Every spot that used to read `c.env.X` on relay-server-cf reads through
// here instead - one place to see what env vars this service needs, and a
// seam for a future config file/secret store without touching call sites.

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var: ${name}`);
  return value;
}

function enumEnv<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const value = process.env[name];
  if (!value) return fallback;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`Invalid ${name}: "${value}". Expected one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

// OAuth 2.0 issuer (e.g. https://oauth.roster-lock.com; https required in
// production). When set, admins are the accounts its userinfo endpoint
// reports as role "admin", /admin isn't mounted, and JWT_SECRET /
// INITIAL_ADMIN_* are unused.
export function getOAuthIssuer(): string | undefined {
  const issuer = process.env.OAUTH_ISSUER;
  if (!issuer) return undefined;
  return checkIssuer(issuer, { production: process.env.NODE_ENV === "production" });
}

// Optional bearer key for scripts on the matchmaker routes (see
// router/admin/api-key.ts). Same format rules as JWT_SECRET.
export function getAdminApiKey(): string | undefined {
  const key = process.env.ADMIN_API_KEY;
  if (!key) return undefined;
  return SIGNATURE.SYMMETRIC.checkKey(key, {
    name: "ADMIN_API_KEY", production: process.env.NODE_ENV === "production",
  });
}

// 64 hex chars (32 bytes) in production (NODE_ENV=production); anything else
// just warns - see @roster-lock/utils README "Symmetric signing keys".
export function getJWTSecret(): SymmetricSignatureKey {
  return SIGNATURE.SYMMETRIC.checkKey(process.env.JWT_SECRET, {
    name: "JWT_SECRET", production: process.env.NODE_ENV === "production",
  });
}

// Optional: bootstraps a single admin on first /admin/login with these
// credentials, same as relay-server-cf's INITIAL_ADMIN_USERNAME/PASSWORD.
// Unset in production once a real admin exists.
export function getInitialAdminUsername(): string | undefined {
  return process.env.INITIAL_ADMIN_USERNAME || undefined;
}

export function getInitialAdminPassword(): string | undefined {
  return process.env.INITIAL_ADMIN_PASSWORD || undefined;
}

// Optional plugin pin, PLUGIN_MANIFEST_COMMIT: "main" follows main of the
// official repo (PLUGIN_MANIFEST_REPO overrides the clone URL, for tests), a
// full 40-character hash fixes that commit, unset means no pin. Every room
// created pins the commit this resolves to (RoomConfig.pluginManifestCommit),
// and machines install the plugin versions in that commit's
// plugin-manifest.json. Only a full hash: a short one could become ambiguous.
// See plugin-manifest.ts.
const OFFICIAL_REPO_GIT_URL = "https://github.com/Roster-Lock/roster-lock.git";

export type PluginManifestPinSetting =
  | { kind: "off" }
  | { kind: "fixed", commit: string }
  | { kind: "main", repoUrl: string };

export function getPluginManifestPinSetting(): PluginManifestPinSetting {
  const value = process.env.PLUGIN_MANIFEST_COMMIT;
  if (!value) return { kind: "off" };
  if (value === "main") return { kind: "main", repoUrl: process.env.PLUGIN_MANIFEST_REPO || OFFICIAL_REPO_GIT_URL };
  if (/^[0-9a-f]{40}$/.test(value)) return { kind: "fixed", commit: value };
  throw new Error(`PLUGIN_MANIFEST_COMMIT must be "main" or a full 40-character lowercase commit hash, got "${value}"`);
}

export function getPort(): number {
  return Number.parseInt(process.env.PORT || "8787", 10);
}

export type MessageQueueVersion = "memory" | "redis";
const MESSAGE_QUEUE_VERSIONS: readonly MessageQueueVersion[] = ["memory", "redis"];

// Explicit switch for which IMessageQueue implementation to run, rather
// than inferring it from whether REDIS_URL happens to be set - "memory" is
// a single process with no cross-instance relaying; "redis" points every
// instance of a horizontally-scaled deployment at the same redis (see
// REDIS_URL below) so they can hand messages off to whichever instance is
// controlling a room/holding a user's connection.
export function getMessageQueueVersion(): MessageQueueVersion {
  return enumEnv("MESSAGE_QUEUE_VERSION", MESSAGE_QUEUE_VERSIONS, "memory");
}

// Only required when MESSAGE_QUEUE_VERSION=redis.
export function getRedisUrl(): string | undefined {
  return process.env.REDIS_URL || undefined;
}

// Identifies this process as an IMessageQueue claim owner (e.g. "which
// server is controlling room X") and as the target of per-connection
// channels (e.g. "which server is holding machine Y's socket"). Stable for
// the process's lifetime; override with SERVER_ID for a deployment that
// wants a predictable id (e.g. a pod name) instead of a random one.
const generatedServerId = crypto.randomUUID();
export function getServerId(): string {
  return process.env.SERVER_ID || generatedServerId;
}

// Defaults to the @roster-lock/relay-admin build sitting next to this
// package in the workspace (core/relay-server/client-admin/dist). Overridable for
// container images that copy the built client somewhere else.
export function getClientDistDir(): string {
  return process.env.CLIENT_DIST_DIR || join(RELAY_SERVER_DIR, "client-admin/dist");
}

export type ModelsVersion = "memory" | "postgres";
const MODELS_VERSIONS: readonly ModelsVersion[] = ["memory", "postgres"];

// Explicit switch for which model implementations (admins, matchmakers,
// room stats) to run, same pattern as
// MESSAGE_QUEUE_VERSION. "memory" has no persistence across restarts;
// "postgres" is backed by DATABASE_URL below, with schema migrations
// applied automatically on startup.
export function getModelsVersion(): ModelsVersion {
  return enumEnv("MODELS_VERSION", MODELS_VERSIONS, "memory");
}

// Only required when MODELS_VERSION=postgres.
export function getDatabaseUrl(): string | undefined {
  return process.env.DATABASE_URL || undefined;
}

// Most free-tier hosted providers (Neon, Supabase, ...) require SSL and
// present a publicly-trusted cert, so this defaults on; turn it off for a
// local/dev postgres that doesn't speak TLS.
export function getDatabaseSsl(): boolean {
  return process.env.DATABASE_SSL !== "false";
}
