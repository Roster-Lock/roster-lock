
export function resolveUrl(before: string, after: string){
  const bUrl = new URL(before, "http://localhost.dev");
  const aUrl = new URL(after, bUrl.href);

  return aUrl.pathname + aUrl.search + aUrl.hash;
}

export function relative(owner: string, subpath: string){
  if(owner.slice(-1) !== "/") owner = owner + "/";
  const index = subpath.indexOf(owner);
  if(index > 0) throw new Error(`subpath ${subpath} is not owned by ${owner}`);
  if(index === -1) throw new Error(`subpath ${subpath} is not owned by ${owner}`);
  return subpath.slice(owner.length);
}

export function join(prefix: string, suffix: string){
  // If we have a / on the prefix, we're good
  if(prefix.at(-1) === "/" && suffix.at(0) !== "/"){
    return prefix + suffix;
  }
  // If we have a / on the suffix, we're good
  if(prefix.at(-1) !== "/" && suffix.at(0) === "/"){
    return prefix + suffix;
  }
  // If we don't have a / on either, just add one
  if(prefix.at(-1) !== "/" && suffix.at(0) !== "/"){
    return prefix + "/" + suffix;
  }
  // If we have one on both, remove one of the slashes
  if(prefix.at(-1) === "/" && suffix.at(0) === "/"){
    return prefix + suffix.slice(1);
  }
  throw new Error("Shouldn't reach here")
}

export function matchesPath(urlPath: string, path: string){
  urlPath = urlPath + (urlPath.slice(-1) === "/" ? "" : "/");
  path = path + (path.slice(-1) === "/" ? "" : "/");
  return urlPath === path;
}

export function startsWith(testPath: string, prefix: string){
  testPath = testPath + (testPath.slice(-1) === "/" ? "" : "/")
  prefix = prefix + (testPath.slice(-1) === "/" ? "" : "/")
  return testPath.startsWith(prefix);
}

export function replaceParams(pathname: string, params: Record<string, undefined | string>){
  if(!pathname) throw new Error("Path is required");
  // A route without params (e.g. Available Scripts) hands over {} - there's
  // nothing to replace, and throwing here blanked every page whose legend
  // links through this.
  if(!params || Object.keys(params).length === 0) return pathname;
  const endsWithSlash = pathname.at(-1) === "/";
  if(!endsWithSlash) pathname += "/";

  let replaced = pathname;
  for(const [key, value] of Object.entries(params)){
    if(!key) throw new Error("key should never be empty");
    replaced = replaced.replaceAll(`/:${key}/`, `/${encodeURIComponent(value || "")}/`);
  }

  if(!endsWithSlash) replaced = replaced.slice(0, -1);

  return replaced;
}
