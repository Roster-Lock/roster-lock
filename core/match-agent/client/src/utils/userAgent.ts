// A short "Firefox 146 · Linux" label for a User-Agent string - display only,
// to tell apart a game's tokens used from different browsers. Falls back to
// the raw string for anything it doesn't recognise (native games send their
// own).
export function userAgentLabel(userAgent: string): string {
  const browser =
    match(userAgent, /Edg\/(\d+)/, "Edge") ??
    match(userAgent, /OPR\/(\d+)/, "Opera") ??
    match(userAgent, /Firefox\/(\d+)/, "Firefox") ??
    match(userAgent, /Chrome\/(\d+)/, "Chrome") ??
    (/Safari\//.test(userAgent) ? match(userAgent, /Version\/(\d+)/, "Safari") : undefined);
  if (!browser) return userAgent;

  const os =
    /Android/.test(userAgent) ? "Android" :
    /iPhone|iPad/.test(userAgent) ? "iOS" :
    /Windows/.test(userAgent) ? "Windows" :
    /Mac OS X/.test(userAgent) ? "macOS" :
    /CrOS/.test(userAgent) ? "ChromeOS" :
    /Linux/.test(userAgent) ? "Linux" :
    undefined;
  return os ? `${browser} · ${os}` : browser;
}

function match(userAgent: string, pattern: RegExp, name: string): string | undefined {
  const found = pattern.exec(userAgent);
  return found ? `${name} ${found[1]}` : undefined;
}
