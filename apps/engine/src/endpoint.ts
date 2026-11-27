import os from "node:os";
import path from "node:path";
import { type System, system } from "./system.ts";
import { currentUserSid } from "./windows/pipe.ts";

const identifier = "dev.ownmcp.desktop";

export type SocketEndpoint = { readonly kind: "socket"; readonly directory: string; readonly path: string; readonly lock: string };

export type PipeEndpoint = { readonly kind: "pipe"; readonly path: string; readonly owner: string };

export type Endpoint = SocketEndpoint | PipeEndpoint;

export const socketIn = (directory: string): SocketEndpoint => ({ kind: "socket", directory, path: path.join(directory, "engine.sock"), lock: path.join(directory, "engine.lock") });

export const pipeOf = (name: string, owner: string): PipeEndpoint => ({ kind: "pipe", path: `\\\\.\\pipe\\${name}-${owner}`, owner });

const dataHome = () => {
  const configured = process.env.XDG_DATA_HOME;
  return configured !== undefined && path.isAbsolute(configured) ? configured : path.join(os.homedir(), ".local", "share");
};

const locations: { readonly [S in System]: () => Endpoint } = {
  darwin: () => socketIn(path.join(os.homedir(), "Library", "Application Support", identifier)),
  linux: () => socketIn(path.join(dataHome(), identifier)),
  win32: () => pipeOf(identifier, currentUserSid()),
};

export const endpoint = (): Endpoint => locations[system]();
