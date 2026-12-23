import { describe, it, expect, vi, beforeEach } from "vitest";
import { AvailableGameLauncher, IGameLauncher } from "@roster-lock/plugin-runtime";
import { syncGameLauncherBinaries } from "../../src/sync-game-binaries";
import { FakePluginManager } from "./helpers/fakePluginRuntime";

const TARGET = { platform: "linux", arch: "x64" } as const;

function launcher(pluginName: string, overrides: Partial<AvailableGameLauncher> = {}): AvailableGameLauncher {
  return {
    pluginName, version: "1.0.0",
    publicInfo: { title: pluginName, description: "", supportedPlatforms: [TARGET] },
    supportedConnectionModes: {},
    support: { supported: true },
    downloadable: true,
    engineSha: "sha",
    gameConfigSchema: {}, localConfigSchema: {},
    ...overrides,
  } as AvailableGameLauncher;
}

describe("syncGameLauncherBinaries", () => {
  let runtime: FakePluginManager;
  let launcherApi: IGameLauncher;
  let recordBinaryDownloaded: ReturnType<typeof vi.fn<(pluginName: string, binaryLocation: string) => Promise<void>>>;
  let getBinary: ReturnType<typeof vi.fn<IGameLauncher["getBinary"]>>;

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    runtime = new FakePluginManager();
    launcherApi = runtime.gameLauncher;
    recordBinaryDownloaded = vi.fn(async () => {});
    getBinary = vi.fn<IGameLauncher["getBinary"]>(async (pluginName) => ({ binaryLocation: `/bin/${pluginName}` }));
    vi.spyOn(launcherApi, "getBinary").mockImplementation(getBinary);
  });

  function settings(byPlugin: Record<string, string | undefined>){
    vi.spyOn(launcherApi, "getLocalSettings").mockImplementation(
      async (pluginName: string) => ({ binaryLocation: byPlugin[pluginName] })
    );
  }

  it("downloads a binary when none is configured", async () => {
    vi.spyOn(launcherApi, "listAvailable").mockResolvedValue([launcher("a")]);
    settings({});

    await syncGameLauncherBinaries(runtime, { recordBinaryDownloaded }, TARGET);

    expect(getBinary).toHaveBeenCalledWith("a", TARGET);
    expect(recordBinaryDownloaded).toHaveBeenCalledWith("a", "/bin/a");
  });

  it("leaves a configured binary alone when it's already the latest release", async () => {
    vi.spyOn(launcherApi, "listAvailable").mockResolvedValue([launcher("a")]);
    settings({ a: "/old/a" });
    vi.spyOn(launcherApi, "getLocalVersion").mockResolvedValue({ title: "v1", id: "x" });
    vi.spyOn(launcherApi, "getSupportedVersion").mockResolvedValue({ title: "v1", id: "y" });

    await syncGameLauncherBinaries(runtime, { recordBinaryDownloaded }, TARGET);

    expect(getBinary).not.toHaveBeenCalled();
  });

  it("updates a configured binary that's behind the latest release", async () => {
    vi.spyOn(launcherApi, "listAvailable").mockResolvedValue([launcher("a")]);
    settings({ a: "/old/a" });
    vi.spyOn(launcherApi, "getLocalVersion").mockResolvedValue({ title: "v1", id: "x" });
    vi.spyOn(launcherApi, "getSupportedVersion").mockResolvedValue({ title: "v2", id: "y" });

    await syncGameLauncherBinaries(runtime, { recordBinaryDownloaded }, TARGET);

    expect(getBinary).toHaveBeenCalledWith("a", TARGET);
  });

  it("keeps the configured binary when the latest release can't be checked", async () => {
    vi.spyOn(launcherApi, "listAvailable").mockResolvedValue([launcher("a")]);
    settings({ a: "/old/a" });
    vi.spyOn(launcherApi, "getLocalVersion").mockResolvedValue({ title: "v1", id: "x" });
    vi.spyOn(launcherApi, "getSupportedVersion").mockRejectedValue(new Error("offline"));

    await syncGameLauncherBinaries(runtime, { recordBinaryDownloaded }, TARGET);

    expect(getBinary).not.toHaveBeenCalled();
  });

  it("skips plugins that can't download or don't run on this host, and one failure doesn't stop the rest", async () => {
    vi.spyOn(launcherApi, "listAvailable").mockResolvedValue([
      launcher("manual", { downloadable: false }),
      launcher("unsupported", { support: { supported: false, reason: "no" } }),
      launcher("broken"),
      launcher("ok"),
    ]);
    settings({});
    getBinary.mockImplementation(async (pluginName) => {
      if(pluginName === "broken") throw new Error("download failed");
      return { binaryLocation: `/bin/${pluginName}` };
    });

    await syncGameLauncherBinaries(runtime, { recordBinaryDownloaded }, TARGET);

    expect(getBinary.mock.calls.map(([name]) => name)).toEqual(["broken", "ok"]);
    expect(recordBinaryDownloaded).toHaveBeenCalledTimes(1);
    expect(recordBinaryDownloaded).toHaveBeenCalledWith("ok", "/bin/ok");
  });
});
