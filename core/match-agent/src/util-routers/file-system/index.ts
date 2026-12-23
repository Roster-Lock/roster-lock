import { HTTPRouter } from "../../utils/http-router";
import { FileSystemEnv } from "./env";
import { readRosterLock, listRosterLocks } from "./roster-lock";

export * from "./env";

// Mounted directly in src/index.ts's startServer, outside /v1 entirely -
// unlike handle-room/version-1's routes, these don't touch the room
// protocol (fileDB/pluginRuntime/processHandles) at all, and bounding them
// to one configured folder (rosterLockFolder - see
// resolve-within-root.ts) is a property worth keeping visible at the
// mount site, not buried inside the same router as everything else v1 can
// already do.
export function createFileSystemRouter(rosterLockFolder: string): HTTPRouter {
  const env: FileSystemEnv = { rosterLockFolder };
  const router = new HTTPRouter();
  router.get("/roster-lock", listRosterLocks.bind(env));
  router.get("/roster-lock/:path", readRosterLock.bind(env));
  return router;
}
