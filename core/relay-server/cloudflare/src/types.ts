import { D1Database, DurableObjectNamespace, Fetcher } from "@cloudflare/workers-types";

// The worker's environment bindings - shared by every protocol version and
// the admin routes.
export interface Env {
  ROOM: DurableObjectNamespace;
  DB: D1Database;
  CLIENT_ASSETS: Fetcher;  // Static assets binding for serving the React client
  ENVIRONMENT: string;

  // OAuth 2.0 issuer (e.g. https://oauth.roster-lock.com). When set, admins
  // are the accounts its userinfo endpoint reports as role "admin", and the
  // local /admin routes, JWT_SECRET and INITIAL_ADMIN_* are unused.
  OAUTH_ISSUER?: string;

  // Optional bearer key for scripts on the matchmaker routes (see
  // admin/api-key.ts). 64 hex chars when ENVIRONMENT=production.
  ADMIN_API_KEY?: string;

  JWT_SECRET: string;  // Secret for signing JWTs - checked by admin/index.ts jwtSecret

  INITIAL_ADMIN_USERNAME?: string;  // Optional: initial admin username (default: 'admin')
  INITIAL_ADMIN_PASSWORD?: string;  // Optional: initial admin password for bootstrap

  // Optional plugin pin: "main" follows the official repo's main branch, a
  // full commit hash fixes that commit, unset means no pin. Every room
  // created pins the commit it resolves to (RoomConfig.pluginManifestCommit),
  // and machines install the plugin versions listed in that commit's
  // plugin-manifest.json. See plugin-manifest.ts.
  PLUGIN_MANIFEST_COMMIT?: string;
  // Optional: the git clone URL "main" is looked up in. Defaults to the
  // official repo; tests point it at a fake.
  PLUGIN_MANIFEST_REPO?: string;
  // Dev only: any value but "", "0" or "false" starts rooms at
  // user-selection, skipping the plugin-check step entirely. For local
  // runs like examples/mugen, where the plugins come from the checkout.
  SKIP_PLUGIN_CHECK?: string;
}

