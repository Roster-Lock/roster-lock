import { IPluginManager, IPieceSort, IGameLauncher } from "@roster-lock/plugin-runtime";

export class FakePluginManager implements IPluginManager {
  readonly pluginDir = "hello-world";
  pieceSort = new FakePieceSort()
  gameLauncher = new FakeGameLauncher()
  uninstallPlugin(): ReturnType<IPluginManager["uninstallPlugin"]>{
    throw new Error("Not implemented");
  }
  setPluginPriority(): ReturnType<IPluginManager["setPluginPriority"]>{
    throw new Error("Not implemented");
  }
  getPluginPackagesOfType(): ReturnType<IPluginManager["getPluginPackagesOfType"]>{
    throw new Error("Not implemented");
  }
  getPluginFullOfType(): ReturnType<any>{
    throw new Error("Not implemented");
  }
  installPlugin(): ReturnType<IPluginManager["installPlugin"]>{
    throw new Error("Not Implemented");
  }
  updatePlugin(): ReturnType<IPluginManager["updatePlugin"]>{
    throw new Error("Not Implemented");
  }
  downloadToFolder(): ReturnType<IPluginManager["downloadToFolder"]>{
    throw new Error("Not Implemented");
  }
  runUntrustedScript(): ReturnType<IPluginManager["runUntrustedScript"]>{
    throw new Error("Not Implemented");
  }
  traceScriptImports(): ReturnType<IPluginManager["traceScriptImports"]>{
    throw new Error("Not Implemented");
  }
}

class FakePieceSort implements IPieceSort {
  constructor(){}
  listAvailable(): ReturnType<IPieceSort["listAvailable"]>{
    throw new Error("No implmented");
  }
  sortPieces(): ReturnType<IPieceSort["sortPieces"]>{
    throw new Error("No implmented");
  }
  handleFullSelection(): ReturnType<IPieceSort["handleFullSelection"]>{
    throw new Error("No implmented");
  }
  handleGameComplete(): ReturnType<IPieceSort["handleGameComplete"]>{
    throw new Error("Not Implmented")
  }
}

class FakeGameLauncher implements IGameLauncher {
  listAvailable(): ReturnType<IGameLauncher["listAvailable"]>{
    throw new Error("Not Implemented");
  }
  getLocalSettings(): ReturnType<IGameLauncher["getLocalSettings"]>{
    throw new Error("Not Implemented");
  }
  setLocalSettings(): ReturnType<IGameLauncher["setLocalSettings"]>{
    throw new Error("Not Implemented");
  }
  getLocalVersion(): ReturnType<IGameLauncher["getLocalVersion"]>{
    throw new Error("Not Implemented");
  }
  getSupportedVersion(): ReturnType<IGameLauncher["getSupportedVersion"]>{
    throw new Error("Not Implemented");
  }
  canSupport(): ReturnType<IGameLauncher["canSupport"]>{
    throw new Error("Not Implemented");
  }
  validateBinaryLocation(): ReturnType<IGameLauncher["validateBinaryLocation"]>{
    throw new Error("Not Implemented");
  }
  validateGameConfig(): ReturnType<IGameLauncher["validateGameConfig"]>{
    throw new Error("Not Implemented");
  }
  getPreview(): ReturnType<IGameLauncher["getPreview"]>{
    throw new Error("Not Implemented");
  }
  useDefaultPreview(): ReturnType<IGameLauncher["useDefaultPreview"]>{
    throw new Error("Not Implemented");
  }
  getBinary(): ReturnType<IGameLauncher["getBinary"]>{
    throw new Error("Not Implemented");
  }
  listBinaries(): ReturnType<IGameLauncher["listBinaries"]>{
    throw new Error("Not Implemented");
  }
  removeBinary(): ReturnType<IGameLauncher["removeBinary"]>{
    throw new Error("Not Implemented");
  }
  resolveBinaryLocation(): ReturnType<IGameLauncher["resolveBinaryLocation"]>{
    throw new Error("Not Implemented");
  }
  startGame(): ReturnType<IGameLauncher["startGame"]>{
    throw new Error("Not Implemented");
  }
  testConnection(): ReturnType<IGameLauncher["testConnection"]>{
    throw new Error("Not Implemented");
  }
}