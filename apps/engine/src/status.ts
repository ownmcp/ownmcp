import fs from "node:fs";
import path from "node:path";
import type { Output } from "@ownmcp/actions/registry";
import { Effect } from "effect";
import { version } from "./version.ts";

const [engineName, commandName] = process.platform === "win32" ? ["ownmcp-engine.exe", "ownmcp.exe"] : ["ownmcp-engine", "ownmcp"];

export const commandBeside = (executable: string) => {
  const engine = fs.realpathSync.native(executable);
  const command = path.join(path.dirname(engine), commandName);
  return path.basename(engine) === engineName && fs.existsSync(command) ? { command } : {};
};

export const showStatus = (): Effect.Effect<Output<"status show">> => Effect.sync(() => ({ version, ...commandBeside(process.execPath) }));
