import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { localClients } from "@ownmcp/actions/clients";
import { system } from "../../../engine/src/system.ts";
import { installVendor, rootAt } from "../../../engine/test/configurator-fixture.ts";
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
  mkdirSync(app, { recursive: true });
  writeFileSync(path.join(app, named("ownmcp-stdio")), `#!/bin/sh\nexec '${process.execPath}' '${relay}' '${endpointFile}' "$@"\n`, { mode: 0o755 });
  writeFileSync(path.join(app, named("ownmcp-engine")), "");
  for (const variable of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME"]) delete process.env[variable];
  Object.assign(process.env, { HOME: where.surroundings.roots.home, USERPROFILE: where.surroundings.roots.home, PATH: pathWithoutAssistants() });
  process.execPath = path.join(app, named("ownmcp-engine"));
  return { reaches: (endpoint: string) => writeFileSync(endpointFile, endpoint) };
};
