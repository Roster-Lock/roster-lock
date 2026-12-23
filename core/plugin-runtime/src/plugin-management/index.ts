import type Arborist from "@npmcli/arborist";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { importPluginPackage, PluginPackageType } from "./package";
import { importPluginModule, clearPluginModuleCache } from "./module";
import { PluginType, PluginTypeMap, validatePluginType, PLUGIN_TYPES } from "./plugin-types";
import { fetchOfficialManifest, diffAgainstOfficial, OfficialManifest } from "./official-manifest";
import { comparePluginsToManifest, PluginMismatch } from "./pinned-manifest";
import { LocalPluginPackage } from "./local-packages";
import { z, ZodType } from "zod";

export { DEFAULT_PLUGIN_DIR, DEFAULT_REPO_URL, OFFICIAL_RAW_REPO_URL, manifestUrlFromRepo } from "./constants";
export * from "./plugin-types";
export * from "./official-manifest";
export * from "./pinned-manifest";
export * from "./local-packages";
export { clearPluginModuleCache } from "./module";

export type PluginEntry = {
  package: string;
  version: string;
  type: PluginType;
  priority: number;
};

type PluginManifest = {
  plugins: PluginEntry[];
};

const PLUGIN_MANIFEST_SCHEMA: ZodType<PluginManifest> = z.object({
  plugins: z.array(z.object({
    package: z.string(),
    version: z.string(),
    type: z.enum(Array.from(PLUGIN_TYPES) as Array<PluginType>),
    priority: z.number(),
  }))
})

export function getInstalledPlugins(pluginDir: string): Array<PluginEntry> {
  return readManifest(pluginDir).plugins;
}

const manifestPath = (pluginDir: string) => path.join(pluginDir, "plugins.json");

function readManifest(pluginDir: string): PluginManifest {
  const p = manifestPath(pluginDir);
  if (!existsSync(p)) return { plugins: [] };
  const manifest = JSON.parse(readFileSync(p, "utf-8"));
  const casted = PLUGIN_MANIFEST_SCHEMA.safeParse(manifest)
  if(!casted.success){
    throw new Error("Manifest is not structured properly")
  }
  return casted.data;
}

function writeManifest(pluginDir: string, manifest: PluginManifest): void {
  writeFileSync(manifestPath(pluginDir), JSON.stringify(manifest, null, 2) + "\n");
}

function resolvePackageName(packagePath: string): string {
  if (path.isAbsolute(packagePath)) {
    packagePath = path.join(packagePath, "package.json")
    const pkgJson = JSON.parse(readFileSync(packagePath, "utf-8"));
    return pkgJson.name as string;
  }

  // Strip version specifier: @scope/pkg@1.0.0 → @scope/pkg, pkg@1.0.0 → pkg
  const atIndex = packagePath.lastIndexOf("@");
  return atIndex > 0 ? packagePath.slice(0, atIndex) : packagePath;
}


function validatePluginShape(plugin: unknown, type: PluginType, packageName: string): void {
  if (typeof plugin !== "object" || plugin === null) {
    throw new Error(`${packageName}: plugin must export an object`);
  }
  try {
    validatePluginType(type, plugin);
  } catch (e) {
    throw new Error(
      `${packageName}: declares type "${type}" but does not implement the required interface:\n${(e as Error).message}`
    );
  }
}

// @npmcli/arborist takes ~250ms just to require() - loaded only by the
// three functions below (install/update/uninstall), so every other consumer
// of plugin-management (running scripts, downloading, listing plugins)
// doesn't pay that cost on every process start.
async function newArborist(pluginDir: string): Promise<Arborist> {
  const { default: ArboristCtor } = await import("@npmcli/arborist");
  return new ArboristCtor({ path: pluginDir });
}

