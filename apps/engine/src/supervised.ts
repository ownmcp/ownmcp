import { control } from "@ownmcp/actions/control";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { lines } from "@ownmcp/front/lines";
import { Context, Deferred, Duration, Effect, Layer, Schedule, Stream } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

export type SupervisorChannel = {
  readonly announce: (endpoint: string) => Effect.Effect<void>;
  readonly ended: Effect.Effect<void>;
};

export const SupervisorChannel = Context.Reference<SupervisorChannel>("ownmcp/engine/SupervisorChannel", {
  defaultValue: () => ({ announce: () => Effect.void, ended: Effect.never }),
});

export type ShellControl = {
  readonly present: boolean;
  readonly autostart: Effect.Effect<boolean, CatalogError>;
  readonly setAutostart: (enabled: boolean) => Effect.Effect<boolean, CatalogError>;
};

const noShell: CatalogError = { _tag: "DesktopAppNotRunning" };

export const ShellControl = Context.Reference<ShellControl>("ownmcp/engine/ShellControl", {
  defaultValue: () => ({ present: false, autostart: Effect.fail(noShell), setAutostart: () => Effect.fail(noShell) }),
});

const refused: CatalogError = { _tag: "SettingRefused", setting: "autostart" };

const lost: CatalogError = { _tag: "OutcomeUnknown" };

const answered = <E extends { readonly _tag: string }>(call: Effect.Effect<{ readonly enabled: boolean }, E>) =>
  call.pipe(
    Effect.map(({ enabled }) => enabled),
    Effect.mapError((error): CatalogError => (error._tag === "SettingRefused" ? refused : lost)),
    Effect.catchDefect(() => Effect.fail(lost)),
  );

export const supervisorRecordBytes = 65_536;

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export const supervisorRecords = <E>(bytes: Stream.Stream<Uint8Array, E>) => Stream.map(lines(bytes, supervisorRecordBytes), (line) => decoder.decode(line).replace(/\r?\n$/u, ""));

export type SupervisorPipes = {
  readonly input: () => ReadableStream<Uint8Array>;
  readonly output: (bytes: string | Uint8Array) => Promise<void>;
};

export const supervisorChannelOver = ({ input, output }: SupervisorPipes) =>
  Effect.gen(function* () {
    const say = (line: string) => Effect.promise(() => output(`${line}\n`));
    const ended = yield* Deferred.make<void>();
    const replies = new TransformStream<Uint8Array, Uint8Array>();
    const forward = replies.writable.getWriter();
    const encoder = new TextEncoder();
    const records = supervisorRecords(Stream.fromReadableStream({ evaluate: input, onError: () => "stdin failed" }));
    const route = (line: string) => (line === "ping" ? say("pong") : Effect.promise(() => forward.write(encoder.encode(`${line}\n`))));
    yield* Effect.forkScoped(
      Stream.runForEach(records, route).pipe(
        Effect.ignore,
        Effect.ensuring(Effect.promise(() => forward.close().catch(() => undefined))),
        Effect.ensuring(Deferred.succeed(ended, undefined)),
      ),
    );
    const requests = new WritableStream<Uint8Array>({ write: (chunk) => output(chunk) });
    const socket = yield* Socket.fromTransformStream(Effect.succeed({ readable: replies.readable, writable: requests }));
    const protocol = Layer.effect(RpcClient.Protocol)(RpcClient.makeProtocolSocket({ pingTimeout: Duration.infinity, retryPolicy: Schedule.recurs(0) })).pipe(
      Layer.provide(RpcSerialization.layerNdJsonRpc()),
      Layer.provide(Layer.succeed(Socket.Socket)(socket)),
    );
    const client = yield* Effect.provide(RpcClient.make(control, { flatten: true }), yield* Layer.build(protocol));
    const shell: ShellControl = {
      present: true,
      autostart: answered(client("autostart.show", {})),
      setAutostart: (enabled) => answered(client("autostart.set", { enabled })),
    };
    return { channel: { announce: (endpoint) => say(`ready ${endpoint}`), ended: Deferred.await(ended) } satisfies SupervisorChannel, shell };
  });

export const supervisorChannel = Effect.suspend(() => {
  const stdout = Bun.stdout.writer();
  return supervisorChannelOver({
    input: () => Bun.stdin.stream(),
    output: async (bytes) => {
      stdout.write(bytes);
      await stdout.flush();
    },
  });
});
