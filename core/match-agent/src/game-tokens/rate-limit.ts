// A token bucket per game token, in memory (resets when match-agent restarts).
// Generous on purpose: a game loading a roster can fire hundreds of
// file-contents requests in a burst (one per sprite/sound). This only exists
// to stop a runaway or hostile game from hammering downloads.
export const GAME_TOKEN_BURST = 600;
export const GAME_TOKEN_REFILL_PER_SECOND = 20;

type Bucket = { tokens: number, updatedAt: number };

export function createRateLimiter(
  burst = GAME_TOKEN_BURST, refillPerSecond = GAME_TOKEN_REFILL_PER_SECOND,
){
  const buckets = new Map<string, Bucket>();
  return {
    // true = allowed (and consumes one request), false = over the limit.
    take(key: string, now = Date.now()): boolean {
      const bucket = buckets.get(key) ?? { tokens: burst, updatedAt: now };
      const refilled = Math.min(burst, bucket.tokens + ((now - bucket.updatedAt) / 1000) * refillPerSecond);
      if(refilled < 1){
        buckets.set(key, { tokens: refilled, updatedAt: now });
        return false;
      }
      buckets.set(key, { tokens: refilled - 1, updatedAt: now });
      return true;
    },
    forget(key: string){
      buckets.delete(key);
    },
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;