function normalizePackagePath(packagePath: string): string {
  if (packagePath.startsWith("file:"))
    packagePath = packagePath.slice(5);
  if (packagePath.startsWith("~/") || packagePath.startsWith("~\\"))
    packagePath = path.join(os.homedir(), packagePath.slice(2));
  if(path.isAbsolute(packagePath)) return packagePath;
  const isLocal =
    packagePath.startsWith("./") ||
    packagePath.startsWith(".\\") ||
    packagePath.startsWith("../") ||
    packagePath.startsWith("..\\");
  if(isLocal) return path.resolve(process.cwd(), packagePath)

  // If the packagePath isn't a valid path
  // We're expecting the package is a normal npm package
  return packagePath;
}

export async function installPlugin(
  pluginDir: string, packagePath: string
): Promise<void> {
  await installPlugins(pluginDir, [packagePath]);
}

// One reify for every package rather than one per package: arborist already
// fetches and extracts a single reify's packages in parallel, while separate
// reifies on the same pluginDir can't run at once (each rewrites its
// package.json, lockfile and node_modules). Every package that installs and
// validates is recorded in plugins.json; the first failure is thrown after.
export async function installPlugins(
  pluginDir: string, packagePaths: Array<string>
): Promise<void> {
  if(packagePaths.length === 0) return;
  const normalized = packagePaths.map(normalizePackagePath);
  const packageNames = normalized.map(resolvePackageName);

  const arborist = await newArborist(pluginDir);
  await arborist.reify({ add: normalized });

  const results = await Promise.allSettled(packageNames.map(async (packageName) => {
    const installedPkgJson = await importPluginPackage(pluginDir, packageName);
    const type = installedPkgJson["roster-lock"].pluginType;
    const pluginModule = await importPluginModule(pluginDir, packageName, installedPkgJson);
    validatePluginShape(pluginModule, type, packageName);
    return {
      package: packageName, version: installedPkgJson.version, type,
      priority: installedPkgJson["roster-lock"].priority || 0,
    };
  }));

  const manifest = readManifest(pluginDir);
  for(const result of results){
    if(result.status !== "fulfilled") continue;
    const { package: packageName, version, type, priority } = result.value;
    const existing = manifest.plugins.findIndex((p) => p.package === packageName);
    if (existing >= 0) {
      manifest.plugins[existing] = { ...manifest.plugins[existing], version, type };
    } else {
      manifest.plugins.push({ package: packageName, version, type, priority });
    }
  }
  writeManifest(pluginDir, manifest);

  const failure = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if(failure) throw failure.reason;
}

export async function updatePlugin(
  pluginDir: string, packageName: string
): Promise<void> {
  const manifest = readManifest(pluginDir);
  const existing = manifest.plugins.find((p) => p.package === packageName);
  if (!existing) throw new Error(`Plugin not installed: ${packageName}`);

  const pluginDirPkgJson = JSON.parse(readFileSync(path.join(pluginDir, "package.json"), "utf-8")) as {
    dependencies?: Record<string, string>;
  };
  const specifier = pluginDirPkgJson.dependencies?.[packageName];
  if (!specifier) throw new Error(`No install specifier found for ${packageName} in ${pluginDir}/package.json`);

  const arborist = await newArborist(pluginDir);
  if(specifier.startsWith("file:")){
    const specifierPath = path.resolve(pluginDir, specifier.slice(5));
    await arborist.reify({ add: [specifierPath] });
  } else {
    await arborist.reify({ update: { names: [packageName] } });
  }

  const installedPkgJson = await importPluginPackage(pluginDir, packageName);
  const pluginModule = await importPluginModule(pluginDir, packageName, installedPkgJson);
  validatePluginShape(pluginModule, existing.type, packageName);

  existing.version = installedPkgJson.version;
  writeManifest(pluginDir, manifest);
}

export async function uninstallPlugin(pluginDir: string, packageName: string): Promise<void> {
  const arborist = await newArborist(pluginDir);
  await arborist.reify({ rm: [packageName] });

  const manifest = readManifest(pluginDir);
  manifest.plugins = manifest.plugins.filter((p) => p.package !== packageName);
  writeManifest(pluginDir, manifest);
}

