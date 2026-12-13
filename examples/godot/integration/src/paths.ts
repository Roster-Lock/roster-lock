import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const EXAMPLE_DIR = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const REPO_DIR = join(EXAMPLE_DIR, "../..");
export const PIECES_DIR = join(EXAMPLE_DIR, "pieces");
export const LOCK_FILE = join(EXAMPLE_DIR, "roster-lock.json");
export const GAME_DIR = join(EXAMPLE_DIR, "game");

// The services' local ports (the game's defaults point here).
export const PORTS = {
  download: Number(process.env.DOWNLOAD_PORT ?? 7442),
  relay: Number(process.env.RELAY_PORT ?? 7443),
  matchmaker: Number(process.env.MATCHMAKER_PORT ?? 7444),
  coordinator: Number(process.env.COORDINATOR_PORT ?? 7445),
};
