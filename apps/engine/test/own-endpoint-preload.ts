import { readFileSync } from "node:fs";
import { plugin } from "bun";
import { ownHome, ownPipe, ownRuntime } from "./own-endpoint.ts";

const home = ownHome(process.env["HOME"]);

const login = (runtime: string) => `
export const loginRuntimePath = () => (${JSON.stringify({ found: true, path: runtime })});
export const tmpfsRefusal = () => undefined;
`;

const named = (file: string) => {
  const source = readFileSync(file, "utf8");
  const own = source.replace("pipeOf(identifier, ", `pipeOf(${JSON.stringify(ownPipe(home))}, `);
  if (own === source) throw new Error(`${file} no longer names the pipe with its identifier.`);
  return own;
};

void plugin({
  name: "own-endpoint",
  setup: (build) => {
    if (process.platform === "win32") build.onLoad({ filter: /[/\\]src[/\\]endpoint\.ts$/ }, ({ path }) => ({ loader: "ts", contents: named(path) }));
    else build.onLoad({ filter: /[/\\]linux[/\\]login\.ts$/ }, () => ({ loader: "ts", contents: login(ownRuntime(home)) }));
  },
});
