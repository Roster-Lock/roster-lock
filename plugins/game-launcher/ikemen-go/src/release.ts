import { handleFetch, isJSONObject, JSON_Object } from "@roster-lock/utils";

// The GitHub side of Ikemen GO's version checks - fetch only, no filesystem
// or process access, so it runs anywhere fetch does. Exported on its own as
// "@roster-lock/game-launcher-ikemen-go/release" for a matchmaker that needs
// the latest release server-side (e.g. to pin a room's build without
// trusting players about it). version.ts builds the local-binary half on top.

export const REPO_API = "https://api.github.com/repos/ikemen-engine/Ikemen-GO";
const SHA = /^[0-9a-f]{40}$/;

export type ReleaseVersion = { title: string, id: string };

// The latest stable release, named the way a local build names itself
// (readLocalVersion's title): compare titles, not ids - a release's id is its
// tag's commit, which isn't always the commit its binaries were built from.
export async function fetchLatestStableVersion(): Promise<ReleaseVersion> {
  const release = await fetchLatestStableRelease();
  const tag = release["tag_name"];
  if(typeof tag !== "string"){
    throw new Error("ikemen-go: GitHub's latest-release response had no tag_name - the API shape has changed.");
  }
  return { title: tag, id: await releaseCommit(release, tag) };
}

// For getBinary.ts, acquiring a *new* install rather than checking an
// existing one - there's no single local binary to sniff a channel from
// once more than one version can live side by side (see
// docs/v2/binary-location.md's side-by-side note), so this always targets
// the stable channel. Nightly opt-in, if that's ever wanted for a fresh
// download, would need to be an explicit choice, not something inferred
// from "whatever's currently installed" - a question that stops being
// well-defined the moment more than one copy can exist at once.
export async function fetchLatestStableRelease(): Promise<JSON_Object> {
  return getJSON(`${REPO_API}/releases/latest`);
}

// target_commitish is a commit for current releases but a branch name on older
// ones (v0.99.0's is "master"), so it's used when it's usable and the tag is
// resolved when it isn't.
//
// Worth knowing before trusting this too far: a tag's commit is not guaranteed
// to be the commit the release *binary* was built from. The official v0.98.2
// zip records 38c7957 while the v0.98.2 tag points at 69b3936 - that release
// was built off-tag. So this is the release's identity, and comparing it
// against a local id is a weaker signal than comparing titles.
export async function releaseCommit(release: JSON_Object, tag: string): Promise<string> {
  const target = release["target_commitish"];
  if(typeof target === "string" && SHA.test(target)) return target;

  const ref = await getJSON(`${REPO_API}/git/ref/tags/${encodeURIComponent(tag)}`);
  const object = ref["object"];
  if(!isJSONObject(object) || typeof object["sha"] !== "string"){
    throw new Error(`ikemen-go: couldn't resolve the commit behind Ikemen GO release ${tag}.`);
  }
  // Ikemen's tags are lightweight, so this is normally the commit already. An
  // annotated tag would name a tag object instead, which has to be dereferenced
  // to avoid returning a sha that no binary could ever report.
  if(object["type"] !== "tag") return object["sha"];

  const tagObject = await getJSON(`${REPO_API}/git/tags/${object["sha"]}`);
  const commit = tagObject["object"];
  if(!isJSONObject(commit) || typeof commit["sha"] !== "string"){
    throw new Error(`ikemen-go: couldn't dereference the annotated tag for Ikemen GO release ${tag}.`);
  }
  return commit["sha"];
}

// Unauthenticated GitHub allows 60 requests an hour per IP, and nothing stops a
// settings screen from asking for the supported version on every render. A
// short cache keeps that from burning the budget without holding a stale answer
// long enough to matter - a release nobody has published yet isn't urgent.
const CACHE_MS = 5 * 60 * 1000;
const cache = new Map<string, { at: number, body: JSON_Object }>();

// Node's fetch rejects every network failure with the same bare "fetch
// failed" and hides the useful part (ENETUNREACH, ENOTFOUND, a TLS error...)
// in `cause` - sometimes an AggregateError when both IPv4 and IPv6 were
// tried. Pull that out so the message says *why*, and say HTTP status for a
// response that arrived but wasn't ok.
export function describeFetchError(e: unknown): string {
  const status = (e as { statusCode?: unknown } | null)?.statusCode;
  if(typeof status === "number") return `HTTP ${status}`;
  if(!(e instanceof Error)) return String(e);

  const causes = flattenCauses(e.cause);
  if(causes.length === 0) return e.message;
  return `${e.message} (${causes.join("; ")})`;
}

function flattenCauses(cause: unknown): Array<string> {
  if(cause === undefined || cause === null) return [];
  if(cause instanceof AggregateError && cause.errors.length > 0){
    return cause.errors.flatMap(flattenCauses);
  }
  if(!(cause instanceof Error)) return [String(cause)];
  const code = (cause as { code?: unknown }).code;
  const message = cause.message;
  // Node's connect errors already start with their code ("connect
  // ENETUNREACH 1.2.3.4:443"); don't repeat it.
  if(typeof code === "string" && !message.includes(code)){
    return [message ? `${code}: ${message}` : code];
  }
  return [message || cause.name];
}

export async function getJSON(url: string): Promise<JSON_Object> {
  const cached = cache.get(url);
  if(cached !== undefined && Date.now() - cached.at < CACHE_MS) return cached.body;

  const body = await handleFetch<JSON_Object>(fetch(url, {
    headers: {
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      // GitHub rejects API requests that don't identify themselves.
      "User-Agent": "roster-lock-game-launcher-ikemen-go",
    },
    signal: AbortSignal.timeout(10_000),
  })).catch((e) => {
    const status = (e as { statusCode?: number }).statusCode;
    if(status === 403 || status === 429){
      throw new Error(
        "ikemen-go: GitHub rate-limited the check for the latest Ikemen GO release. Try again later."
      );
    }
    throw new Error(
      `ikemen-go: couldn't reach GitHub to check the latest Ikemen GO release - ${describeFetchError(e)}`
    );
  });

  if(!isJSONObject(body)){
    throw new Error(`ikemen-go: expected a JSON object from ${url}.`);
  }
  cache.set(url, { at: Date.now(), body });
  return body;
}
