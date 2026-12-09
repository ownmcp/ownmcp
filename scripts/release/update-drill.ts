import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

type Row = { readonly name: string; readonly passed: boolean; readonly observed: string };
type Line = { readonly pid: number; readonly text: string };

const port = Number(process.env.DRILL_PORT ?? "47811");
const next = process.env.DRILL_NEXT ?? "0.1.1";
const bundle = path.join(os.homedir(), "Applications", "OwnMCP.app");
const binary = path.join(bundle, "Contents", "MacOS", "ownmcp");
const drill = path.join(os.homedir(), "ownmcp-update-drill");
const log = path.join(drill, "log");

const sh = (command: readonly string[]) => {
  const ran = Bun.spawnSync([...command], { stdout: "pipe", stderr: "pipe" });
  return { exitCode: ran.exitCode, text: `${ran.stdout.toString()}${ran.stderr.toString()}`.trim() };
};

const version = () => sh(["plutil", "-extract", "CFBundleShortVersionString", "raw", path.join(bundle, "Contents", "Info.plist")]).text;
const requirement = () => sh(["codesign", "-d", "-r-", bundle]).text;
const attributes = () => sh(["xattr", "-l", bundle]).text;
const helpers = () =>
  sh(["ps", "-axo", "pid=,comm="])
    .text.split("\n")
    .map((line) => line.trim())
    .filter((line) => /(^|\/)(osascript|SecurityAgent|authorizationhost|authopen)$/.test(line));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const lines = (): readonly Line[] =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => {
          const [pid = "", ...rest] = line.split(" ");
          return { pid: Number(pid), text: rest.join(" ") };
        })
    : [];

const until = async (condition: () => boolean, ms: number) => {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) return false;
    await Bun.sleep(200);
  }
  return true;
};

const stop = async (pid: number) => {
  if (!alive(pid)) return;
  process.kill(pid, "SIGTERM");
  if (!(await until(() => !alive(pid), 10_000))) process.kill(pid, "SIGKILL");
};

const launch = (attempt: string) => {
  rmSync(log, { force: true });
  mkdirSync(drill, { recursive: true });
  writeFileSync(path.join(drill, "request"), `${attempt} ${next}`);
  return Bun.spawn([binary], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
};

const watching = () => {
  const before = new Set(helpers());
  const seen = new Set<string>();
  const timer = setInterval(() => {
    for (const helper of helpers()) if (!before.has(helper)) seen.add(helper);
  }, 100);
  return () => {
    clearInterval(timer);
    return [...seen];
  };
};

const run = async (installed: string, packageFile: string, trusted: string, foreign: string) => {
  const archive = readFileSync(packageFile);
  let signature = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/feed")
        return Response.json({
          version: next,
          pub_date: new Date().toISOString(),
          platforms: { "darwin-aarch64-app": { url: `http://127.0.0.1:${port}/package`, signature } },
        });
      if (pathname === "/package") return new Response(archive);
      return new Response(null, { status: 404 });
    },
  });
  mkdirSync(path.dirname(bundle), { recursive: true });
  rmSync(bundle, { recursive: true, force: true });
  if (sh(["ditto", installed, bundle]).exitCode !== 0) throw new Error(`${installed} could not be installed at ${bundle}.`);
  const installedVersion = version();
  const rows: Row[] = [];

  signature = readFileSync(foreign, "utf8").trim();
  const refused = launch("drill-foreign");
  const finished = await until(() => lines().some((line) => line.pid === refused.pid && line.text.startsWith("apply ")), 180_000);
  await Bun.sleep(5_000);
  const own = lines().filter((line) => line.pid === refused.pid);
  const check = own.find((line) => line.text.startsWith("check "))?.text ?? "";
  const apply = own.find((line) => line.text.startsWith("apply "))?.text ?? "";
  rows.push({
    name: `an update signed with a foreign key installs nothing, and ${installedVersion} keeps running`,
    passed: finished && check.includes('"phase":"integrity"') && apply.includes('"no_candidate"') && refused.exitCode === null && version() === installedVersion,
    observed: `${check}, ${apply}, pid ${refused.pid} running ${refused.exitCode === null}, installed ${version()}`,
  });
  await stop(refused.pid);

  signature = readFileSync(trusted, "utf8").trim();
  const requirementBefore = requirement();
  const stopWatching = watching();
  const updating = launch("drill-trusted");
  const relaunched = await until(() => lines().some((line) => line.pid !== updating.pid && line.text === `version ${next}`), 300_000);
  const successor = lines().find((line) => line.pid !== updating.pid && line.text === `version ${next}`)?.pid ?? 0;
  await until(() => lines().some((line) => line.pid === successor && line.text.startsWith("apply ")), 60_000);
  const started = stopWatching();
  const after = lines();
  rows.push(
    {
      name: `the trusted ${next} update replaces the installed ${installedVersion} bundle and relaunches it`,
      passed: relaunched && version() === next && updating.exitCode !== null && alive(successor),
      observed: `installed ${version()}, first pid ${updating.pid} exit ${updating.exitCode}, relaunched pid ${successor} running ${alive(successor)}, log ${JSON.stringify(after.map((line) => `${line.pid} ${line.text}`))}`,
    },
    {
      name: "the replaced bundle keeps an ad hoc signature and carries no quarantine attribute",
      passed: requirement().includes("cdhash") && !attributes().includes("com.apple.quarantine"),
      observed: `before ${JSON.stringify(requirementBefore)}, after ${JSON.stringify(requirement())}, xattr ${JSON.stringify(attributes())}`,
    },
    {
      name: "no authorization helper or prompt starts during the update",
      passed: started.length === 0,
      observed: `started ${JSON.stringify(started)}`,
    },
  );
  await stop(successor);
  await server.stop(true);
  return rows;
};

if (import.meta.main) {
  const [installed, packageFile, trusted, foreign] = process.argv.slice(2);
  try {
    if (installed === undefined || packageFile === undefined || trusted === undefined || foreign === undefined)
      throw new Error("Usage: bun scripts/release/update-drill.ts <OwnMCP.app> <OwnMCP.app.tar.gz> <trusted .sig> <foreign .sig>");
    const rows = await run(installed, packageFile, trusted, foreign);
    for (const row of rows) console.log(`${row.passed ? "PASS" : "FAIL"} ${row.name}: ${row.observed}`);
    process.exitCode = rows.every((row) => row.passed) ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
