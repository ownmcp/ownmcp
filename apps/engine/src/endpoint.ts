import os from "node:os";
import path from "node:path";
import { Config, Effect, Option } from "effect";
import { EndpointUnavailable, EndpointUnsafe } from "./errors.ts";
import { loginRuntimePath, tmpfsRefusal } from "./linux/login.ts";
import { checkDirectory } from "./socket.ts";
import { type System, system } from "./system.ts";
import { currentUserSid } from "./windows/pipe.ts";

const identifier = "dev.ownmcp.desktop.test";

export type SocketEndpoint = { readonly kind: "socket"; readonly directory: string; readonly path: string; readonly lock: string };

export type PipeEndpoint = { readonly kind: "pipe"; readonly path: string; readonly owner: string };

export type Endpoint = SocketEndpoint | PipeEndpoint;

export const socketIn = (directory: string): SocketEndpoint => ({ kind: "socket", directory, path: path.join(directory, "engine.sock"), lock: path.join(directory, "engine.lock") });

export const pipeOf = (name: string, owner: string): PipeEndpoint => ({ kind: "pipe", path: `\\\\.\\pipe\\${name}-${owner}`, owner });

export const runtimeEndpoint = (runtimeDirectory: Effect.Effect<string, EndpointUnavailable>) =>
  Effect.gen(function* () {
    const runtime = yield* runtimeDirectory;
    if (!path.isAbsolute(runtime)) return yield* new EndpointUnsafe({ path: runtime, reason: "is not an absolute path" });
    yield* checkDirectory(runtime);
    const refusal = tmpfsRefusal(runtime);
    if (refusal !== undefined) return yield* new EndpointUnsafe({ path: runtime, reason: refusal });
    return socketIn(path.join(runtime, identifier));
  });

export const loginRuntimeDirectory = (busAddress?: string) =>
  Effect.suspend(() => {
    const uid = process.getuid?.() ?? -1;
    const lookup = loginRuntimePath(uid, busAddress);
    return lookup.found ? Effect.succeed(lookup.path) : Effect.fail(new EndpointUnavailable({ endpoint: `the runtime directory of user ${uid}`, reason: lookup.reason }));
  });

const applicationSupport = () => path.join(os.homedir(), "Library", "Application Support", identifier);

export const endpointOn: { readonly [S in System]: Effect.Effect<Endpoint, EndpointUnavailable | EndpointUnsafe> } = {
  darwin: Effect.sync(() => socketIn(applicationSupport())),
  linux: runtimeEndpoint(loginRuntimeDirectory()),
  win32: Effect.try({ try: () => pipeOf(identifier, currentUserSid()), catch: () => new EndpointUnavailable({ endpoint: "the pipe of the current user", reason: "the security identifier of the user is unreadable" }) }),
};

export const endpoint = endpointOn[system];

const absoluteOr = (name: string, fallback: () => string) =>
  Config.option(Config.String(name)).pipe(Config.map((configured) => Option.getOrElse(Option.filter(configured, (directory) => path.isAbsolute(directory)), fallback)));

const dataHome = absoluteOr("XDG_DATA_HOME", () => path.join(os.homedir(), ".local", "share"));

const localAppData = absoluteOr("LOCALAPPDATA", () => path.join(os.homedir(), "AppData", "Local"));

export const dataDirectoryOn: { readonly [S in System]: Effect.Effect<string> } = {
  darwin: Effect.sync(applicationSupport),
  linux: Effect.map(Effect.orDie(dataHome), (home) => path.join(home, identifier)),
  win32: Effect.map(Effect.orDie(localAppData), (home) => path.join(home, identifier)),
};

export const profilesFileOn: { readonly [S in System]: Effect.Effect<string> } = {
  darwin: Effect.map(dataDirectoryOn.darwin, (directory) => path.join(directory, "profiles.json")),
  linux: Effect.map(dataDirectoryOn.linux, (directory) => path.join(directory, "profiles.json")),
  win32: Effect.map(dataDirectoryOn.win32, (directory) => path.join(directory, "profiles.json")),
};

export const dataDirectory = dataDirectoryOn[system];

export const profilesFile = profilesFileOn[system];
