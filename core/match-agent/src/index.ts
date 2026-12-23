#!/usr/bin/env node

export * from "./handle-room/version-1";

import { join as pathJoin, resolve as pathResolve } from "node:path";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { AddressInfo } from "node:net";
import {
  CONFIG_FILE_NAME, DEFAULT_MATCH_CONIFG, getConfig, setConfig, configExists, resolveConfigFolders, findConfigFile,
} from "./config";
import { generateAuthCode, authMiddleware, validateAuthCode } from "./authentication";
import { corsMiddleware } from "./cors";
import { createEditorV1Router } from "./editor-support";
import { MatchAgentServer } from "./server";
import { createDevClientHandler, createStaticClientHandler } from "./serve-client";
import { program, Command } from "commander";
import { createV1Routers } from "./handle-room/version-1";
import { getSQLite3FolderDB } from "./handle-room/version-1/globals/FolderDB";
import { createFileSystemRouter } from "./util-routers/file-system";
import {
  PluginManager, createPluginCommands, syncPluginsToOfficialManifest, DEFAULT_REPO_URL, manifestUrlFromRepo,
  resolveLocalPluginSync,
} from "@roster-lock/plugin-runtime";
import { openIncognitoBrowser } from "./open-browser";
import { syncGameLauncherBinaries } from "./sync-game-binaries";


const DEFAULT_PORT = 58732;

program
  .name("rosterlock-match-agent")
  .description("Runs the match-agent server");

// Resolves the same way `listen` does (sibling config next to the executable,
// falling back to home), so `plugin install` without -d/--plugin-dir lands
// in the folder a mounted USB's config actually points at, instead of
// silently defaulting to plugin-runtime's own ~/roster-lock/plugins.
async function defaultPluginDirFromConfig(): Promise<string> {
  const configFilePath = await findConfigFile();
  const existingConfig = (await configExists(configFilePath)) ? await getConfig(configFilePath) : null;
  return resolveConfigFolders(configFilePath, existingConfig ?? {}).pluginFolder;
}

// Plugin management (install/update/uninstall/list/priority), reused as-is
// from plugin-runtime under its own `plugin` group - mainly here for testing
// convenience, not meant to be the primary way plugins get managed.
const pluginCommand = program
  .command("plugin")
  .description("Manage plugins (install/update/uninstall/list/priority)");
for(const command of createPluginCommands({ getDefaultPluginDir: defaultPluginDirFromConfig })){
  pluginCommand.addCommand(command);
}

