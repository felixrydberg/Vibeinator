import { app, BrowserWindow, dialog, ipcMain, utilityProcess, type UtilityProcess } from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  parseDesktopDispatchRequest,
  parseDesktopRequestId,
  parseDesktopWorkerReply,
  type DesktopRequestId,
  type DesktopWorkerReply,
} from "../../packages/contracts/src/desktop.ts";
import type { CommanderResult } from "../../packages/contracts/src/commander.ts";

type PendingDispatch = {
  process: UtilityProcess;
  resolve: (result: CommanderResult) => void;
  reject: (error: Error) => void;
};

type WorkerState = {
  process: UtilityProcess;
  ready: Promise<void>;
  resolveReady: () => void;
  rejectReady: (error: Error) => void;
  exited: Promise<void>;
  resolveExited: () => void;
  readyReceived: boolean;
  closeReceived: boolean;
  exitReceived: boolean;
  shuttingDown: boolean;
  cancelWaiters: Map<DesktopRequestId, (accepted: boolean) => void>;
};

let windowRef: BrowserWindow | null = null;
let worker: WorkerState | null = null;
let quitAllowed = false;
let quitInProgress = false;
const pendingDispatches = new Map<DesktopRequestId, PendingDispatch>();

const appDirectory = app.getAppPath();
const rendererFile = join(appDirectory, "index.html");
const rendererUrl = pathToFileURL(rendererFile).href;

function errorFrom(value: unknown, fallback: string): Error {
  return value instanceof Error ? value : new Error(fallback);
}

function rejectWorkerRequests(state: WorkerState, error: Error): void {
  for (const [requestId, pending] of pendingDispatches) {
    if (pending.process !== state.process) continue;
    pendingDispatches.delete(requestId);
    pending.reject(error);
  }
  for (const [requestId, resolve] of state.cancelWaiters) {
    state.cancelWaiters.delete(requestId);
    resolve(false);
  }
}

function handleWorkerMessage(state: WorkerState, raw: unknown): void {
  let reply: DesktopWorkerReply;
  try {
    reply = parseDesktopWorkerReply(raw);
  } catch {
    return;
  }

  switch (reply.type) {
    case "ready":
      state.readyReceived = true;
      state.resolveReady();
      return;
    case "closed":
      state.closeReceived = true;
      return;
    case "event": {
      const pending = pendingDispatches.get(reply.requestId);
      if (pending?.process === state.process && windowRef && !windowRef.isDestroyed()) {
        windowRef.webContents.send("commander:event", reply);
      }
      return;
    }
    case "result": {
      const pending = pendingDispatches.get(reply.requestId);
      if (!pending || pending.process !== state.process) return;
      pendingDispatches.delete(reply.requestId);
      pending.resolve(reply.result);
      return;
    }
    case "cancel-accepted": {
      const resolve = state.cancelWaiters.get(reply.requestId);
      if (resolve) {
        state.cancelWaiters.delete(reply.requestId);
        resolve(reply.accepted);
      }
      return;
    }
    case "failed": {
      const error = new Error(reply.message);
      error.name = reply.code;
      if (reply.requestId) {
        const pending = pendingDispatches.get(reply.requestId);
        if (pending?.process === state.process) {
          pendingDispatches.delete(reply.requestId);
          pending.reject(error);
        }
      }
      return;
    }
  }
}

function startWorker(): WorkerState {
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  let resolveExited!: () => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const exited = new Promise<void>((resolve) => {
    resolveExited = resolve;
  });
  const process = utilityProcess.fork(join(appDirectory, "worker.cjs"), [], {
    serviceName: "Commander",
  });
  const state: WorkerState = {
    process,
    ready,
    resolveReady,
    rejectReady,
    exited,
    resolveExited,
    readyReceived: false,
    closeReceived: false,
    exitReceived: false,
    shuttingDown: false,
    cancelWaiters: new Map(),
  };
  worker = state;
  process.on("message", (message) => handleWorkerMessage(state, message));
  process.once("error", (error) => {
    const failure = errorFrom(error, "Commander worker failed to start.");
    state.rejectReady(failure);
    rejectWorkerRequests(state, failure);
    if (worker === state) worker = null;
  });
  process.once("exit", (code) => {
    state.exitReceived = true;
    state.resolveExited();
    if (!state.readyReceived)
      state.rejectReady(new Error("Commander worker exited before it became ready."));
    if (worker === state) worker = null;
    rejectWorkerRequests(
      state,
      new Error(`Commander worker exited before completing requests (code ${code ?? "none"}).`),
    );
  });
  return state;
}

