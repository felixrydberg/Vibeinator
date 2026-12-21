import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { CommanderResult, CommanderEvent } from "../../packages/contracts/src/commander.ts";
import {
  parseDesktopRequestId,
  type DesktopDispatchRequest,
} from "../../packages/contracts/src/desktop.ts";
import {
  maxFrameBytes,
  parseServerLockRecord,
  parseServerMetadata,
  parseServerReply,
  parseServerTokenRecord,
  serverProtocolVersion,
  type CommanderServerMetadata,
  type CommanderServerReply,
  type CommanderServerRequest,
} from "../../packages/contracts/src/server.ts";
import { spawnProcess } from "../../packages/shared/src/processRuntime.ts";

function identity() {
  const path = resolve(process.env.VIBEINATOR_HOME ?? join(homedir(), ".vibeinator"));
  mkdirSync(path, { recursive: true });
  const real = realpathSync.native(path);
  const homeDir =
    process.platform === "win32" ? real.replace(/^[a-z]:/u, (d) => d.toUpperCase()) : real;
  const homeId = createHash("sha256").update(homeDir).digest("hex").slice(0, 32);
  return { homeDir, homeId, runtime: join(homeDir, "runtime") };
}
type Home = ReturnType<typeof identity>;

function discover(home: Home) {
  const read = (name: string): unknown => {
    const file = join(home.runtime, name);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 65536) throw new Error("Invalid server discovery record.");
    return JSON.parse(readFileSync(file, "utf8"));
  };
  if (!lstatSync(home.runtime).isDirectory()) throw new Error("Invalid runtime directory.");
  const lock = parseServerLockRecord(read("server.lock"));
  const info = parseServerMetadata(read("server.json"));
  const { instanceId, transport } = info;
  parseDesktopRequestId(instanceId);
  const suffix = home.homeId.slice(0, 16) + "-" + instanceId.slice(0, 12);
  const local = join(home.runtime, "server-" + instanceId + ".sock");
  const windows = process.platform === "win32";
  const expected = windows
    ? "\\\\.\\pipe\\vibeinator-commander-" + suffix
    : Buffer.byteLength(local) > 100
      ? join(tmpdir(), "vibeinator-commander-" + suffix + ".sock")
      : local;
  if (
    info.homeDir !== home.homeDir ||
    info.homeId !== home.homeId ||
    lock.homeId !== info.homeId ||
    lock.instanceId !== instanceId ||
    lock.pid !== info.pid ||
    lock.startedAt !== info.startedAt ||
    lock.lifecycle !== info.lifecycle ||
    transport.kind !== (windows ? "named-pipe" : "unix-socket") ||
    transport.path !== expected ||
    lock.transport.path !== expected ||
    lock.transport.kind !== transport.kind
  )
    throw new Error("Wrong Commander home or transport.");
  const secret = parseServerTokenRecord(read("server.token"));
  if (secret.instanceId !== instanceId) throw new Error("Stale server credentials.");
  return { info, token: secret.token };
}

type Pending = { resolve: (response: CommanderResult) => void; promise: Promise<CommanderResult> };
type Publish = (event: CommanderEvent) => void;

class Connection {
  private socket: Socket;
  private pending = new Map<string, Pending>();
  private cancels = new Map<string, (accepted: boolean) => void>();
  private subscribed = Promise.withResolvers<void>();
  private shutdown = Promise.withResolvers<boolean>();
  private closed = Promise.withResolvers<void>();
  private subscribeId = randomUUID();
  private shutdownId = randomUUID();
  private subscription?: string;
  private authenticated = false;
  private limit = maxFrameBytes;

