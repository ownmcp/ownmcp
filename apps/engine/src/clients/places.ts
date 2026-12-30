import path from "node:path";
import type { Base, LocalClient, Place, System, Variable } from "@ownmcp.dev/actions/clients";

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

const pathsOf = (system: System) => (system === "win32" ? path.win32 : path.posix);

const under = (system: System, root: string | undefined, ...segments: ReadonlyArray<string>) => (root !== undefined && pathsOf(system).isAbsolute(root) ? pathsOf(system).join(root, ...segments) : undefined);

export const resolve = (system: System, surroundings: Surroundings, [base, ...segments]: Place) => under(system, surroundings.roots[base], ...segments);

export const destinationOf = (client: LocalClient, system: System, surroundings: Surroundings) => {
  const { at, override } = client.systems[system].destination;
  const moved = override === undefined ? undefined : surroundings.variables[override.variable];
  return override !== undefined && moved !== undefined ? under(system, moved, override.file) : resolve(system, surroundings, at);
};
