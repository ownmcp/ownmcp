import path from "node:path";

const root = path.join(import.meta.dir, "..", "..", "..");

const fixtures = [...new Bun.Glob("apps/engine/test/fixture/*.ts").scanSync(root)].map((file) => `./${file.replaceAll(path.sep, "/")}`).toSorted();

const all = ["./packages/browser/test/fixture-browser.ts", "./apps/engine/test/browsers.ts", ...fixtures];

const withoutWindow = ["bounds", "cooldown", "faces", "paging", "reads", "repeated-writes", "tuples", "views", "writes"].map((name) => `./apps/engine/test/fixture/${name}.ts`);

const besideTheWindows = [
  "together with the engine for 120 seconds, as in a sleep of the computer",
  "one Chrome per account across engine starts",
  "a signed-in account whose tab goes away",
  "a signed-in account whose site cannot be reached",
  "an anonymous account across Chrome generations",
].join("|");

const command = (args: ReadonlyArray<string>) => [process.execPath, "test", "--timeout", "120000", ...args];

const shown = async (args: ReadonlyArray<string>) => Bun.spawn(command(args), { cwd: root, stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited;

const oneAfterAnother = async (runs: ReadonlyArray<ReadonlyArray<string>>, port: number) => {
  let output = "";
  let passed = true;
  for (const args of runs) {
    const run = Bun.spawn(command(args), { cwd: root, env: { ...process.env, OWNMCP_FIXTURE_PORT: String(port) }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
    output += out + err;
    passed = (await run.exited) === 0 && passed;
  }
  return { output, passed };
};

const given = process.argv.slice(2);

if (given.length > 0 || process.platform === "win32") process.exit(await shown([...all, ...given]));

const mixed = all.filter((file) => !withoutWindow.includes(file));
const beside = oneAfterAnother([withoutWindow, [...mixed, "-t", besideTheWindows]], 8887);
const code = await shown([...mixed, "-t", `^(?!.*(${besideTheWindows}))`]);
const { output, passed } = await beside;
console.log(output);
process.exit(code === 0 && passed ? 0 : 1);
