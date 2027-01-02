import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Glob, globSync } from "glob";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

// glob resolves minimatch 11 in its own dependency tree from the repo root.
const requireFromHere = createRequire(import.meta.url);
const requireFromGlob = createRequire(requireFromHere.resolve("glob"));

type MinimatchInstance = {
  readonly options: Record<string, unknown>;
  readonly set: unknown[][];
  match(value: string): boolean;
  hasMagic(): boolean;
};

type MinimatchModule = {
  Minimatch: new (pattern: string, options?: Record<string, unknown>) => MinimatchInstance;
  escape(pattern: string, options?: Record<string, unknown>): string;
  unescape(pattern: string, options?: Record<string, unknown>): string;
};

const minimatchModule = requireFromGlob("minimatch") as MinimatchModule;
const { Minimatch } = minimatchModule;

type WsEventListener = (...args: unknown[]) => void;

type WsSender = {
  pong(
    data: unknown,
    mask: boolean | undefined,
    callback: ((error?: Error) => void) | undefined,
  ): void;
};

type WsSocket = {
  readonly readyState: number;
  readonly _sender: WsSender;
  readonly _pendingAutoPongs: number;
  on(event: string, listener: WsEventListener): WsSocket;
  once(event: string, listener: WsEventListener): WsSocket;
  ping(data?: unknown): void;
  terminate(): void;
  close(): void;
};

type WsSocketConstructor = {
  new (url: string, options?: Record<string, unknown>): WsSocket;
  readonly OPEN: number;
  readonly CLOSING: number;
  readonly CLOSED: number;
};

type WsServer = {
  on(event: string, listener: WsEventListener): WsServer;
  once(event: string, listener: WsEventListener): WsServer;
  close(callback?: (error?: Error) => void): void;
  address(): { port: number } | string | null;
};

type WsServerConstructor = new (options: { port: number; host?: string }) => WsServer;

type WsModule = {
  WebSocket: WsSocketConstructor;
  WebSocketServer: WsServerConstructor;
};

const wsModule = requireFromHere("ws") as WsModule;

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type IssueLike = { code: string };

type SafeParseOutcome = {
  success: boolean;
  error?: { issues: IssueLike[] };
};

type SyncSchema = {
  safeParse(input: unknown): SafeParseOutcome;
};

type AsyncSchema = {
  safeParseAsync(input: unknown): Promise<SafeParseOutcome>;
};

function expectRejectsOversized(
  build: (item: z.ZodString) => SyncSchema,
  tooManyInput: unknown,
  singleInput: unknown,
): void {
  const counter = { visits: 0 };
  const item = z.string().refine(() => {
    counter.visits += 1;
    return true;
  });
  const schema = build(item);

  const tooMany = schema.safeParse(tooManyInput);
  expect(tooMany.success).toBe(false);
  expect(tooMany.error?.issues.map((issue) => issue.code)).toContain("too_big");
  expect(counter.visits).toBe(0);

  counter.visits = 0;
  const single = schema.safeParse(singleInput);
  expect(single.success).toBe(true);
  expect(counter.visits).toBe(1);
}

async function expectRejectsOversizedAsync(
  build: (item: z.ZodString) => AsyncSchema,
  tooManyInput: unknown,
  singleInput: unknown,
): Promise<void> {
  const counter = { visits: 0 };
  const item = z.string().refine(async () => {
    counter.visits += 1;
    return true;
  });
  const schema = build(item);

  const tooMany = await schema.safeParseAsync(tooManyInput);
  expect(tooMany.success).toBe(false);
  expect(tooMany.error?.issues.map((issue) => issue.code)).toContain("too_big");
  expect(counter.visits).toBe(0);

  counter.visits = 0;
  const single = await schema.safeParseAsync(singleInput);
  expect(single.success).toBe(true);
  expect(counter.visits).toBe(1);
}

