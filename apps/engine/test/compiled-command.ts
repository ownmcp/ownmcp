import { readFileSync } from "node:fs";
import path from "node:path";
import type { BunPlugin } from "bun";
import { engineEntry, executable, hostBuild } from "../build.ts";
import { buildMarker } from "../src/version.ts";
import { scratch } from "./harness.ts";

const endpoints = JSON.stringify(path.join(import.meta.dir, "own-endpoint.ts"));

const login = `
import { ownHome, ownRuntime } from ${endpoints};
export const loginRuntimePath = () => ({ found: true, path: ownRuntime(ownHome(process.env["HOME"])) });
export const tmpfsRefusal = () => undefined;
`;

const named = (file: string) => {
  const source = readFileSync(file, "utf8");
  const own = source.replace("pipeOf(identifier, ", 'pipeOf(ownPipe(ownHome(process.env["HOME"])), ');
  if (own === source) throw new Error(`${file} no longer names the pipe with its identifier.`);
  return `import { ownHome, ownPipe } from ${endpoints};\n${own}`;
};

const ownEndpoint: BunPlugin = {
  name: "own-endpoint",
  setup: (build) => {
    if (process.platform === "win32") build.onLoad({ filter: /[/\\]src[/\\]endpoint\.ts$/ }, ({ path: file }) => ({ loader: "ts", contents: named(file) }));
    if (process.platform === "linux") build.onLoad({ filter: /[/\\]linux[/\\]login\.ts$/ }, () => ({ loader: "ts", contents: login }));
  },
};

export const compiledCommand = async (directory = scratch("compiled-command")) => {
  const outfile = path.join(directory, executable("ownmcp-engine"));
  const mirror = path.join(import.meta.dir, "..", "..", "..", "packages", "mirror");
  const built = await Bun.build({
    entrypoints: [engineEntry, path.join(mirror, "credential-linux-worker.ts")],
    root: mirror,
    define: { OWNMCP_BUILD: JSON.stringify(buildMarker(hostBuild())) },
    plugins: [ownEndpoint],
    compile: { outfile, autoloadPackageJson: true, autoloadDotenv: false, autoloadBunfig: false, execArgv: ["--no-install"] },
  });
  if (!built.success) throw new Error(built.logs.join("\n"));
  return outfile;
};

if (import.meta.main) {
  const [directory] = process.argv.slice(2);
  if (directory === undefined) {
    console.error("Name a folder for the engine: bun apps/engine/test/compiled-command.ts <folder>");
    process.exit(2);
  }
  console.log(await compiledCommand(path.resolve(directory)));
}