program
  .command("listen")
  .description("Runs the match-agent server (leave this running while you play - it can serve multiple games/matches at once)")
  .option("--port <port>", `port to listen on (default ${DEFAULT_PORT}, or a random free port with --temp)`)
  .option(
    "--temp",
    "run as a throwaway agent: a fresh temp folder for the config, pieces, plugins and roster-locks, " +
    "and a random free port unless --port is given - e.g. for running several players on one machine",
    false
  )
  .option("--auth-code <string>", "authentication code required for access (overrides the config file)")
  .option("--piece-folder <path>", "folder to store downloaded pieces in (overrides the config file)")
  .option("--plugin-folder <path>", "folder to load plugins from (overrides the config file)")
  .option(
    "--roster-lock-folder <path>",
    "folder match-agent-client's roster-lock preview page may browse/read from (overrides the config file)"
  )
  .option(
    "--config-file <path>",
    "config file to read/persist the auth code and folders from " +
    "(defaults to a config next to this executable, falling back to the home directory)"
  )
  .option(
    "--dev",
    "serve the match-agent-client from its Vite dev server (live source, HMR) instead of the prebuilt client/dist",
    false
  )
  .option(
    "--no-plugin-sync",
    "don't install or update plugins to the official manifest before starting"
  )
  .option("--manifest-url <url>", "URL of the official plugin manifest to sync plugins against", manifestUrlFromRepo(DEFAULT_REPO_URL))
  .option(
    "--local-plugins <root>",
    "test plugin sync without publishing: install official plugins found under <root> (e.g. this repo) " +
    "from their folders instead of npm, against <root>/plugin-manifest.json unless --manifest-url is given"
  )
  .option("--debug-plugin-sync", "log each plugin sync step as it happens", false)
  .option(
    "--no-binary-sync",
    "don't download or update game launchers' game executables to their latest release before starting"
  )
  .action(async (options: {
    port?: string, temp: boolean, authCode?: string, pieceFolder?: string, pluginFolder?: string,
    rosterLockFolder?: string, configFile?: string, dev: boolean, pluginSync: boolean, manifestUrl: string,
    localPlugins?: string, debugPluginSync: boolean, binarySync: boolean,
  }, command: Command) => {
    if(options.localPlugins && !options.pluginSync){
      throw new Error("--local-plugins only affects plugin sync - don't combine it with --no-plugin-sync");
    }
    if(options.temp && options.configFile){
      throw new Error("--temp makes its own config file - don't combine it with --config-file");
    }
    // Port 0 = the OS picks a free one; startServer reports the real one.
    const port = Number(options.port ?? (options.temp ? 0 : DEFAULT_PORT));
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid port: ${options.port}`);
    }

    // The config's default folders resolve relative to the config file, so a
    // config inside the temp folder puts pieces/plugins/roster-locks there too.
    // Left in place on exit - the OS clears its temp folder on its own.
    const tempFolder = options.temp ? await mkdtemp(pathJoin(tmpdir(), "roster-lock-match-agent-")) : undefined;
    const configFilePath = tempFolder
      ? pathJoin(tempFolder, CONFIG_FILE_NAME)
      : await findConfigFile(options.configFile);
    const existingConfig = (await configExists(configFilePath)) ? await getConfig(configFilePath) : null;

    const authCode = options.authCode || existingConfig?.authCode || generateAuthCode();
    const resolvedFolders = resolveConfigFolders(configFilePath, existingConfig ?? {});
    const pieceFolder = options.pieceFolder ? pathResolve(options.pieceFolder) : resolvedFolders.pieceFolder;
    const pluginFolder = options.pluginFolder ? pathResolve(options.pluginFolder) : resolvedFolders.pluginFolder;
    const rosterLockFolder = options.rosterLockFolder
      ? pathResolve(options.rosterLockFolder) : resolvedFolders.rosterLockFolder;

    // Persist so the auth code stays stable across runs (and a first run
    // against a fresh config writes one out) - keep the config's own
    // relative pieceFolder/pluginFolder/rosterLockFolder untouched so a CLI
    // override on this run doesn't get baked in as this config's permanent
    // setting.
    await setConfig(configFilePath, {
      authCode,
      pieceFolder: existingConfig?.pieceFolder,
      pluginFolder: existingConfig?.pluginFolder,
      rosterLockFolder: existingConfig?.rosterLockFolder,
    });

    await mkdir(pieceFolder, { recursive: true });
    await mkdir(pluginFolder, { recursive: true });
    await mkdir(rosterLockFolder, { recursive: true });

    // Before the plugin runtime loads anything, so the server starts on the
    // official versions - every relay pin has to match main's manifest.
    // Offline is fine: rooms re-check their own pin before connecting anyway.
    if(options.pluginSync){
      try {
        const { manifestUrl, localPackages } = await resolveLocalPluginSync(
          options.localPlugins, options.manifestUrl, command.getOptionValueSource("manifestUrl") === "default",
        );
        const { installed } = await syncPluginsToOfficialManifest(
          pluginFolder, manifestUrl, { debug: options.debugPluginSync, localPackages }
        );
        for(const p of installed) console.log(`Installed ${p.package}@${p.version}`);
      }catch(e){
        console.warn(`Couldn't sync plugins to the official manifest, starting with what's installed: ${(e as Error).message}`);
      }
    }

    const actualPort = await startServer(
      port, authCode, pluginFolder, pieceFolder, rosterLockFolder, configFilePath,
      { dev: options.dev, binarySync: options.binarySync }
    );
    if(tempFolder){
      console.log(`Temp folder: ${tempFolder}`);
      console.log(`Open http://localhost:${actualPort} - Match Agent URL http://localhost:${actualPort}, Auth Code ${authCode}`);
      const url = new URL(`http://localhost:${actualPort}`);
      url.searchParams.set("auth-code", authCode);
      await openIncognitoBrowser(url.href);
    }
  });

