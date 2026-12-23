import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

export type LocalPluginPackage = { folder: string, version: string };

const SKIP_FOLDERS = new Set(["node_modules", "dist"]);

// Finds every plugin package (a package.json with a "roster-lock" field)
// under `root`, keyed by package name - for installing a checkout's plugins
// from their folders instead of npm. A plugin folder isn't searched further,
// and node_modules/dist/dot folders are skipped.
export async function findLocalPluginPackages(
  root: string, maxDepth = 5,
): Promise<Map<string, LocalPluginPackage>> {
  const found = new Map<string, LocalPluginPackage>();

  async function visit(folder: string, depth: number): Promise<void> {
    try {
      const pkg = JSON.parse(await readFile(path.join(folder, "package.json"), "utf-8"));
      if(pkg["roster-lock"] && typeof pkg.name === "string"){
        found.set(pkg.name, { folder, version: pkg.version });
        return;
      }
    }catch{ /* no package.json here, or not one we can read */ }

    if(depth >= maxDepth) return;
    const entries = await readdir(folder, { withFileTypes: true });
    await Promise.all(entries
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_FOLDERS.has(e.name))
      .map((e) => visit(path.join(folder, e.name), depth + 1)));
  }

  await visit(path.resolve(root), 0);
  return found;
}

// For the CLIs' --local-plugins <root>: scans root, and unless a manifest URL
// was given explicitly, reads root's own plugin-manifest.json.
export async function resolveLocalPluginSync(
  localRoot: string | undefined, manifestUrl: string, manifestUrlIsDefault: boolean,
): Promise<{ manifestUrl: string, localPackages?: Map<string, LocalPluginPackage> }> {
  if(!localRoot) return { manifestUrl };
  const root = path.resolve(localRoot);
  return {
    manifestUrl: manifestUrlIsDefault ? path.join(root, "plugin-manifest.json") : manifestUrl,
    localPackages: await findLocalPluginPackages(root),
  };
}
