import fs from "node:fs";
import path from "node:path";
import type { Output } from "@ownmcp/actions/registry";
import { Effect } from "effect";
import { build, version } from "./version.ts";

const commandName = process.platform === "win32" ? "ownmcp.exe" : "ownmcp";

export const commandBeside = (engine: string) => {
  const command = path.join(path.dirname(fs.realpathSync.native(engine)), commandName);
  return fs.existsSync(command) ? { command } : {};
};

export const showStatus = (): Effect.Effect<Output<"status show">> => Effect.sync(() => ({ version, ...(build.target === "development" ? {} : commandBeside(process.execPath)) }));