function withTimeout<T>(promise: Promise<T>, label: string, timeoutMs = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function waitForEvent(
  target: { once(event: string, listener: WsEventListener): unknown },
  event: string,
  label: string,
): Promise<unknown[]> {
  return withTimeout(
    new Promise<unknown[]>((resolve) => {
      target.once(event, (...args: unknown[]) => resolve(args));
    }),
    label,
  );
}

async function waitForCondition(
  check: () => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) {
      throw new Error(`${label} timed out after ${timeoutMs}ms`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function closeServer(server: WsServer, sockets: Array<WsSocket | undefined>): Promise<void> {
  for (const socket of sockets) {
    if (socket && socket.readyState !== wsModule.WebSocket.CLOSED) {
      try {
        socket.terminate();
      } catch {}
    }
  }
  await withTimeout(
    new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    }),
    "server close",
    2000,
  ).catch(() => {});
}

async function runNormalPingPong(): Promise<void> {
  const server = new wsModule.WebSocketServer({ port: 0, host: "127.0.0.1" });
  let serverSocket: WsSocket | undefined;
  let client: WsSocket | undefined;
  try {
    await waitForEvent(server, "listening", "server listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("unexpected WebSocket server address");
    }
    const connection = waitForEvent(server, "connection", "server connection");
    const wsClient = new wsModule.WebSocket(`ws://127.0.0.1:${address.port}`);
    client = wsClient;
    wsClient.on("error", () => {});
    await waitForEvent(wsClient, "open", "client open");
    const [serverSocketValue] = await connection;
    const wsServerSocket = serverSocketValue as WsSocket;
    serverSocket = wsServerSocket;
    wsServerSocket.on("error", () => {});

    const ping = waitForEvent(wsClient, "ping", "client ping");
    const pong = waitForEvent(wsServerSocket, "pong", "server pong");
    wsServerSocket.ping(Buffer.from("ping-payload"));
    const [pingData] = await ping;
    expect(Buffer.isBuffer(pingData) ? pingData.toString() : String(pingData)).toBe("ping-payload");
    await pong;

    const clientClosed = waitForEvent(wsClient, "close", "client close");
    const serverClosed = waitForEvent(wsServerSocket, "close", "server socket close");
    wsClient.close();
    await Promise.all([clientClosed, serverClosed]);
    await withTimeout(
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
      "server close",
    );
  } finally {
    await closeServer(server, [client, serverSocket]);
  }
}

async function runPendingPongBudget(): Promise<void> {
  const maxPending = 3;
  const server = new wsModule.WebSocketServer({ port: 0, host: "127.0.0.1" });
  let serverSocket: WsSocket | undefined;
  let client: WsSocket | undefined;
  try {
    await waitForEvent(server, "listening", "server listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("unexpected WebSocket server address");
    }
    const connection = waitForEvent(server, "connection", "server connection");
    const wsClient = new wsModule.WebSocket(`ws://127.0.0.1:${address.port}`, {
      autoPong: true,
      maxPendingAutoPongs: maxPending,
    });
    client = wsClient;
    wsClient.on("error", () => {});
    await waitForEvent(wsClient, "open", "client open");
    const [serverSocketValue] = await connection;
    const wsServerSocket = serverSocketValue as WsSocket;
    serverSocket = wsServerSocket;
    wsServerSocket.on("error", () => {});

    // Regression guard on ws internals: capture automatic-pong callbacks without
    // invoking them, simulating pongs that never finish flushing.
    const sender = wsClient._sender;
    let pongCalls = 0;
    const pongCallbacks: Array<((error?: Error) => void) | undefined> = [];
    sender.pong = (_data, _mask, callback) => {
      pongCalls += 1;
      pongCallbacks.push(callback);
    };

    let pingsObserved = 0;
    wsClient.on("ping", () => {
      pingsObserved += 1;
    });

    for (let index = 1; index <= maxPending; index += 1) {
      const ping = waitForEvent(wsClient, "ping", `client ping ${index}`);
      wsServerSocket.ping(Buffer.from(`ping-${index}`));
      await ping;
      expect(pongCalls).toBe(index);
      expect(pingsObserved).toBe(index);
    }

    const finalPing = waitForEvent(wsClient, "ping", `client ping ${maxPending + 1}`);
    wsServerSocket.ping(Buffer.from("ping-final"));
    await finalPing;

    expect(pongCalls).toBe(maxPending);
    expect(pingsObserved).toBe(maxPending + 1);
    await waitForCondition(
      () => wsClient.readyState !== wsModule.WebSocket.OPEN,
      "client termination",
    );
    expect([wsModule.WebSocket.CLOSING, wsModule.WebSocket.CLOSED]).toContain(wsClient.readyState);
    expect(wsClient._pendingAutoPongs).toBe(maxPending);
    expect(pongCallbacks).toHaveLength(maxPending);

    for (const callback of pongCallbacks) callback?.();
    expect(wsClient._pendingAutoPongs).toBe(0);
  } finally {
    await closeServer(server, [client, serverSocket]);
  }
}

describe("dependency runtime guards", () => {
  it("glob ignore and literal matching keep bounded semantics", () => {
    const minimatchVersion = (requireFromGlob("minimatch/package.json") as { version: string })
      .version;
    expect(minimatchVersion.split(".")[0]).toBe("11");

    const dir = createTempDir("livemaid-glob-");
    const fileNames = [
      "secret.txt",
      "!secret.txt",
      "#notes.md",
      "plain.txt",
      "a1.txt",
      "a2.txt",
      "x{a,b}.txt",
      "xa.txt",
      "xb.txt",
      "ordinary.tmp",
      "cap-a.tmp",
      "cap-b.tmp",
      "cap-c.tmp",
    ];
    for (const name of fileNames) {
      fs.writeFileSync(path.join(dir, name), "");
    }

    expect(globSync("*", { cwd: dir }).sort()).toEqual([...fileNames].sort());

    const withoutBang = globSync("*", {
      cwd: dir,
      ignore: ["!secret.txt"],
    }).sort();
    expect(withoutBang).toContain("secret.txt");
    expect(withoutBang).not.toContain("!secret.txt");

    const withoutHash = globSync("*", {
      cwd: dir,
      ignore: ["#notes.md"],
    }).sort();
    expect(withoutHash).not.toContain("#notes.md");
    expect(withoutHash).toContain("plain.txt");

    const withoutTmp = globSync("*", {
      cwd: dir,
      ignore: ["*.tmp"],
    }).sort();
    expect(withoutTmp).not.toContain("ordinary.tmp");
    expect(withoutTmp).toContain("secret.txt");
    expect(withoutTmp).toContain("plain.txt");

    const escapedBracePattern = String.raw`x\{a,b\}.txt`;
    expect(globSync(escapedBracePattern, { cwd: dir })).toEqual(["x{a,b}.txt"]);

    const escapedBrace = new Minimatch(escapedBracePattern);
    expect(escapedBrace.match("x{a,b}.txt")).toBe(true);
    expect(escapedBrace.match("xa.txt")).toBe(false);
    expect(escapedBrace.match("xb.txt")).toBe(false);

    // In minimatch 11, magicalBraces only changes hasMagic(); literal braces
    // still require escaping in the pattern.
    const magicalWin32 = new Minimatch("x{a,b}.txt", {
      magicalBraces: true,
      platform: "win32",
    });
    expect(magicalWin32.hasMagic()).toBe(true);
    expect(magicalWin32.set).toHaveLength(2);
    expect(magicalWin32.match("xa.txt")).toBe(true);
    expect(magicalWin32.match("xb.txt")).toBe(true);
    expect(magicalWin32.match("x{a,b}.txt")).toBe(false);

    const plainWin32 = new Minimatch("x{a,b}.txt", { platform: "win32" });
    expect(plainWin32.hasMagic()).toBe(false);
    expect(plainWin32.match("xa.txt")).toBe(true);
    expect(plainWin32.match("x{a,b}.txt")).toBe(false);

    const win32Escaped = new Minimatch(escapedBracePattern, {
      platform: "win32",
    });
    expect(win32Escaped.match("x{a,b}.txt")).toBe(true);
    expect(win32Escaped.match("xa.txt")).toBe(false);

    expect(minimatchModule.escape("!secret.txt")).toBe(String.raw`\!secret.txt`);
    expect(minimatchModule.unescape(minimatchModule.escape("!secret.txt"))).toBe("!secret.txt");
    expect(minimatchModule.escape("#notes.md")).toBe(String.raw`\#notes.md`);
    expect(minimatchModule.unescape(minimatchModule.escape("#notes.md"))).toBe("#notes.md");
    expect(minimatchModule.escape("x{a,b}.txt", { magicalBraces: true })).toBe(escapedBracePattern);

    const capped = new Minimatch("{a,b,c,d,e}", { braceExpandMax: 2 });
    expect(capped.set).toHaveLength(2);
    expect(capped.match("a")).toBe(true);
    expect(capped.match("b")).toBe(true);
    expect(capped.match("c")).toBe(false);
    expect(new Minimatch("{a,b,c,d,e}", {}).set).toHaveLength(5);

    let optimizationError: unknown;
    try {
      new Minimatch("{a,b,c,d,e,f,g,h}/**/../x/y", {
        optimizationLevel: 2,
        braceExpandMax: 8,
      });
    } catch (error) {
      optimizationError = error;
    }
    expect(optimizationError).toBeInstanceOf(RangeError);
    expect(String((optimizationError as Error).message)).toContain("optimizationLevel 2");

    expect(new Glob("*", { cwd: dir }).braceExpandMax).toBe(10_000);

    const cappedIgnore = globSync("*", {
      cwd: dir,
      ignore: ["{cap-a,cap-b,cap-c}.tmp"],
      braceExpandMax: 2,
    }).sort();
    expect(cappedIgnore).not.toContain("cap-a.tmp");
    expect(cappedIgnore).not.toContain("cap-b.tmp");
    expect(cappedIgnore).toContain("cap-c.tmp");

    let globIgnoreError: unknown;
    try {
      globSync("*", {
        cwd: dir,
        ignore: ["{x,y,z,q}/**/../a/b"],
        braceExpandMax: 2,
      });
    } catch (error) {
      globIgnoreError = error;
    }
    expect(globIgnoreError).toBeInstanceOf(RangeError);
    expect(String((globIgnoreError as Error).message)).toContain("optimizationLevel 2");
  });

  it("oversized constrained collections reject before visiting elements", async () => {
    expectRejectsOversized((item) => z.array(item).max(1), ["a", "b"], ["a"]);
    expectRejectsOversized((item) => z.array(item).length(1), ["a", "b"], ["a"]);
    expectRejectsOversized((item) => z.set(item).max(1), new Set(["a", "b"]), new Set(["a"]));
    expectRejectsOversized((item) => z.set(item).size(1), new Set(["a", "b"]), new Set(["a"]));
    expectRejectsOversized(
      (item) => z.map(z.string(), item).max(1),
      new Map([
        ["a", "v1"],
        ["b", "v2"],
      ]),
      new Map([["a", "v1"]]),
    );
    expectRejectsOversized(
      (item) => z.map(z.string(), item).size(1),
      new Map([
        ["a", "v1"],
        ["b", "v2"],
      ]),
      new Map([["a", "v1"]]),
    );

    await expectRejectsOversizedAsync((item) => z.array(item).max(1), ["a", "b"], ["a"]);
    await expectRejectsOversizedAsync(
      (item) => z.set(item).max(1),
      new Set(["a", "b"]),
      new Set(["a"]),
    );
    await expectRejectsOversizedAsync(
      (item) => z.map(z.string(), item).max(1),
      new Map([
        ["a", "v1"],
        ["b", "v2"],
      ]),
      new Map([["a", "v1"]]),
    );

    const counter = { visits: 0 };
    const unconstrained = z.array(
      z.string().refine(() => {
        counter.visits += 1;
        return true;
      }),
    );
    const parsed = unconstrained.safeParse(["a", "b", "c"]);
    expect(parsed.success).toBe(true);
    expect(counter.visits).toBe(3);
  });

  it("automatic pong responses have a finite pending budget", async () => {
    await runNormalPingPong();
    await runPendingPongBudget();
  });
});