export function setPluginPriority(
  pluginDir: string,
  packageName: string,
  priority: number
): void {
  const manifest = readManifest(pluginDir);
  const entry = manifest.plugins.find((p) => p.package === packageName);
  if (!entry) throw new Error(`Plugin not installed: ${packageName}`);
  entry.priority = priority;
  writeManifest(pluginDir, manifest);
}

export function getPluginPackagesOfType(
  pluginDir: string,
  type: PluginType
){
  const pluginPkgs = readManifest(pluginDir)
    .plugins.filter((p) => p.type === type)
    .sort((a, b) => b.priority - a.priority);
  return Promise.all(pluginPkgs.map(async (plugin) => {
    return {
      entry: plugin,
      package: await importPluginPackage(pluginDir, plugin.package),
    }
  }))
}

export async function getPluginModuleByName<T extends PluginType>(
  pluginDir: string,
  packageName: string,
  type: T
): Promise<PluginTypeMap[T]> {
  const entry = readManifest(pluginDir).plugins.find((p) => p.package === packageName);
  if(!entry) throw new Error(`Plugin not installed: ${packageName}`);
  if(entry.type !== type) throw new Error(`Plugin ${packageName} is a "${entry.type}" plugin, not "${type}"`);

  const packageJson = await importPluginPackage(pluginDir, packageName);
  return await importPluginModule(pluginDir, packageName, packageJson) as PluginTypeMap[T];
}

export function getPluginModulesOfType<T extends PluginType>(
  pluginDir: string,
  type: T
): Promise<Array<PluginTypeMap[T]>> {
  const pluginPkgs = readManifest(pluginDir)
    .plugins.filter((p) => p.type === type)
    .sort((a, b) => b.priority - a.priority);

  return Promise.all(pluginPkgs.map(async (plugin) => {
    const packageJson = await importPluginPackage(pluginDir, plugin.package);
    return await importPluginModule(pluginDir, plugin.package, packageJson) as PluginTypeMap[T]
  }));
}

// Whether pluginDir already has `packageName` installed from `local.folder`
// at its current version - so local-mode sync doesn't re-link every start.
function isInstalledFromFolder(
  pluginDir: string, packageName: string, local: LocalPluginPackage, installed: Array<PluginEntry>,
): boolean {
  if(installed.find((p) => p.package === packageName)?.version !== local.version) return false;
  const pkgJsonPath = path.join(pluginDir, "package.json");
  if(!existsSync(pkgJsonPath)) return false;
  const specifier = (JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as {
    dependencies?: Record<string, string>,
  }).dependencies?.[packageName];
  if(!specifier?.startsWith("file:")) return false;
  return path.resolve(pluginDir, specifier.slice(5)) === path.resolve(local.folder);
}

