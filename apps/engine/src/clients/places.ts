import path from "node:path";
import type { Base, LocalClient, Place, System, Variable } from "@ownmcp/actions/clients";

export type Environment = { readonly [name: string]: string | undefined };

export type Surroundings = {
  readonly roots: { readonly [B in Base]?: string | undefined };
  readonly loginPath: ReadonlyArray<string>;
  readonly variables: { readonly [V in Variable]?: string | undefined };
};

const given = (value: string | undefined) => (value === undefined || value === "" ? undefined : value);

export const surroundingsOf = (system: System, env: Environment): Surroundings => ({
  roots:
    system === "win32"
      ? { home: given(env["USERPROFILE"]), localAppData: given(env["LOCALAPPDATA"]), appData: given(env["APPDATA"]), programFiles: given(env["ProgramFiles"]) }
      : { home: given(env["HOME"]), root: "/" },
  loginPath: (given(env["PATH"]) ?? "").split(system === "win32" ? ";" : ":").filter((directory) => directory !== ""),
  variables: { CLAUDE_CONFIG_DIR: given(env["CLAUDE_CONFIG_DIR"]), CODEX_HOME: given(env["CODEX_HOME"]), GROK_HOME: given(env["GROK_HOME"]) },
});

export const joinIn = (system: System) => (system === "win32" ? path.win32.join : path.posix.join);

export const resolve = (system: System, surroundings: Surroundings, [base, ...segments]: Place) => {
  const root = surroundings.roots[base];
  return root === undefined ? undefined : joinIn(system)(root, ...segments);
};

export const destinationOf = (client: LocalClient, system: System, surroundings: Surroundings) => {
  const { at, override } = client.systems[system].destination;
  const moved = override === undefined ? undefined : surroundings.variables[override.variable];
  return override !== undefined && moved !== undefined ? joinIn(system)(moved, override.file) : resolve(system, surroundings, at);
};
