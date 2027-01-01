import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Registration } from "@ownmcp.dev/contracts/grant";
import { classOf } from "@ownmcp.dev/core/log";
import { mcpPath } from "@ownmcp.dev/front/server";
import { type CredentialRef, credentialId, Credentials, layerFor, removedWith } from "@ownmcp.dev/mirror/credential";
import { Cause, Console, Deferred, Effect, Layer, Option, Result, Schema } from "effect";
import { Command, Argument, Flag } from "effect/cli";
import { callAt } from "./cli.ts";
import { described, type RouteDriver } from "./daemon.ts";
import { dataDirectory, type Endpoint, pipeOf, socketIn } from "./endpoint.ts";
import { engineFence } from "./fence-file.ts";
import { probeTools } from "./probe-projection.ts";
import { openStandIn } from "./probe-stand-in.ts";
import { ShellControl, SupervisorChannel, underSupervisor } from "./supervised.ts";
import { system } from "./system.ts";
import type { Owner } from "./tailscale-route/issuer/binding.ts";
import { IssuerStore } from "./tailscale-route/issuer/issuer.ts";
import { serveDriver } from "./tailscale-route/serve/driver.ts";
import { ServeHost } from "./tailscale-route/serve/host.ts";
import type { RouteDriven } from "./tailscale-route/serve/switch.ts";
import type { EngineTool, Toolbox } from "./tools.ts";
import { currentUserSid } from "./windows/pipe.ts";

export class ProbeRefused extends Schema.TaggedError<ProbeRefused>()("ProbeRefused", { message: Schema.String }) {}

const refused = (message: string) => new ProbeRefused({ message });

const defaultHost = "probe-device.probe-net.ts.net";

const isIssuer = Schema.is(Registration.fields.issuer);

const addressOf = (host: string) => {
  const address = `https://${host}`;
  return isIssuer(address) && URL.canParse(address) ? Effect.succeed(new URL(address)) : refused(`--host takes the name of a device in a tailnet in lower case, such as ${defaultHost}, with a port of 1 to 65535 or without one.`);
};

const Note = Schema.Struct({ keys: Schema.Array(Schema.Struct({ purpose: Schema.Literals(["mirror", "journal", "capture", "issuer"]), account: Schema.String, generation: Schema.String })) });

const noteCodec = Schema.fromJsonString(Note);

const noteIn = (folder: string) => path.join(folder, "probe-issuer.json");

const readNote = (folder: string) => Schema.decodeUnknownSync(noteCodec)(fs.readFileSync(noteIn(folder), "utf8"));

const writeNote = (folder: string, note: typeof Note.Type) => fs.writeFileSync(noteIn(folder), Schema.encodeSync(noteCodec)(note), { mode: 0o600 });

const realOf = (folder: string): string => {
  const parent = path.dirname(folder);
  return fs.existsSync(folder) || parent === folder ? fs.realpathSync.native(folder) : path.join(realOf(parent), path.basename(folder));
};

const holds = (outer: string, inner: string) => {
  const way = path.relative(outer, inner);
  return way === "" || (way !== ".." && !way.startsWith(`..${path.sep}`) && !path.isAbsolute(way));
};

const ownFolder = (given: string) =>
  Effect.gen(function* () {
    const [folder, real] = [realOf(path.resolve(given)), realOf(yield* dataDirectory)];
    if (holds(folder, real) || holds(real, folder)) return yield* refused("This folder is the data folder of OwnMCP, holds it or lies in it. Name a folder of its own.");
    if (!fs.existsSync(noteIn(folder))) {
      if (fs.existsSync(folder) && (!fs.statSync(folder).isDirectory() || fs.readdirSync(folder).length > 0)) return yield* refused("This folder holds files that no earlier run of this probe made. Name a new one.");
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (system !== "win32") fs.chmodSync(folder, 0o700);
      writeNote(folder, { keys: [] });
    }
    return folder;
  });

const nameOf = (folder: string) => `probe-${createHash("sha256").update(folder).digest("hex").slice(0, 16)}`;

