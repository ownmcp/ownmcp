import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { localClients } from "@ownmcp.dev/actions/clients";
import { system } from "../../../engine/src/system.ts";
import { installVendor, rootAt } from "../../../engine/test/configurator-fixture.ts";
import { placeProgram } from "../../../engine/test/stand-in-program.ts";
import type { Device } from "./start.ts";

const relay = fileURLToPath(new URL("./stdio.mts", import.meta.url));

const commands = localClients.flatMap(({ systems }) => systems[system].signals.flatMap((signal) => (signal.kind === "loginPath" ? [signal.name] : [])));

const pathWithoutAssistants = () =>
  (process.env["PATH"] ?? "")
    .split(path.delimiter)
    .filter((directory) => !commands.some((command) => existsSync(path.join(directory, command))))
    .join(path.delimiter);

const named = (program: string) => (system === "win32" ? `${program}.exe` : program);

export const useDevice = ({ folder, programs }: Device) => {
  const where = rootAt(folder, {});
  for (const program of programs) installVendor(where, program);
  if (system === "win32") mkdirSync(path.join(folder, "home", "AppData", "Local"), { recursive: true });
  const endpointFile = path.join(folder, "endpoint");
  const app = path.join(folder, "app");
  placeProgram(app, "ownmcp-stdio", [process.execPath, relay, endpointFile]);
  writeFileSync(path.join(app, named("ownmcp-engine")), "");
  for (const variable of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME"]) delete process.env[variable];
  const { home, localAppData } = where.surroundings.roots;
  Object.assign(process.env, { HOME: home, USERPROFILE: home, ...(system === "win32" ? { LOCALAPPDATA: localAppData } : {}), PATH: pathWithoutAssistants() });
  process.execPath = path.join(app, named("ownmcp-engine"));
  return { reaches: (endpoint: string) => writeFileSync(endpointFile, endpoint) };
};
