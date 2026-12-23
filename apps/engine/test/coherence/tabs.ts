import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { BunServices } from "@effect/platform-bun";
import { privateDisplay } from "@ownmcp/browser/display";
import { locate } from "@ownmcp/browser/locator";
import { accountLayout } from "@ownmcp/browser/profile";
import type { Generation } from "@ownmcp/browser/supervisor";
import type { SessionRequest } from "@ownmcp/core/executor";
import { type CompiledRecipe, validateRecipe } from "@ownmcp/format/document";
import { Context, Effect, Layer, Option, Result, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { AccountSource, type Enrolled, Recipes } from "../../src/accounts.ts";
import { layerCandidates } from "../../src/candidates.ts";
import { AccountLease } from "../../src/dispatch.ts";
import { type Instrument, layerChromeLease } from "../../src/lease.ts";
import { FenceStore } from "../../src/platform.ts";
import type { Browser, Layer as Reading } from "./compare.ts";
import { probePath, probeSubject, reported, type Visit } from "./servers.ts";

export type Reader = "anonymous" | "signed in";

export type Fault = {
  readonly arguments?: ReadonlyArray<string>;
  readonly executable?: string;
  readonly call?: (chrome: Generation) => Generation["call"];
  readonly whileCounting?: (chrome: Generation, sessionId: string) => Effect.Effect<unknown, unknown>;
};

export type Opened = { readonly layer: Reading; readonly origin: string; readonly open: () => Visit; readonly arguments: ReadonlyArray<string> };

export type Read = { readonly report: unknown; readonly browser: Browser };

const integration = "coherence";

const recipeOf = (origin: string, reader: Reader): CompiledRecipe => {
  const probe = {
    origin,
    method: "GET",
    path: probePath,
    input: { type: "object" },
    projection: { version: "#/http_version" },
    output: { schema: { type: "object", properties: { version: { type: "string" } }, required: ["version"] } },
    effect: "read",
    class: "read",
    weight: 1,
    route: "all",
    ...(reader === "anonymous" ? {} : { subject: "#/http_version" }),
  };
  const document = {
    format: "ownmcp.recipe",
    version: 1,
    id: integration,
    name: "Coherence",
    logo: "icon.svg",
    brandColor: "#2E7D5B",
    operations: { probe },
    tools: { read_version: { description: "Reads the protocol version.", task: { kind: "single", operation: "probe" } } },
    auth: { kind: reader === "anonymous" ? "anonymous" : "browserSession", probe: "probe" },
    limits: { classes: { read: { window: "utcDay", recommended: 500, maximum: 1000 } }, routes: { all: { perMinute: 30 } }, accountPerDay: 2000 },
  };
  return Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(document))));
};

const isChrome = (args: ReadonlyArray<ChildProcess.StandardCommand["args"][number]>) => args.includes("--remote-debugging-pipe");

const spawnerWith = (added: ReadonlyArray<string>, executable: string | undefined, started: (executable: string, args: ReadonlyArray<string>) => void) =>
  Layer.effect(ChildProcessSpawner.ChildProcessSpawner)(
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (inner) =>
      ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || !isChrome(command.args)) return inner.spawn(command);
        const [program, args] = [executable ?? command.command, [...command.args.map(String), ...added]];
        started(program, args);
        return inner.spawn(ChildProcess.make(program, args, command.options));
      }),
    ),
  ).pipe(Layer.provideMerge(BunServices.layer));

export const readTab = async (reader: Reader, tab: Opened, fault: Fault = {}): Promise<Read> => {
  const root = mkdtempSync("/tmp/ownmcp-coherence-");
  const account = reader === "anonymous" ? "open" : "session";
  const recipe = recipeOf(tab.origin, reader);
  const enrolled: Enrolled = { account, integration, connection: 1, paused: false, folder: account, bindings: reader === "anonymous" ? [] : [{ origin: tab.origin, subject: probeSubject }] };
  const request: SessionRequest = { account, operation: "probe", method: "GET", url: probePath, ...(reader === "anonymous" ? {} : { subject: { reply: ["http_version"] } }) };
  let browser: Browser | undefined;
  const bound: { chrome?: Generation; sessionId?: string } = {};
  const instrument: Instrument = (_, chrome) =>
    Effect.sync(() => {
      const call = fault.call?.(chrome) ?? chrome.call;
      bound.chrome = chrome;
      return {
        ...chrome,
        call: (method, params, sessionId, within) => {
          if (sessionId !== undefined) bound.sessionId = sessionId;
          return call(method, params, sessionId, within);
        },
      };
    });
  const lease = layerChromeLease(root, undefined, undefined, instrument).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AccountSource)({ device: "coherence", known: Effect.succeed([]), current: Effect.succeed([enrolled]), changes: Stream.make([enrolled]) }),
        Layer.succeed(Recipes)({ of: () => Option.some(recipe), logoOf: () => Option.none() }),
        Layer.succeed(FenceStore)({ open: Effect.succeed(true), opened: Effect.void, use: () => Effect.fail({ _tag: "StoreLocked" }) }),
        layerCandidates,
        spawnerWith([...tab.arguments, ...(fault.arguments ?? [])], fault.executable, (executable, args) => (browser = { name: reader, layer: tab.layer, executable, arguments: args })),
      ),
    ),
  );
  const bind = Effect.gen(function* () {
    const leases = Context.get(yield* Layer.build(lease), AccountLease);
    const executor = yield* leases.leaseOf(account).acquire(tab.origin);
    yield* executor.read(request);
  });
  try {
    if (reader === "signed in") {
      tab.open();
      await Effect.runPromise(Effect.scoped(bind));
    }
    const visit = tab.open();
    const report = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* bind;
          visit.release();
          const { whileCounting } = fault;
          const { chrome, sessionId } = bound;
          if (whileCounting !== undefined && chrome !== undefined && sessionId !== undefined) yield* Effect.andThen(Effect.promise(() => visit.counting), whileCounting(chrome, sessionId));
          return yield* Effect.promise(() => reported(visit));
        }),
      ),
    );
    if (browser === undefined) throw new Error("The lease started no Chrome.");
    return { report, browser };
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
};

const ended = async (child: ReturnType<typeof spawn>, exited: Promise<unknown>) => {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {}
    await Promise.race([exited, Bun.sleep(10_000)]);
  }
};

const ordinaryDisplay = (root: string) => (process.platform === "linux" ? privateDisplay(accountLayout(root, "reference")) : Effect.succeed({}));

const session = ["WAYLAND_DISPLAY", "XDG_SESSION_TYPE"];

export const ordinaryChrome = async (tab: Opened): Promise<Read> => {
  const root = mkdtempSync("/tmp/ownmcp-coherence-");
  const visit = tab.open();
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { executable } = yield* locate;
          const display = yield* ordinaryDisplay(root);
          const args = [`--user-data-dir=${path.join(root, "profile")}`, "--no-first-run", "--no-default-browser-check", ...tab.arguments, `${tab.origin}/`];
          const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !session.includes(name)));
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const child = spawn(executable, args, { detached: true, stdio: "ignore", env: { ...inherited, ...display } });
              const exited = new Promise((resolve) => child.once("exit", resolve));
              return { child, exited };
            }),
            ({ child, exited }) => Effect.promise(() => ended(child, exited)),
          );
          visit.release();
          const report = yield* Effect.promise(() => reported(visit));
          return { report, browser: { name: "reference", layer: tab.layer, executable, arguments: args } };
        }),
      ).pipe(Effect.provide(BunServices.layer)),
    );
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
};
