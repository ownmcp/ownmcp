import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { installationIn } from "../src/clients/installation.ts";
import { type System, system } from "../src/system.ts";

type Variables = { readonly [name: string]: string | undefined };

const homeOf = (env: Variables) => env["HOME"] ?? os.homedir();

const dataOf: { readonly [S in System]: (env: Variables) => string } = {
  darwin: (env) => path.join(homeOf(env), "Library", "Application Support"),
  linux: (env) => env["XDG_DATA_HOME"] ?? path.join(homeOf(env), ".local", "share"),
  win32: (env) => env["LOCALAPPDATA"] ?? path.join(os.homedir(), "AppData", "Local"),
};

export const dataIn = (env: Variables) => path.join(dataOf[system](env), "dev.ownmcp.desktop");

export const installationAt = (data: string) => Effect.runSync(installationIn(data));

const profileArguments = (profile: string | undefined) => (profile === undefined ? [] : ["--client-profile", profile]);

export const entryArguments = (data: string, profile?: string) => [...profileArguments(profile), "--installation", installationAt(data)];

export const stdioAt = (data: string, profile?: string) => ["stdio", ...entryArguments(data, profile)];

export const stdioIn = (env: Variables, profile?: string) => stdioAt(dataIn(env), profile);
