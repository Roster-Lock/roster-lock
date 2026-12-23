import { Room, CommitReveal } from "../room";
import { Random } from "../utils/Random";
import { z } from "zod";

// `cancelled` resolving tears the handshake down (stops its resend timer and
// listeners), e.g. when a player leaves before the seed is agreed.
export async function prepareGlobalRandom(
  room: Room, random: Random, cancelled?: Promise<void>,
): Promise<Record<string, string>> {
  const commitReveal = new CommitReveal(
    room, "rand-seed", ()=>Promise.resolve(random.createSeed()), z.string()
  );
  cancelled?.then(()=>commitReveal.destroy());
  let seeds: Record<string, string>;
  try {
    seeds = await commitReveal.waitForValues();
  } finally {
    commitReveal.destroy();
  }
  random.seed(seeds);
  return seeds;
}
