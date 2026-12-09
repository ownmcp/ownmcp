import { dlopen, FFIType, type Pointer } from "bun:ffi";
import { lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import { type Duration, Effect, Layer, Option } from "effect";
import { credentialAttributes, type CredentialRef, Credentials, found, type Lookup, unavailable } from "./credential.ts";

export type Pause = "afterSearch" | "beforeCreate";

export interface Provider {
  readonly owner: string | undefined;
  readonly backend: string | undefined;
  readonly algorithms: string | undefined;
}

export interface Request {
  readonly op: "lookup" | "create";
  readonly attributes: Readonly<Record<string, string>>;
  readonly key: Uint8Array | undefined;
  readonly cancellable: number;
  readonly lockFile: string | undefined;
  readonly pauses: readonly Pause[];
  readonly gate: SharedArrayBuffer;
  readonly dropCreateReply: boolean;
}

export type Answer = { readonly _tag: "Found"; readonly bytes: Uint8Array } | Exclude<Lookup, { readonly _tag: "Found" }>;

export type Reply = { readonly paused: Pause; readonly turn: number } | { readonly lookup: Answer; readonly provider: Provider };

const lookupOf = (answer: Answer): Lookup => (answer._tag === "Found" ? found(answer.bytes) : answer);

export interface Settled {
  readonly lookup: Lookup;
  readonly afterCancelMs: number | undefined;
}

export interface LinuxOptions {
  readonly bound?: Duration.Input;
  readonly pause?: Partial<Record<Pause, Effect.Effect<void>>>;
  readonly dropCreateReply?: boolean;
  readonly provider?: (provider: Provider) => void;
  readonly settled?: (settled: Settled) => void;
}

const openGio = () =>
  dlopen("libgio-2.0.so.0", {
    g_cancellable_new: { args: [], returns: FFIType.ptr },
    g_cancellable_cancel: { args: [FFIType.ptr], returns: FFIType.void },
    g_object_unref: { args: [FFIType.ptr], returns: FFIType.void },
  }).symbols;

let opened: ReturnType<typeof openGio> | undefined;

const gio = () => (opened ??= openGio());

const privateDirectory = (directory: string) => {
  const found = lstatSync(directory, { throwIfNoEntry: false });
  return found !== undefined && found.isDirectory() && found.uid === process.getuid?.() && (found.mode & 0o077) === 0;
};

const lockFileOf = (runtime = process.env["XDG_RUNTIME_DIR"]) => {
  if (runtime === undefined || !path.isAbsolute(runtime) || !privateDirectory(runtime)) return undefined;
  const directory = path.join(runtime, "ownmcp");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return privateDirectory(directory) ? path.join(directory, "credential.lock") : undefined;
};

const workerUrl = new URL("./credential-linux-worker.ts", import.meta.url);

const indeterminate = unavailable("Indeterminate");

const pausesOf = (pause: LinuxOptions["pause"]) => (["afterSearch", "beforeCreate"] as const).filter((name) => pause?.[name] !== undefined);

const inWorker = (api: ReturnType<typeof openGio>, cancellable: Pointer | bigint, worker: Worker, request: Omit<Request, "cancellable" | "gate">, options: LinuxOptions) => {
  const gate = new SharedArrayBuffer(4);
  const turn = new Int32Array(gate);
  let cancelledAt: number | undefined;
  const finish = (lookup: Lookup) => {
    worker.terminate();
    api.g_object_unref(cancellable);
    options.settled?.({ lookup, afterCancelMs: cancelledAt === undefined ? undefined : Date.now() - cancelledAt });
  };
  return Effect.callback<Lookup>((resume) => {
    worker.onmessage = ({ data }: MessageEvent<Reply>) => {
      if ("paused" in data) {
        void Effect.runPromise(options.pause?.[data.paused] ?? Effect.void).then(() => {
          Atomics.store(turn, 0, data.turn);
          Atomics.notify(turn, 0);
        });
        return;
      }
      options.provider?.(data.provider);
      const lookup = lookupOf(data.lookup);
      finish(lookup);
      resume(Effect.succeed(lookup));
    };
    worker.onerror = () => {
      finish(indeterminate);
      resume(Effect.succeed(indeterminate));
    };
    worker.postMessage({ ...request, cancellable: Number(cancellable), gate } satisfies Request);
    return Effect.sync(() => {
      cancelledAt = Date.now();
      api.g_cancellable_cancel(cancellable);
    });
  });
};

const run = (op: Request["op"], ref: CredentialRef, key: Uint8Array | undefined, options: LinuxOptions) =>
  Effect.gen(function* () {
    const api = yield* Effect.try({ try: gio, catch: () => indeterminate });
    const cancellable = api.g_cancellable_new();
    if (cancellable === null) return indeterminate;
    const started = yield* Effect.try({
      try: () => ({
        request: {
          op,
          attributes: credentialAttributes(ref),
          key,
          lockFile: op === "create" ? lockFileOf() : undefined,
          pauses: pausesOf(options.pause),
          dropCreateReply: options.dropCreateReply ?? false,
        },
        worker: new Worker(workerUrl),
      }),
      catch: () => indeterminate,
    }).pipe(Effect.tapError(() => Effect.sync(() => api.g_object_unref(cancellable))));
    return yield* inWorker(api, cancellable, started.worker, started.request, options).pipe(
      Effect.timeoutOption(options.bound ?? "5 seconds"),
      Effect.map(Option.getOrElse(() => indeterminate)),
    );
  }).pipe(Effect.orElseSucceed(() => indeterminate));

export const layerLinux = (options: LinuxOptions = {}) =>
  Layer.succeed(Credentials)({
    lookup: (ref) => run("lookup", ref, undefined, options),
    create: (ref, key) => run("create", ref, key, options),
  });