program
  .command("mount-usb <path>")
  .description(
    "Scaffold a portable config at <path>: creates pieces/plugins folders and a " +
    CONFIG_FILE_NAME + " next to where the match-agent executable will run from " +
    "(e.g. a mounted USB drive), addressing the folders by relative path."
  )
  .option("--piece-folder <name>", "name of the pieces folder to create, relative to <path>", "pieces")
  .option("--plugin-folder <name>", "name of the plugins folder to create, relative to <path>", "plugins")
  .option(
    "--roster-lock-folder <name>",
    "name of the roster-lock preview folder to create, relative to <path>", "roster-locks"
  )
  .option("--auth-code <string>", "auth code to store in the config (a random one is generated if omitted)")
  .option("--force", "overwrite an existing config at <path>, generating a new auth code unless --auth-code is given", false)
  .option(
    "--manifest-url <url>",
    "if given, sync plugins to match the official manifest at this URL right after mounting"
  )
  .option("--debug-plugin-sync", "log each plugin sync step as it happens", false)
  .action(async (targetPath: string, options: {
    pieceFolder: string, pluginFolder: string, rosterLockFolder: string, authCode?: string, force: boolean,
    manifestUrl?: string, debugPluginSync: boolean,
  }) => {
    const mountFolder = pathResolve(targetPath);
    await mkdir(mountFolder, { recursive: true });

    const configFilePath = pathJoin(mountFolder, CONFIG_FILE_NAME);
    const existingConfig = (await configExists(configFilePath)) ? await getConfig(configFilePath) : null;
    if(existingConfig && !options.force){
      throw new Error(`${configFilePath} already exists - pass --force to overwrite it`);
    }

    const pluginFolder = pathJoin(mountFolder, options.pluginFolder);
    await mkdir(pathJoin(mountFolder, options.pieceFolder), { recursive: true });
    await mkdir(pluginFolder, { recursive: true });
    await mkdir(pathJoin(mountFolder, options.rosterLockFolder), { recursive: true });

    const authCode = options.authCode || existingConfig?.authCode || generateAuthCode();
    await setConfig(configFilePath, {
      authCode,
      pieceFolder: options.pieceFolder,
      pluginFolder: options.pluginFolder,
      rosterLockFolder: options.rosterLockFolder,
    });

    console.log(`Wrote ${configFilePath}`);

    if(options.manifestUrl){
      const { installed, priorityChanges } = await syncPluginsToOfficialManifest(
        pluginFolder, options.manifestUrl, { debug: options.debugPluginSync }
      );
      for(const p of installed) console.log(`Installed ${p.package}@${p.version}`);
      for(const p of priorityChanges) console.log(`Set priority of ${p.package} to ${p.priority}`);
      console.log(`Plugin sync complete - ${installed.length} plugin(s) installed/updated, ${priorityChanges.length} priority change(s) applied.`);
    }
  });

program
  .command("install <authCode>")
  .description(
    "Install match-agent for regular (non-USB) use: creates pieces/plugins folders and a " +
    CONFIG_FILE_NAME + " at the default config location, stores the given auth code, and syncs " +
    "plugins to the official manifest. Intended as the one-time setup step before `listen`."
  )
  .option(
    "--config-file <path>",
    "config file to write (defaults to the standard home-directory location)"
  )
  .option("--piece-folder <name>", "name of the pieces folder to create, relative to the config file", "pieces")
  .option("--plugin-folder <name>", "name of the plugins folder to create, relative to the config file", "plugins")
  .option(
    "--roster-lock-folder <name>",
    "name of the roster-lock preview folder to create, relative to the config file", "roster-locks"
  )
  .option("--force", "overwrite an existing config at the target location", false)
  .option("--manifest-url <url>", "URL of the official plugin manifest to sync plugins against", manifestUrlFromRepo(DEFAULT_REPO_URL))
  .option("--debug-plugin-sync", "log each plugin sync step as it happens", false)
  .action(async (authCode: string, options: {
    configFile?: string, pieceFolder: string, pluginFolder: string, rosterLockFolder: string, force: boolean,
    manifestUrl: string, debugPluginSync: boolean,
  }) => {
    const configFilePath = options.configFile ? pathResolve(options.configFile) : DEFAULT_MATCH_CONIFG;
    const existingConfig = (await configExists(configFilePath)) ? await getConfig(configFilePath) : null;
    if(existingConfig && !options.force){
      throw new Error(`${configFilePath} already exists - pass --force to overwrite it`);
    }

    const resolvedFolders = resolveConfigFolders(configFilePath, {
      pieceFolder: options.pieceFolder, pluginFolder: options.pluginFolder, rosterLockFolder: options.rosterLockFolder,
    });
    await mkdir(resolvedFolders.pieceFolder, { recursive: true });
    await mkdir(resolvedFolders.pluginFolder, { recursive: true });
    await mkdir(resolvedFolders.rosterLockFolder, { recursive: true });

    await setConfig(configFilePath, {
      authCode,
      pieceFolder: options.pieceFolder,
      pluginFolder: options.pluginFolder,
      rosterLockFolder: options.rosterLockFolder,
    });

    console.log(`Wrote ${configFilePath}`);

    const { installed, priorityChanges } = await syncPluginsToOfficialManifest(
      resolvedFolders.pluginFolder, options.manifestUrl, { debug: options.debugPluginSync }
    );
    for(const p of installed) console.log(`Installed ${p.package}@${p.version}`);
    for(const p of priorityChanges) console.log(`Set priority of ${p.package} to ${p.priority}`);
    console.log(`Plugin sync complete - ${installed.length} plugin(s) installed/updated, ${priorityChanges.length} priority change(s) applied.`);
  });