  constructor(info: CommanderServerMetadata, token: string, publish: Publish) {
    const socket = (this.socket = createConnection(info.transport.path));
    socket.setTimeout(3000, () => socket.destroy());
    socket.once("connect", () =>
      this.send({
        type: "hello",
        homeId: info.homeId,
        token,
        protocolVersion: serverProtocolVersion,
        clientKind: "desktop",
        clientPid: process.pid,
      }),
    );
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      this.subscribed.reject(new Error("Commander server handshake failed."));
      for (const [requestId, entry] of this.pending) {
        entry.resolve({
          ok: false,
          requestId,
          error: {
            code: "SERVER_DISCONNECTED",
            message: "Commander disconnected. Check task history before retrying.",
          },
        });
      }
      this.pending.clear();
      for (const resolve of this.cancels.values()) resolve(false);
      this.cancels.clear();
      this.shutdown.resolve(false);
      this.closed.resolve();
    });
    let bytes = 0;
    let parts: Buffer[] = [];
    const decoder = new TextDecoder("utf-8", { fatal: true });
    socket.on("data", (chunk: Buffer) => {
      try {
        while (chunk.length) {
          const end = chunk.indexOf(10);
          const part = end < 0 ? chunk : chunk.subarray(0, end);
          bytes += part.length;
          if (bytes > this.limit) throw new Error("Oversized server frame.");
          parts.push(part);
          if (end < 0) return;
          const frame = parseServerReply(JSON.parse(decoder.decode(Buffer.concat(parts, bytes))));
          parts = [];
          bytes = 0;
          this.receive(frame, info, publish);
          chunk = chunk.subarray(end + 1);
        }
      } catch {
        socket.destroy();
      }
    });
  }

  get ready() {
    return this.subscribed.promise;
  }
  get disconnected() {
    return this.socket.destroyed;
  }

  private send(request: CommanderServerRequest) {
    const frame = JSON.stringify(request);
    if (this.disconnected || Buffer.byteLength(frame) > this.limit) return false;
    this.socket.write(frame + "\n");
    return true;
  }

  private receive(reply: CommanderServerReply, info: CommanderServerMetadata, publish: Publish) {
    if (!this.authenticated) {
      if (
        reply.type !== "hello.ok" ||
        reply.homeDir !== info.homeDir ||
        reply.homeId !== info.homeId ||
        reply.instanceId !== info.instanceId ||
        reply.lifecycle !== info.lifecycle
      )
        throw new Error("Unexpected Commander identity.");
      this.authenticated = true;
      this.limit = reply.maxFrameBytes;
      this.send({ type: "subscribe", requestId: this.subscribeId });
      return;
    }
    if (!this.subscription) {
      if (reply.type !== "subscribe.ok" || reply.requestId !== this.subscribeId)
        throw new Error("Subscription failed.");
      this.subscription = reply.subscriptionId;
      this.socket.setTimeout(0);
      this.subscribed.resolve();
      return;
    }
    switch (reply.type) {
      case "event":
        if (
          reply.subscriptionId === this.subscription ||
          (reply.requestId && this.pending.has(reply.requestId))
        )
          publish(reply.event);
        return;
      case "events.dropped":
        console.warn(
          "Commander dropped %d events. Reload history to retrieve them.",
          reply.droppedCount,
        );
        return;
      case "cancel.ok":
        this.cancels.get(reply.requestId)?.(reply.accepted);
        this.cancels.delete(reply.requestId);
        return;
      case "shutdown.ok":
        if (reply.requestId === this.shutdownId) this.shutdown.resolve(reply.accepted);
        return;
      case "result":
        this.pending.get(reply.requestId)?.resolve(reply.result);
        this.pending.delete(reply.requestId);
        return;
      case "error":
        if (reply.requestId) {
          const requestId = reply.requestId;
          this.pending.get(requestId)?.resolve({
            ok: false,
            requestId,
            error: { code: reply.code, message: reply.message },
          });
          this.pending.delete(requestId);
          return;
        }
    }
    this.socket.destroy();
  }

  dispatch(request: DesktopDispatchRequest) {
    const { requestId } = request;
    if (this.pending.has(requestId)) throw new Error("Duplicate Commander request ID.");
    const pending = Promise.withResolvers<CommanderResult>();
    if (!this.send({ type: "dispatch", ...request }))
      throw new Error("Commander request exceeds the frame limit or the server disconnected.");
    this.pending.set(requestId, pending);
    return pending.promise;
  }

  async cancel(requestId: string) {
    if (!this.pending.has(requestId) || this.cancels.has(requestId)) return false;
    if (!this.send({ type: "cancel", requestId })) return false;
    return new Promise<boolean>((resolve) => this.cancels.set(requestId, resolve));
  }

  async close() {
    for (const id of this.pending.keys()) void this.cancel(id);
    await Promise.all([...this.pending.values()].map((item) => item.promise));
    if (
      this.send({ type: "shutdown", requestId: this.shutdownId, ifIdle: true }) &&
      (await this.shutdown.promise)
    ) {
      await this.closed.promise;
    } else this.socket.destroy();
  }
}

async function connect(appDirectory: string, publish: Publish) {
  const home = identity();
  const deadline = Date.now() + 10_000;
  let launched = false;
  let nextAttempt = 0;
  let failed = false;
  do {
    try {
      const { info, token } = discover(home);
      const connection = new Connection(info, token, publish);
      await connection.ready;
      return connection;
    } catch {
      if (!launched && Date.now() >= nextAttempt) {
        const binary = join(
          appDirectory,
          process.platform === "win32" ? "commander.exe" : "commander",
        );
        const server = spawnProcess(binary, ["server", "run", "--lifecycle", "on-demand"], {
          detached: true,
          stdio: "ignore",
          env: { ...process.env, VIBEINATOR_HOME: home.homeDir },
        });
        server.once("error", () => {
          failed = true;
        });
        server.once("exit", () => {
          launched = false;
        });
        server.unref();
        nextAttempt = Date.now() + 500;
        launched = true;
      }
    }
    await delay(50);
  } while (!failed && Date.now() < deadline);
  throw new Error("Could not connect to this Commander home.");
}

export function desktopClient(appDirectory: string, publish: Publish) {
  let active: Connection | undefined;
  let connecting: Promise<Connection> | undefined;
  let closing = false;
  return {
    async dispatch(request: DesktopDispatchRequest) {
      if (closing) throw new Error("Commander is shutting down.");
      if (!active || active.disconnected) {
        connecting ??= connect(appDirectory, publish).finally(() => {
          connecting = undefined;
        });
        active = await connecting;
      }
      if (closing) throw new Error("Commander is shutting down.");
      return active.dispatch(request);
    },
    cancel(requestId: string) {
      return active?.cancel(requestId) ?? false;
    },
    async close() {
      closing = true;
      const connection = connecting ? await connecting.catch(() => undefined) : active;
      await connection?.close();
    },
  };
}
