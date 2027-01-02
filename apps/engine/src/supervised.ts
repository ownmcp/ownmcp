import { createHash, timingSafeEqual } from "node:crypto";
import { type AccountNeeds, type AssistantArrival, control, type FolderOpened, type RegistryState } from "@ownmcp.dev/actions/control";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { lines } from "@ownmcp.dev/front/lines";
import { Context, Deferred, Duration, Effect, Layer, Redacted, Schedule, Stream } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

export type SupervisorChannel = {
  readonly announce: (endpoint: string) => Effect.Effect<void>;
  readonly ended: Effect.Effect<void>;
  readonly isApp: (key: Redacted.Redacted<string> | undefined) => boolean;
};

export const SupervisorChannel = Context.Reference<SupervisorChannel>("ownmcp/engine/SupervisorChannel", {
  defaultValue: () => ({ announce: () => Effect.void, ended: Effect.never, isApp: () => false }),
});

export type ShellControl = {
  readonly present: boolean;
  readonly autostart: Effect.Effect<boolean, CatalogError>;
  readonly setAutostart: (enabled: boolean) => Effect.Effect<boolean, CatalogError>;
  readonly updates: Effect.Effect<boolean, CatalogError>;
  readonly setUpdates: (enabled: boolean) => Effect.Effect<boolean, CatalogError>;
  readonly registry: Effect.Effect<RegistryState, CatalogError>;
  readonly refreshRegistry: Effect.Effect<RegistryState, CatalogError>;
  readonly need: (needs: AccountNeeds) => Effect.Effect<void, CatalogError>;
  readonly busy: (busy: boolean) => Effect.Effect<void, CatalogError>;
  readonly arrived: (arrival: AssistantArrival) => Effect.Effect<void, CatalogError>;
  readonly openFolder: (folder: string) => Effect.Effect<FolderOpened, CatalogError>;
};

const noShell: CatalogError = { _tag: "DesktopAppNotRunning" };

export const ShellControl = Context.Reference<ShellControl>("ownmcp/engine/ShellControl", {
  defaultValue: () => ({
    present: false,
    autostart: Effect.fail(noShell),
    setAutostart: () => Effect.fail(noShell),
    updates: Effect.fail(noShell),
    setUpdates: () => Effect.fail(noShell),
    registry: Effect.fail(noShell),
    refreshRegistry: Effect.fail(noShell),
    need: () => Effect.fail(noShell),
    busy: () => Effect.fail(noShell),
    arrived: () => Effect.fail(noShell),
    openFolder: () => Effect.fail(noShell),
  }),
});

const lost: CatalogError = { _tag: "OutcomeUnknown" };

const answered = <A, E extends { readonly _tag: string }>(call: Effect.Effect<A, E>, refused: CatalogError) =>
  call.pipe(
    Effect.mapError((error): CatalogError => (error._tag === "SettingRefused" ? refused : lost)),
    Effect.catchDefect(() => Effect.fail(lost)),
  );

const busyWithin = Duration.seconds(5);

export const supervisorRecordBytes = 65_536;

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export const supervisorRecords = <E>(bytes: Stream.Stream<Uint8Array, E>) => Stream.map(lines(bytes, supervisorRecordBytes), (line) => decoder.decode(line).replace(/\r?\n$/u, ""));

const keyWord = "key ";

const digestOf = (key: Redacted.Redacted<string>) => createHash("sha256").update(Redacted.value(key)).digest();

const appKey = () => {
  let held: Uint8Array | undefined;
  return {
    hold: (key: string) => void (held ??= digestOf(Redacted.make(key))),
    isApp: (key: Redacted.Redacted<string> | undefined) => held !== undefined && key !== undefined && timingSafeEqual(held, digestOf(key)),
  };
};

export type SupervisorPipes = {
  readonly input: () => ReadableStream<Uint8Array>;
  readonly output: (bytes: string | Uint8Array) => Promise<void>;
};

export const supervisorChannelOver = ({ input, output }: SupervisorPipes) =>
  Effect.gen(function* () {
    const say = (line: string) => Effect.promise(() => output(`${line}\n`));
    const ended = yield* Deferred.make<void>();
    const announced = yield* Deferred.make<void>();
    const replies = new TransformStream<Uint8Array, Uint8Array>();
    const forward = replies.writable.getWriter();
    const encoder = new TextEncoder();
    const records = supervisorRecords(Stream.fromReadableStream({ evaluate: input, onError: () => "stdin failed" }));
    const { hold, isApp } = appKey();
    const route = (line: string) => {
      if (line === "ping") return say("pong");
      return line.startsWith(keyWord) ? Effect.sync(() => hold(line.slice(keyWord.length))) : Effect.promise(() => forward.write(encoder.encode(`${line}\n`)));
    };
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
    const asked = <A, E extends { readonly _tag: string }>(call: Effect.Effect<A, E>, refused: CatalogError = lost) => Effect.andThen(Deferred.await(announced), answered(call, refused));
    const setting = <E extends { readonly _tag: string }>(name: string, call: Effect.Effect<{ readonly enabled: boolean }, E>) => Effect.map(asked(call, { _tag: "SettingRefused", setting: name }), ({ enabled }) => enabled);
    const shell: ShellControl = {
      present: true,
      autostart: setting("autostart", client("autostart.show", {})),
      setAutostart: (enabled) => setting("autostart", client("autostart.set", { enabled })),
      updates: setting("updates", client("updates.show", {})),
      setUpdates: (enabled) => setting("updates", client("updates.set", { enabled })),
      registry: asked(client("registry.show", {})),
      refreshRegistry: asked(client("registry.refresh", {})),
      need: (needs) => Effect.asVoid(asked(client("accounts.need", needs))),
      busy: (busy) => Effect.asVoid(asked(Effect.timeout(client("engine.busy", { busy }), busyWithin))),
      arrived: (arrival) => Effect.asVoid(asked(client("assistant.arrived", arrival))),
      openFolder: (folder) => asked(client("folder.open", { folder })),
    };
    return { channel: { announce: (endpoint) => Effect.asVoid(Effect.andThen(say(`ready ${endpoint}`), Deferred.succeed(announced, undefined))), ended: Deferred.await(ended), isApp } satisfies SupervisorChannel, shell };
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

export const underSupervisor = <A, E, R>(daemon: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.flatMap(supervisorChannel, ({ channel, shell }) => daemon.pipe(Effect.provideService(SupervisorChannel, channel), Effect.provideService(ShellControl, shell))));
