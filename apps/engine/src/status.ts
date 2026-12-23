import fs from "node:fs";
import path from "node:path";
import type { Output } from "@ownmcp/actions/registry";
import { Effect } from "effect";
import { version } from "./version.ts";

const named = (program: string) => (process.platform === "win32" ? `${program}.exe` : program);

const beside = (executable: string, program: string) => {
  const engine = fs.realpathSync.native(executable);
  const file = path.join(path.dirname(engine), named(program));
  return path.basename(engine) === named("ownmcp-engine") && fs.existsSync(file) ? file : undefined;
};

export const commandBeside = (executable: string) => {
  const command = beside(executable, "ownmcp");
  return command === undefined ? {} : { command };
};

export const stdioBeside = (executable: string) => beside(executable, "ownmcp-stdio");

export const showStatus = (): Effect.Effect<Output<"status show">> => Effect.sync(() => ({ version, ...commandBeside(process.execPath) }));
