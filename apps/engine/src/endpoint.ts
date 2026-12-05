import os from "node:os";
import path from "node:path";
import { Config, Effect, Option } from "effect";
import { type System, system } from "./system.ts";
import { currentUserSid } from "./windows/pipe.ts";

const identifier = "dev.ownmcp.desktop";

export type SocketEndpoint = { readonly kind: "socket"; readonly directory: string; readonly path: string; readonly lock: string };

export type PipeEndpoint = { readonly kind: "pipe"; readonly path: string; readonly owner: string };

export type Endpoint = SocketEndpoint | PipeEndpoint;

export const socketIn = (directory: string): SocketEndpoint => ({ kind: "socket", directory, path: path.join(directory, "engine.sock"), lock: path.join(directory, "engine.lock") });

export const pipeOf = (name: string, owner: string): PipeEndpoint => ({ kind: "pipe", path: `\\\\.\\pipe\\${name}-${owner}`, owner });

const dataHome = Config.option(Config.String("XDG_DATA_HOME")).pipe(
  Config.map((configured) =>
    Option.getOrElse(
      Option.filter(configured, (directory) => path.isAbsolute(directory)),
      () => path.join(os.homedir(), ".local", "share"),
    ),
  ),
);

export const endpointOn: { readonly [S in System]: Effect.Effect<Endpoint> } = {
  darwin: Effect.sync(() => socketIn(path.join(os.homedir(), "Library", "Application Support", identifier))),
  linux: Effect.map(Effect.orDie(dataHome), (home) => socketIn(path.join(home, identifier))),
  win32: Effect.sync(() => pipeOf(identifier, currentUserSid())),
};

export const endpoint = endpointOn[system];

const localAppData = Config.option(Config.String("LOCALAPPDATA")).pipe(
  Config.map((configured) =>
    Option.getOrElse(
      Option.filter(configured, (directory) => path.isAbsolute(directory)),
      () => path.join(os.homedir(), "AppData", "Local"),
    ),
  ),
);

const profilesIn = (directory: string) => path.join(directory, "profiles.json");

export const profilesFileOn: { readonly [S in System]: Effect.Effect<string> } = {
  darwin: Effect.map(endpointOn.darwin, (where) => profilesIn(path.dirname(where.path))),
  linux: Effect.map(endpointOn.linux, (where) => profilesIn(path.dirname(where.path))),
  win32: Effect.map(Effect.orDie(localAppData), (home) => profilesIn(path.join(home, identifier))),
};

export const profilesFile = profilesFileOn[system];
