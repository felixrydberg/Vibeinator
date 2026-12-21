import { contextBridge, ipcRenderer } from "electron";
import { parseDesktopWorkerReply } from "../../packages/contracts/src/desktop.ts";
import type {
  CommanderCommand,
  CommanderEvent,
  CommanderResult,
} from "../../packages/contracts/src/commander.ts";

type DesktopApi = {
  dispatch(requestId: string, command: CommanderCommand): Promise<CommanderResult>;
  cancel(requestId: string): Promise<boolean>;
  openFolder(folder: string): Promise<string>;
  chooseFolder(defaultPath?: string): Promise<string | null>;
  setTitleBarTheme(dark: boolean): Promise<void>;
  onEvent(listener: (event: CommanderEvent) => void): () => void;
};

const listeners = new Set<(event: CommanderEvent) => void>();

ipcRenderer.on("commander:event", (_event, raw) => {
  try {
    const reply = parseDesktopWorkerReply(raw);
    if (reply.type !== "event") return;
    for (const listener of listeners) {
      try {
        listener(reply.event);
      } catch {}
    }
  } catch {}
});

const api: DesktopApi = {
  dispatch(requestId, command) {
    return ipcRenderer.invoke("commander:dispatch", { requestId, command });
  },
  cancel(requestId) {
    return ipcRenderer.invoke("commander:cancel", requestId);
  },
  openFolder(folder) {
    return ipcRenderer.invoke("commander:openFolder", folder);
  },
  chooseFolder(defaultPath) {
    return ipcRenderer.invoke("commander:chooseFolder", defaultPath);
  },
  setTitleBarTheme(dark) {
    return ipcRenderer.invoke("commander:setTitleBarTheme", dark);
  },
  onEvent(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

contextBridge.exposeInMainWorld("commander", api);
