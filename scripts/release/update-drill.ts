import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

type Row = { readonly name: string; readonly passed: boolean; readonly observed: string };
type Line = { readonly pid: number; readonly text: string };
type Read = { readonly exitCode: number; readonly text: string };

const port = Number(process.env.DRILL_PORT ?? "47811");
const next = process.env.DRILL_NEXT ?? "0.1.1";
const bundle = path.join(os.homedir(), "Applications", "OwnMCP.app");
const binary = path.join(bundle, "Contents", "MacOS", "ownmcp-desktop");
const drill = path.join(os.homedir(), "ownmcp-update-drill");
const log = path.join(drill, "log");
const engine = path.join(bundle, "Contents", "MacOS", "ownmcp-engine");
const store = path.join(drill, "kept.db");

const sh = (command: readonly string[], options: { readonly env?: Record<string, string | undefined>; readonly timeout?: number } = {}): Read => {
  const ran = Bun.spawnSync([...command], { ...options, stdout: "pipe", stderr: "pipe" });
  return { exitCode: ran.exitCode, text: `${ran.stdout.toString()}${ran.stderr.toString()}`.trim() };
};

const version = () => sh(["plutil", "-extract", "CFBundleShortVersionString", "raw", path.join(bundle, "Contents", "Info.plist")]);
const requirement = (code = bundle) => sh(["codesign", "-d", "-r-", code]);
const stored = (mode: "create" | "read" | "remove") => sh([engine, "probe", "store", "system", store, mode], { env: { ...process.env, OWNMCP_PROBE: "1" }, timeout: 60_000 });
const holds = (read: Read, mode: "create" | "read", build: string, creator: string) =>
  read.exitCode === 0 && read.text.split("\n").includes(JSON.stringify({ name: "system", mode, build: `drill-${build}`, kept: [`kept by drill-${creator}`] }));
const verified = () => sh(["codesign", "--verify", "--strict", "--deep", bundle]);
const attributes = () => sh(["xattr", "-l", bundle]);
const helpers = () => {
  const ran = sh(["ps", "-axo", "pid=,comm="]);
  if (ran.exitCode !== 0) return undefined;
  return ran.text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /(^|\/)(osascript|SecurityAgent|authorizationhost|authopen)$/.test(line));
};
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
  if (pid <= 0 || !alive(pid)) return;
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
  const first = helpers();
  const before = new Set(first);
  const seen = new Set<string>();
  let samples = 0;
  let failed = first === undefined ? 1 : 0;
  const timer = setInterval(() => {
    const current = helpers();
    samples += 1;
    if (current === undefined) failed += 1;
    for (const helper of current ?? []) if (!before.has(helper)) seen.add(helper);
  }, 100);
  return () => {
    clearInterval(timer);
    return { seen: [...seen], samples, failed };
  };
};

