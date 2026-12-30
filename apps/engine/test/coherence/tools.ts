import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { locate } from "@ownmcp.dev/browser/locator";
import { Effect } from "effect";

const pins = {
  trackme: { url: "https://github.com/pagpeter/TrackMe", commit: "a748b750904b76685a0354ac962f02f988120ae4" },
  rq4: { url: "https://github.com/rozetyp/rq4", commit: "068be3ce9c5aaf4d7890331c54d7072ae179bd89" },
} as const;

const downloads = "https://storage.googleapis.com/chrome-for-testing-public";

const shellPlatforms: { readonly [system: string]: string } = { "darwin-arm64": "mac-arm64", "darwin-x64": "mac-x64", "linux-x64": "linux64" };

const judgement = `import { computeRQ4, encodingCoherence } from "./rq4/src/rq4.ts";

const context = JSON.parse(await Bun.stdin.text());
const dimensions = Object.entries(computeRQ4(context).dimensions).map(([name, { code, signals }]) => [name, { code, signals }]);
console.log(JSON.stringify({ ...Object.fromEntries(dimensions), encoding: encodingCoherence(context).verdict }));
`;

const run = async (command: ReadonlyArray<string>, cwd: string, env: Readonly<Record<string, string>> = {}) => {
  const child = Bun.spawn([...command], { cwd, env: { ...process.env, ...env }, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  if ((await child.exited) !== 0) throw new Error(`${command.join(" ")} ended with ${child.exitCode}.`);
};

const checkout = async (directory: string, { url, commit }: { readonly url: string; readonly commit: string }) => {
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  await run(["git", "init", "--quiet"], directory);
  await run(["git", "fetch", "--quiet", "--depth", "1", url, commit], directory);
  await run(["git", "checkout", "--quiet", "--detach", commit], directory);
};

const headlessShell = async (directory: string, chrome: string) => {
  const platform = shellPlatforms[`${process.platform}-${process.arch}`];
  if (platform === undefined) throw new Error(`Chrome for Testing has no headless shell for ${process.platform}-${process.arch}.`);
  const build = chrome.split(".").slice(0, 3).join(".");
  const known = await fetch(`https://googlechromelabs.github.io/chrome-for-testing/LATEST_RELEASE_${build}`);
  if (!known.ok) throw new Error(`Chrome for Testing names no release of build ${build}: ${known.status}.`);
  const version = (await known.text()).trim();
  const name = `chrome-headless-shell-${platform}`;
  const reply = await fetch(`${downloads}/${version}/${platform}/${name}.zip`);
  if (!reply.ok) throw new Error(`Chrome for Testing has no ${name} ${version}: ${reply.status}.`);
  mkdirSync(directory, { recursive: true });
  const archive = path.join(directory, `${name}.zip`);
  writeFileSync(archive, new Uint8Array(await reply.arrayBuffer()));
  await run(["unzip", "-q", "-o", archive], directory);
  return { shell: path.join(directory, name, "chrome-headless-shell"), version };
};

export type Tools = { readonly trackme: string; readonly judge: string; readonly shell: string; readonly shellVersion: string; readonly chromeVersion: string };

export const toolsIn = (directory: string): Tools => JSON.parse(readFileSync(path.join(directory, "tools.json"), "utf8"));

if (import.meta.main) {
  const [directory] = process.argv.slice(2);
  if (directory === undefined) {
    console.error("Usage: bun apps/engine/test/coherence/tools.ts <directory>");
    process.exit(2);
  }
  const root = path.resolve(directory);
  const trackme = path.join(root, "trackme");
  await checkout(trackme, pins.trackme);
  await checkout(path.join(root, "rq4"), pins.rq4);
  await run(["go", "build", "-mod=readonly", "-trimpath", "-o", path.join(root, "trackme-server"), "./cmd"], trackme, { CGO_ENABLED: "1" });
  const chrome = await Effect.runPromise(locate);
  const { shell, version } = await headlessShell(path.join(root, "shell"), chrome.version);
  const judge = path.join(root, "judge.ts");
  writeFileSync(judge, judgement);
  const tools: Tools = { trackme: path.join(root, "trackme-server"), judge, shell, shellVersion: version, chromeVersion: chrome.version };
  writeFileSync(path.join(root, "tools.json"), `${JSON.stringify(tools, null, 2)}\n`);
  console.log(JSON.stringify(tools));
}