async function getReadyWorker(): Promise<WorkerState> {
  if (quitInProgress) throw new Error("Commander is shutting down.");
  const current = worker;
  const state = current && !current.exitReceived ? current : startWorker();
  await state.ready;
  if (state.exitReceived || state.shuttingDown) throw new Error("Commander worker is unavailable.");
  return state;
}

function assertTrustedSender(event: Electron.IpcMainInvokeEvent): void {
  const currentWindow = windowRef;
  if (
    !currentWindow ||
    currentWindow.isDestroyed() ||
    event.sender !== currentWindow.webContents ||
    event.senderFrame !== currentWindow.webContents.mainFrame ||
    event.senderFrame?.url !== rendererUrl
  ) {
    throw new Error("Untrusted Commander renderer.");
  }
}

ipcMain.handle("commander:dispatch", async (event, raw): Promise<CommanderResult> => {
  assertTrustedSender(event);
  const request = parseDesktopDispatchRequest(raw);
  if (pendingDispatches.has(request.requestId)) throw new Error("Duplicate Commander request ID.");
  const state = await getReadyWorker();
  if (pendingDispatches.has(request.requestId)) throw new Error("Duplicate Commander request ID.");
  return await new Promise<CommanderResult>((resolve, reject) => {
    pendingDispatches.set(request.requestId, { process: state.process, resolve, reject });
    state.process.postMessage({ type: "dispatch", ...request });
  });
});

ipcMain.handle("commander:cancel", async (event, rawRequestId): Promise<boolean> => {
  assertTrustedSender(event);
  const requestId = parseDesktopRequestId(rawRequestId);
  const pending = pendingDispatches.get(requestId);
  const state = worker;
  if (!pending || !state || pending.process !== state.process || state.shuttingDown) return false;
  return await new Promise<boolean>((resolve) => {
    state.cancelWaiters.set(requestId, resolve);
    state.process.postMessage({ type: "cancel", requestId });
  });
});

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1000,
    minHeight: 680,
    backgroundColor: "#101114",
    show: false,
    webPreferences: {
      preload: join(appDirectory, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  windowRef = win;
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, url) => {
    if (url !== rendererUrl) event.preventDefault();
  });
  win.webContents.on("will-redirect", (event, url) => {
    if (url !== rendererUrl) event.preventDefault();
  });
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  win.webContents.on("render-process-gone", (_event, details) => {
    console.error(`Commander renderer stopped (${details.reason}).`);
  });
  win.once("ready-to-show", () => win.show());
  win.on("closed", () => {
    if (windowRef === win) windowRef = null;
  });
  void win.loadFile(rendererFile);
}

async function shutdownWorker(): Promise<void> {
  const state = worker;
  if (!state || state.exitReceived) return;
  if (!state.shuttingDown) {
    state.shuttingDown = true;
    state.process.postMessage({ type: "close" });
  }
  await state.exited;
  if (!state.closeReceived)
    throw new Error("Commander worker exited without confirming graceful shutdown.");
}

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("before-quit", (event) => {
  if (quitAllowed) return;
  event.preventDefault();
  if (quitInProgress) return;
  quitInProgress = true;
  void shutdownWorker().then(
    () => {
      quitAllowed = true;
      app.quit();
    },
    (error: unknown) => {
      quitInProgress = false;
      dialog.showErrorBox(
        "Commander did not shut down cleanly",
        errorFrom(error, "The Commander worker did not acknowledge a graceful shutdown.").message,
      );
    },
  );
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