const run = async (installed: string, packageFile: string, trusted: string, foreign: string, repository: string) => {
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
          platforms: { "darwin-aarch64-app": { url: `http://127.0.0.1:${port}/feed/${path.basename(packageFile)}`, signature } },
        });
      const file = path.join(repository, ...pathname.split("/").slice(2));
      if (pathname.startsWith("/tuf/") && file.startsWith(`${repository}${path.sep}`) && existsSync(file)) return new Response(Bun.file(file));
      return new Response(null, { status: 404 });
    },
  });
  mkdirSync(path.dirname(bundle), { recursive: true });
  rmSync(bundle, { recursive: true, force: true });
  if (sh(["ditto", installed, bundle]).exitCode !== 0) throw new Error(`${installed} could not be installed at ${bundle}.`);
  const installedRead = version();
  if (installedRead.exitCode !== 0) throw new Error(`The version of ${bundle} could not be read: ${installedRead.text}`);
  const installedVersion = installedRead.text;
  const rows: Row[] = [];

  signature = readFileSync(foreign, "utf8").trim();
  const refused = launch("drill-foreign");
  const finished = await until(() => lines().some((line) => line.pid === refused.pid && line.text.startsWith("apply ")), 180_000);
  await Bun.sleep(5_000);
  const own = lines().filter((line) => line.pid === refused.pid);
  const check = own.find((line) => line.text.startsWith("check "))?.text ?? "";
  const apply = own.find((line) => line.text.startsWith("apply "))?.text ?? "";
  const kept = version();
  rows.push({
    name: `an update signed with a foreign key installs nothing, and ${installedVersion} keeps running`,
    passed:
      finished &&
      check.includes('"phase":"integrity"') &&
      apply.includes('"no_candidate"') &&
      alive(refused.pid) &&
      kept.exitCode === 0 &&
      kept.text === installedVersion,
    observed: `${check}, ${apply}, pid ${refused.pid} running ${alive(refused.pid)}, installed ${JSON.stringify(kept)}`,
  });
  await stop(refused.pid);

  signature = readFileSync(trusted, "utf8").trim();
  const created = stored("create");
  const engineBefore = requirement(engine);
  const requirementBefore = requirement();
  const stopWatching = watching();
  const updating = launch("drill-trusted");
  const successorOf = () => lines().find((line) => line.pid !== updating.pid && line.text === `version ${next}`)?.pid;
  await until(() => successorOf() !== undefined, 300_000);
  const successor = successorOf();
  const applied =
    successor !== undefined && (await until(() => lines().some((line) => line.pid === successor && line.text.startsWith("apply ")), 60_000));
  const watched = stopWatching();
  const after = lines();
  const replaced = version();
  const running = successor !== undefined && alive(successor);
  const opened = stored("read");
  const engineAfter = requirement(engine);
  stored("remove");
  const requirementAfter = requirement();
  const verification = verified();
  const attributesAfter = attributes();
  const updaterLogged = after.some((line) => line.pid === updating.pid && line.text.startsWith("log checking for updates"));
  const authorization = after.filter((line) => line.text.includes("app installation needs admin privileges"));
  rows.push(
    {
      name: `the trusted ${next} update replaces the installed ${installedVersion} bundle and relaunches it`,
      passed: successor !== undefined && applied && running && replaced.exitCode === 0 && replaced.text === next && !alive(updating.pid),
      observed: `installed ${JSON.stringify(replaced)}, first pid ${updating.pid} end ${updating.signalCode ?? updating.exitCode}, relaunched pid ${successor ?? "none"} running ${running}, successor apply logged ${applied}, log ${JSON.stringify(after.map((line) => `${line.pid} ${line.text}`))}`,
    },
    {
      name: "the replaced bundle keeps a valid ad hoc signature and carries no quarantine attribute",
      passed:
        requirementBefore.exitCode === 0 &&
        requirementBefore.text.includes("cdhash") &&
        requirementAfter.exitCode === 0 &&
        requirementAfter.text.includes("cdhash") &&
        verification.exitCode === 0 &&
        attributesAfter.exitCode === 0 &&
        !attributesAfter.text.includes("com.apple.quarantine"),
      observed: `before ${JSON.stringify(requirementBefore)}, after ${JSON.stringify(requirementAfter)}, verify ${JSON.stringify(verification)}, xattr ${JSON.stringify(attributesAfter)}`,
    },
    {
      name: `the engine of ${next} opens the store of the engine of ${installedVersion} with the key from the login Keychain`,
      passed:
        holds(created, "create", installedVersion, installedVersion) &&
        holds(opened, "read", next, installedVersion) &&
        [engineBefore, engineAfter].every((read) => read.exitCode === 0 && read.text.includes("cdhash")) &&
        engineBefore.text !== engineAfter.text,
      observed: `created ${JSON.stringify(created)}, opened ${JSON.stringify(opened)}, engine before ${JSON.stringify(engineBefore)}, after ${JSON.stringify(engineAfter)}`,
    },
    {
      name: "the updater takes no authorization path and no authorization helper starts during the update",
      passed: updaterLogged && authorization.length === 0 && watched.failed === 0 && watched.samples > 0 && watched.seen.length === 0,
      observed: `updater log present ${updaterLogged}, authorization lines ${JSON.stringify(authorization)}, ps samples ${watched.samples}, failed ${watched.failed}, helpers ${JSON.stringify(watched.seen)}`,
    },
  );
  await stop(updating.pid);
  if (successor !== undefined) await stop(successor);
  await server.stop(true);
  return rows;
};

if (import.meta.main) {
  const [installed, packageFile, trusted, foreign, repository] = process.argv.slice(2);
  try {
    if (installed === undefined || packageFile === undefined || trusted === undefined || foreign === undefined || repository === undefined)
      throw new Error("Usage: bun scripts/release/update-drill.ts <OwnMCP.app> <OwnMCP.app.tar.gz> <trusted .sig> <foreign .sig> <TUF repository>");
    const rows = await run(installed, packageFile, trusted, foreign, path.resolve(repository));
    for (const row of rows) console.log(`${row.passed ? "PASS" : "FAIL"} ${row.name}: ${row.observed}`);
    process.exitCode = rows.every((row) => row.passed) ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