// Shared by the `plugin sync` CLI command and match-agent's `mount-usb`, so
// there's one place that decides what "in sync with the official manifest"
// means to actually install/update/re-prioritize.
//
// `localPackages` (see findLocalPluginPackages) is for testing a checkout
// without publishing: every official plugin found there is installed from
// its folder (a symlink, so rebuilding it is enough) whatever version it's
// at, instead of from npm. Plugins not found there still come from npm.
export async function syncPluginsToOfficialManifest(
  pluginDir: string,
  manifestUrl: string,
  { debug = false, localPackages }: { debug?: boolean, localPackages?: Map<string, LocalPluginPackage> } = {},
): Promise<{
  installed: Array<{ package: string, version: string }>,
  priorityChanges: Array<{ package: string, priority: number }>,
}> {
  const log = debug ? (msg: string) => console.log(`[plugin-sync] ${msg}`) : () => {};
  const started = Date.now();

  log(`Fetching official manifest from ${manifestUrl}`);
  const official = await fetchOfficialManifest(manifestUrl);
  log(`Official manifest lists ${Object.keys(official.plugins).length} plugin(s)`);

  const installed = getInstalledPlugins(pluginDir);
  log(`${installed.length} plugin(s) installed in ${pluginDir}`);

  const diff = diffAgainstOfficial(installed, official);
  log(`Diff: ${diff.missing.length} missing`);
  log(`Diff: ${diff.outdated.length} outdated`);
  log(`Diff: ${diff.priorityMismatch.length} priority mismatch(es)`);

  const fromNpm = new Set([...diff.missing.map((p) => p.package), ...diff.outdated.map((o) => o.package)]);
  const toInstall: Array<{ package: string, version: string, spec: string }> = [];
  for(const [packageName, officialEntry] of Object.entries(official.plugins)){
    const local = localPackages?.get(packageName);
    if(local){
      if(local.version !== officialEntry.version){
        console.warn(
          `[plugin-sync] ${packageName}: using local ${local.version} (manifest lists ${officialEntry.version})`
        );
      }
      if(isInstalledFromFolder(pluginDir, packageName, local, installed)){
        log(`${packageName} already installed from ${local.folder}`);
        continue;
      }
      toInstall.push({ package: packageName, version: local.version, spec: local.folder });
    } else if(fromNpm.has(packageName)){
      if(localPackages) log(`${packageName} not found locally, installing from npm`);
      toInstall.push({
        package: packageName, version: officialEntry.version, spec: `${packageName}@${officialEntry.version}`,
      });
    }
  }
  if(toInstall.length){
    log(`Installing ${toInstall.length} plugin(s): ${toInstall.map((p) => p.spec).join(", ")}...`);
    const installStarted = Date.now();
    await installPlugins(pluginDir, toInstall.map((p) => p.spec));
    log(`Installed ${toInstall.length} plugin(s) (${Date.now() - installStarted}ms)`);
    clearPluginModuleCache(pluginDir);
  }

  const priorityChanges: Array<{ package: string, priority: number }> = [];
  for(const [packageName, p] of Object.entries(official.plugins)){
    if(typeof p.priority === "number"){
      log(`Setting priority of ${packageName} to ${p.priority}`);
      await setPluginPriority(pluginDir, packageName, p.priority);
      priorityChanges.push({ package: packageName, priority: p.priority });
    }
  }

  log(`Done in ${Date.now() - started}ms`);
  return { installed: toInstall.map((p) => ({ package: p.package, version: p.version })), priorityChanges };
}

export function getPluginFullOfType<T extends PluginType>(
  pluginDir: string,
  type: T
): Promise<Array<{ entry: PluginEntry, package: PluginPackageType, module: PluginTypeMap[T] }>>{
  const pluginPkgs = readManifest(pluginDir)
    .plugins.filter((p) => p.type === type)
    .sort((a, b) => b.priority - a.priority);

  return Promise.all(pluginPkgs.map(async (plugin) => {
    const packageJson = await importPluginPackage(pluginDir, plugin.package);
    return {
      entry: plugin,
      package: packageJson,
      module: await importPluginModule(pluginDir, plugin.package, packageJson) as PluginTypeMap[T]
    }
  }));
}


// Installs exactly the versions a pinned manifest lists - upgrading or
// downgrading - and applies its priorities. Unlike
// syncPluginsToOfficialManifest, a newer installed version is replaced too:
// every machine in a room has to run the same code. `install` is injectable
// so tests don't need the npm registry.
export async function syncPluginsToPinnedManifest(
  pluginDir: string,
  manifest: OfficialManifest,
  install: (pluginDir: string, packageSpec: string) => Promise<void> = installPlugin,
): Promise<{ installed: Array<PluginMismatch> }> {
  const mismatches = comparePluginsToManifest(getInstalledPlugins(pluginDir), manifest);
  for(const mismatch of mismatches){
    await install(pluginDir, `${mismatch.package}@${mismatch.pinnedVersion}`);
  }
  if(mismatches.length) clearPluginModuleCache(pluginDir);
  for(const [packageName, entry] of Object.entries(manifest.plugins)){
    if(typeof entry.priority === "number"){
      setPluginPriority(pluginDir, packageName, entry.priority);
    }
  }
  return { installed: mismatches };
}