const targetOf = (folder: string): Endpoint => (system === "win32" ? pipeOf(`ownmcp-${nameOf(folder)}`, currentUserSid()) : socketIn(folder));

const noRun = refused("No run of this probe answers over this folder. Start one, or name the folder of a probe that runs.");

export const callProbe = (given: string) =>
  callAt(
    Effect.suspend(() => {
      const folder = realOf(path.resolve(given));
      return fs.existsSync(noteIn(folder)) ? Effect.succeed(targetOf(folder)) : noRun;
    }),
    noRun,
  );

const accountPrefix = (folder: string) => `${nameOf(folder)}.`;

const ownKeys = (folder: string) => (credentials: Credentials["Service"]): Credentials["Service"] => {
  const own = (ref: CredentialRef): CredentialRef => ({ ...ref, account: `${accountPrefix(folder)}${ref.account}` });
  const noted = (ref: CredentialRef) =>
    Effect.sync(() => {
      const { keys } = readNote(folder);
      if (!keys.some((held) => credentialId(held) === credentialId(ref))) writeNote(folder, { keys: [...keys, ref] });
    });
  return {
    keyring: credentials.keyring,
    lookup: (ref) => Effect.tap(credentials.lookup(own(ref)), ({ _tag }) => (_tag === "Missing" ? Effect.void : noted(own(ref)))),
    create: (ref, key) => Effect.andThen(noted(own(ref)), credentials.create(own(ref), key)),
    remove: (ref) => credentials.remove(own(ref)),
  };
};

export const forgotten = (folder: string) =>
  Effect.gen(function* () {
    const { keys } = readNote(folder);
    if (!keys.every(({ account }) => account.startsWith(accountPrefix(folder)))) return yield* refused("The note in this folder names a key that no run of this probe over this folder made. Every key stays.");
    const fence = yield* engineFence(folder);
    if (fence._tag === "Held") return yield* refused("A run of this probe uses this folder. Every key stays. End that run first.");
    if (fence._tag === "Unknown") return yield* refused(`Whether a run of this probe uses this folder stays unknown: ${fence.reason}. Every key stays.`);
    const removed = yield* Effect.forEach(keys, removedWith(yield* Credentials)).pipe(
      Effect.mapError((error) => refused(`The credential store of this system refused to remove a key: ${described(error)}. The note still names every key. Unlock the store and run --forget again.`)),
    );
    writeNote(folder, { keys: [] });
    yield* emit({ name: "issuer", forgotten: removed.filter(Boolean).length });
  }).pipe(Effect.scoped);

const emit = (value: unknown) => Console.log(JSON.stringify(value));

const endOfInput = Effect.callback<void>((resume) => {
  process.stdin.once("end", () => resume(Effect.void)).once("error", () => resume(Effect.void)).resume();
});

const shell: ShellControl = { ...ShellControl.defaultValue(), autostart: Effect.succeed(false), updates: Effect.succeed(true), setAutostart: () => Effect.fail({ _tag: "SettingRefused", setting: "autostart" }) };

export type IssuerRun = {
  readonly folder: string;
  readonly target: Endpoint;
  readonly credentials: Layer.Layer<Credentials>;
  readonly tools: (toolbox: Toolbox) => ReadonlyArray<EngineTool>;
  readonly route: RouteDriver<IssuerStore | RouteDriven>;
};

const serving = <E, R>(daemon: Effect.Effect<void, E, R>, supervised: boolean) => {
  const probe = Effect.provideServiceEffect(daemon, ServeHost, Effect.map(ServeHost, (host) => ({ ...host, isMeasured: true, needsApp: supervised })));
  if (supervised) return underSupervisor(probe);
  return probe.pipe(Effect.provideService(ShellControl, shell), Effect.provideService(SupervisorChannel, { announce: (endpoint) => emit({ name: "issuer", endpoint }), ended: endOfInput, isApp: () => false }));
};

