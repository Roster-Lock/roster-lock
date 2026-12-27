import * as fs from "node:fs";

/** KEY=VALUE lines; blank lines and # comments are skipped. Values aren't unquoted. */
export function parseEnvFile(filePath: string): Record<string, string> {
  const content = fs.readFileSync(filePath, "utf-8");
  const result: Record<string, string> = {};
  for(const rawLine of content.split("\n")){
    const line = rawLine.trim();
    if(!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if(eq === -1) continue;
    result[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return result;
}

/** Merges env files in order - a later file's value wins. */
export function loadEnvFiles(filePaths: Array<string>): Record<string, string> {
  return Object.assign({}, ...filePaths.map(parseEnvFile));
}

/** Reads `name` from an env object (default: process.env), throwing if it's unset or empty. */
export function requireEnv(name: string, env: Record<string, string | undefined> = process.env): string {
  const value = env[name];
  if(!value) throw new Error(`${name} is not defined`);
  return value;
}

export function writeEnvFile(filePath: string, env: Record<string, string>){
  fs.writeFileSync(filePath, Object.entries(env).map(([key, value]) => `${key}=${value}\n`).join(""));
}
