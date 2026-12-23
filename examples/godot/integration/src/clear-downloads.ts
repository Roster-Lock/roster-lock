// Deletes the game's downloaded pieces (the default --pieces folder,
// user://pieces) so the next run starts fresh. The folder holds both the
// piece files and the sqlite db that records them, so it goes as a whole.
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PROJECT_NAME = "Roster Lock Brawl"; // game/project.godot config/name

function godotUserDataDir(): string {
  switch (process.platform) {
    case "win32":
      return join(process.env.APPDATA ?? join(homedir(), "AppData/Roaming"), "Godot");
    case "darwin":
      return join(homedir(), "Library/Application Support/Godot");
    default:
      return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "godot");
  }
}

const piecesFolder = join(godotUserDataDir(), "app_userdata", PROJECT_NAME, "pieces");

if (existsSync(piecesFolder)) {
  rmSync(piecesFolder, { recursive: true, force: true });
  console.log(`Deleted ${piecesFolder}`);
} else {
  console.log(`Nothing to delete: ${piecesFolder} doesn't exist`);
}