export const probeIssuer = <E, R>(run: (issuer: IssuerRun) => Effect.Effect<void, E, R>) =>
  Command.make(
    "issuer",
    {
      folder: Argument.String("folder"),
      port: Flag.Int("port").pipe(Flag.withDescription("Loopback port of the stand-in for Tailscale. A free one without it."), Flag.optional),
      host: Flag.String("host").pipe(Flag.withDescription("Name of the device in the address, <device>.<tailnet>.ts.net, with its port."), Flag.optional),
      forget: Flag.Boolean("forget").pipe(Flag.withDescription("Removes the keys that earlier runs over this folder made, and ends."), Flag.withDefault(false)),
      serve: Flag.Boolean("serve").pipe(Flag.withDescription("Runs the route over the Tailscale of this device, also on a system for which no version offers it. The switch is off in a new folder, and the folder keeps it."), Flag.withDefault(false)),
      supervised: Flag.Boolean("supervised").pipe(Flag.withDescription("Runs under the desktop app as the daemon does. Goes with --serve."), Flag.withDefault(false)),
    },
    ({ folder: given, port: asked, host: named, forget, serve, supervised }) =>
      Effect.gen(function* () {
        if (serve && (Option.isSome(asked) || Option.isSome(named))) return yield* refused("--port and --host belong to the stand-in for Tailscale, so --serve takes neither.");
        if (supervised && !serve) return yield* refused("--supervised goes with --serve.");
        const { host, origin } = yield* addressOf(Option.getOrElse(named, () => defaultHost));
        const port = Option.getOrElse(asked, () => 0);
        if (port < 0 || port > 65_535) return yield* refused("--port takes a number of 0 to 65535.");
        const folder = yield* ownFolder(given);
        if (forget) return yield* Effect.provide(forgotten(folder), layerFor());
        const target = targetOf(folder);
        const credentials = Layer.effect(Credentials)(Effect.map(Credentials, ownKeys(folder))).pipe(Layer.provide(layerFor()));
        const issuer = { folder, target, credentials, tools: probeTools };
        if (serve) return yield* serving(run({ ...issuer, route: serveDriver }), supervised);
        const owner: Owner = { device: "probe-device", node: "probe-node", user: "probe-user", login: "probe@example.com", issuer: origin };
        const prefix = randomBytes(16).toString("hex");
        const closed = yield* Deferred.make<never, ProbeRefused>();
        const route: RouteDriver = (open) =>
          Effect.gen(function* () {
            const provisioned = yield* Effect.result((yield* IssuerStore).provisioned);
            if (Result.isFailure(provisioned)) {
              const cause = described(provisioned.failure.cause);
              yield* emit({ name: "issuer", store: "closed", cause });
              return yield* Effect.asVoid(Deferred.fail(closed, refused(`The store of the registrations stays closed: ${cause}`)));
            }
            yield* emit({ name: "issuer", store: "opened" });
            const listener = yield* open({ place: { host, prefix }, owner });
            const standIn = yield* Effect.acquireRelease(
              Effect.tryPromise({ try: () => openStandIn({ port: listener.port, prefix, login: owner.login, at: port }), catch: (cause) => refused(`The stand-in for Tailscale does not open: ${String(cause)}`) }).pipe(Effect.orDie),
              ({ close }) => Effect.promise(close),
            );
            yield* emit({ name: "route", address: `${origin}${mcpPath}`, port: standIn.port, endpoint: target.path });
            return yield* Effect.never;
          }).pipe(
            Effect.tapCause((cause) => {
              const error = Cause.squash(cause);
              return Cause.hasInterruptsOnly(cause) ? Effect.void : Deferred.fail(closed, error instanceof ProbeRefused ? error : refused(`The route does not open: ${classOf(error)}`));
            }),
          );
        const over = Effect.raceFirst(endOfInput, Effect.ignore(Deferred.await(closed)));
        yield* run({ ...issuer, route }).pipe(Effect.provideService(ShellControl, shell), Effect.provideService(SupervisorChannel, { announce: () => Effect.void, ended: over, isApp: () => false }));
        if (yield* Deferred.isDone(closed)) return yield* Deferred.await(closed);
      }),
  );
