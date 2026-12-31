import { readFileSync } from "node:fs";
import path from "node:path";
import { sharesTheScreen } from "../../../packages/browser/test/foreground.ts";

const root = path.join(import.meta.dir, "..", "..", "..");
const found = (pattern: string) => [...new Bun.Glob(pattern).scanSync(root)].map((file) => `./${file.replaceAll(path.sep, "/")}`).toSorted();

const browsers = "./apps/engine/test/browsers.ts";
const connect = "./apps/engine/test/fixture/connect.ts";
const longest = ["./apps/engine/test/fixture/live-reads.ts", browsers, connect, "./apps/engine/test/fixture/silent-chrome.ts"];
const files = [...new Set([...longest, "./packages/browser/test/fixture-browser.ts", ...found("apps/engine/test/fixture/*.ts")])];

const inFront = ["raise brings", "a read of a and a read of b leave the window of b in front", "the first read of b leaves the window of a in front"];
const withoutWindow = ["together with the engine for 120 seconds, as in a sleep of the computer"];
const apart = new Map([
  [browsers, ["the sign-in window of an account", "a Chrome that stands still"]],
  [connect, ["a sign-in that the engine notices", "account connect with Chrome"]],
]);

const strands = process.platform === "darwin" ? 2 : 3;
const firstPort = 8887;

type Part = { readonly args: ReadonlyArray<string>; readonly screen: "alone" | "unused" | "shared" };

const named = (file: string, names: ReadonlyArray<string>, except: ReadonlyArray<string> = []) => [file, "-t", `^${except.length === 0 ? "" : `(?!.*(${except.join("|")}))`}.*(${names.join("|")})`];

const sharedParts = (file: string): ReadonlyArray<ReadonlyArray<string>> => {
  const names = apart.get(file);
  if (names === undefined) return [[file]];
  const elsewhere = file === browsers ? [...inFront, ...withoutWindow] : [];
  return [named(file, [""], [...names, ...elsewhere]), ...names.map((name) => named(file, [name], elsewhere))];
};

const parts: ReadonlyArray<Part> = [
  { args: named(browsers, inFront), screen: "alone" },
  { args: named(browsers, withoutWindow), screen: "unused" },
  ...files.flatMap(sharedParts).map((args): Part => ({ args, screen: "shared" })),
];

const started = new Set(parts.map(({ args: [file] }) => file));
const forgotten = found("apps/engine/test/fixture/**/*.ts").filter((file) => !started.has(file) && readFileSync(path.join(root, file), "utf8").includes('"bun:test"'));

if (forgotten.length > 0) {
  console.error(`No strand starts ${forgotten.join(", ")}. Add it to \`files\` in apps/engine/test/fixture-run.ts.`);
  process.exit(1);
}

const command = (args: ReadonlyArray<string>) => [process.execPath, "test", "--timeout", "120000", ...args];

const given = process.argv.slice(2);

if (given.length > 0 || process.platform === "win32") process.exit(await Bun.spawn(command([...files, ...given]), { cwd: root, stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited);

const { promise: leftAlone, resolve: leaveAlone } = Promise.withResolvers<void>();
const waiting = [...parts];

const strand = async (port: number) => {
  let passed = true;
  for (let part = waiting.shift(); part !== undefined; part = waiting.shift()) {
    const { args, screen } = part;
    if (screen === "shared") await leftAlone;
    const began = performance.now();
    const run = Bun.spawn(command(args), { cwd: root, env: { ...process.env, OWNMCP_FIXTURE_PORT: String(port), ...(screen === "alone" ? {} : { [sharesTheScreen]: "true" }) }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
    const status = await run.exited;
    passed = status === 0 && passed;
    if (screen === "alone") leaveAlone();
    console.log(`Port ${port}, ${Math.round((performance.now() - began) / 1000)} s, exit ${status}: ${args.join(" ")}\n${out}${err}`);
  }
  return passed;
};

const results = await Promise.all(Array.from({ length: strands }, (_, index) => strand(firstPort + index * 100)));
process.exit(results.every(Boolean) ? 0 : 1);
