import fs from "node:fs";
import path from "node:path";
import type { Output } from "@ownmcp/actions/registry";
import { Effect } from "effect";
import { guidesBeside } from "./guides.ts";
import { version } from "./version.ts";

const named = (program: string) => (process.platform === "win32" ? `${program}.exe` : program);

const installed = (executable: string) => {
  const engine = fs.realpathSync.native(executable);
  return path.basename(engine) === named("ownmcp-engine") ? engine : undefined;
};

const beside = (executable: string, program: string) => {
  const engine = installed(executable);
  if (engine === undefined) return undefined;
  const file = path.join(path.dirname(engine), named(program));
  return fs.existsSync(file) ? file : undefined;
};

export const commandBeside = (executable: string) => {
  const command = beside(executable, "ownmcp");
  return command === undefined ? {} : { command };
};

export const stdioBeside = (executable: string) => beside(executable, "ownmcp-stdio");

const guidesOf = (executable: string) => {
  const engine = installed(executable);
  const guides = engine === undefined ? {} : guidesBeside(engine);
  return Object.keys(guides).length === 0 ? {} : { guides };
};

export const showStatus = (): Effect.Effect<Output<"status show">> => Effect.sync(() => ({ version, ...commandBeside(process.execPath), ...guidesOf(process.execPath) }));