program
  .command("set-auth-code <authCode>")
  .description("Update the auth code stored in a config file (defaults to the same discovery rules as running the server)")
  .option(
    "--config-file <path>",
    "config file to update (defaults to a config next to this executable, falling back to the home directory)"
  )
  .action(async (authCode: string, options: { configFile?: string }) => {
    const configFilePath = await findConfigFile(options.configFile);
    const existingConfig = (await configExists(configFilePath)) ? await getConfig(configFilePath) : null;
    await setConfig(configFilePath, {
      authCode,
      pieceFolder: existingConfig?.pieceFolder,
      pluginFolder: existingConfig?.pluginFolder,
      rosterLockFolder: existingConfig?.rosterLockFolder,
    });
    console.log(`Updated auth code in ${configFilePath}`);
  });

if (require.main === module) {
  program.parse();
}

export async function startServer(
  port: number, authCode: string, pluginFolder: string, piecesFolder: string, rosterLockFolder: string,
  configFilePath: string, options: { dev?: boolean, binarySync?: boolean } = {}
): Promise<number> {
  // With port 0 the OS picks the port, so routes ask for it lazily and get
  // the real one once listening.
  let boundPort = port;
  const pluginRuntime = await PluginManager.create(pluginFolder);
  const fileDB = getSQLite3FolderDB(piecesFolder, pluginRuntime);
  // After plugin sync (in `listen`) and before listening, so no room can
  // start against a missing or stale game executable.
  if(options.binarySync) await syncGameLauncherBinaries(pluginRuntime, fileDB);

  const server = new MatchAgentServer();
  // "{/*path}" = path-to-regexp v8 catch-all; a bare "/" only matches the
  // root exactly, which would skip CORS on every real route.
  server.httpRouter.use("{/*path}", corsMiddleware);
  server.httpRouter.get("/health", ({ res })=>{
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      "hello": "world",
      "whoami": "A Roster-Lock Match Agent"
    }));
  });
  server.httpRouter.post("/validate-authcode", validateAuthCode(authCode));

  const { httpRouter: v1HttpRouter, wsRouter: v1WsRouter } = createV1Routers(
    fileDB, pluginRuntime, { authCode, getPort: () => boundPort }, configFilePath
  );
  server.httpRouter.use("/v1", authMiddleware(authCode), v1HttpRouter);
  server.wsRouter.use("/v1", authMiddleware(authCode), v1WsRouter);

  // Config-editor support lives on its own version axis (/editor/v1) so the
  // room protocol (/v1) can move to /v2 without dragging the editor API along.
  server.httpRouter.use("/editor/v1", authMiddleware(authCode), createEditorV1Router(pluginRuntime, fileDB));

  // Outside /v1 entirely, same reasoning as /editor/v1 - this doesn't
  // touch the room protocol at all, and is bounded to rosterLockFolder
  // (see util-routers/file-system/resolve-within-root.ts), not anything
  // else match-agent's host filesystem happens to have.
  server.httpRouter.use("/util/file-system", authMiddleware(authCode), createFileSystemRouter(rosterLockFolder));

  // Mounted last so it only ever sees requests the routes above didn't
  // claim - match-agent-client stays Vite's, this just puts it behind the
  // same origin/port as the API instead of a separately-run `vite dev`.
  // .all (not .use) - .use's prefix-mount semantics strip the matched
  // portion off the pathname for nested routing, which for a "{/*path}"
  // catch-all is the entire path, leaving the client handler unable to
  // tell one route from another.
  server.httpRouter.all("{/*path}", options.dev ? createDevClientHandler() : createStaticClientHandler());

  return new Promise<number>((resolve, reject) => {
    const httpServer = server.listen(port, () => {
      boundPort = (httpServer.address() as AddressInfo).port;
      console.log(`match-agent listening on port ${boundPort}`);
      resolve(boundPort);
    });
    httpServer.once("error", reject);
  });
}
