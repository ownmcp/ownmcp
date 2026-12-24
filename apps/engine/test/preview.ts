import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { startSite } from "../../../fixtures/site/harness.ts";
import { freshSelector, layerAccountRegistry } from "../src/account-registry.ts";
import { AccountRegistry } from "../src/accounts.ts";
import { parseBuildMarker } from "../src/version.ts";
import { answering, type Environment, isolatedEnvironment, onFinish, open, row, run, scratch, script, stopPid, tracked, until, verdict } from "./harness.ts";

const member = "usr/bin/ownmcp-engine";
const site = path.join(import.meta.dir, "..", "..", "..", "fixtures", "site", "open");

const succeeded = async (command: readonly string[], env?: Environment) => {
  const ran = await run(command, { ...(env === undefined ? {} : { env }), timeoutMs: 120_000 });
  if (ran.exitCode !== 0) throw new Error(`${command.join(" ")} exited with ${ran.exitCode}: ${ran.stderr}`);
  return ran.stdout.trim();
};

const versionOf = (deb: string) => succeeded(["dpkg-deb", "-f", deb, "Version"]);

const filesIn = (root: string) =>
  fs
    .readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => fs.statSync(path.join(root, file)).isFile())
    .toSorted();

const digestOf = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

const rightsIn = async (deb: string) =>
  (await succeeded(["dpkg-deb", "-c", deb]))
    .split("\n")
    .flatMap((line) => {
      const [mode, owner, , , , ...words] = line.split(/\s+/u);
      const name = words.join(" ").replace(/^\.\//u, "").replace(/\/$/u, "");
      return name === "" ? [] : [`${mode} ${owner === "0/0" ? "root/root" : owner} ${name}`];
    })
    .toSorted()
    .join("\n");

const buildIdOf = (engine: string) => [...new Set(fs.readFileSync(engine).toString("latin1").match(/ownmcp-build:[a-z0-9_-]+:[A-Za-z0-9._-]{1,64}/g))].map((marker) => parseBuildMarker(marker).id);

const chromeStarted = () =>
  fs.readdirSync("/proc").some((entry) => {
    if (!/^\d+$/u.test(entry)) return false;
    try {
      return fs.readFileSync(`/proc/${entry}/cmdline`, "utf8").includes("--type=zygote");
    } catch {
      return false;
    }
  });

const timed = async <A>(work: Promise<A>, steps: { readonly [name: string]: () => Promise<boolean> }) => {
  const started = performance.now();
  const times = new Map<string, number>();
  const mark = (name: string) => times.set(name, Math.round(performance.now() - started));
  let running = true;
  const ended = work.finally(() => {
    running = false;
  });
  while (running) {
    for (const [name, reached] of Object.entries(steps)) if (!times.has(name) && (await reached())) mark(name);
    await Promise.race([ended.catch(() => undefined), Bun.sleep(20)]);
  }
  mark("answer");
  return { answer: await ended, times: [...times].map(([name, ms]) => `${name} ${ms} ms`).join(", ") };
};

const unlockedKeyring = async (env: Environment, home: string) => {
  const daemon = Bun.spawn(["gnome-keyring-daemon", "--unlock", "--components=secrets"], { env: { ...env, HOME: home }, stdin: new TextEncoder().encode("ownmcp-preview"), stdout: "ignore", stderr: "ignore" });
  await daemon.exited;
  const owned = ["gdbus", "call", "--session", "--dest", "org.freedesktop.DBus", "--object-path", "/org/freedesktop/DBus", "--method", "org.freedesktop.DBus.NameHasOwner", "org.freedesktop.secrets"];
  await until(async () => (await run(owned, { env })).stdout.includes("true"), 10_000, "The unlocked keyring on the session bus");
};

await script(async () => {
  if (process.platform !== "linux") return row("the preview of a package answers a tool call", async () => open("the preview takes a DEB, so it runs on Linux alone"));
  const [bundle] = process.argv.slice(2);
  const deb = bundle === undefined ? undefined : [...new Bun.Glob("deb/*.deb").scanSync({ cwd: bundle, absolute: true })][0];
  if (deb === undefined) throw new Error("usage: bun preview.ts <bundle with deb/*.deb>");
  const work = scratch("preview");
  const { site: served, run: read, close } = await startSite();
  onFinish(close);
  const recipe = path.join(work, "recipe");
  fs.cpSync(site, recipe, { recursive: true });
  const document = path.join(recipe, "recipe.json");
  fs.writeFileSync(document, fs.readFileSync(document, "utf8").replaceAll("http://127.0.0.1:8787", served.origin));
  const preview = await succeeded([process.execPath, path.join(import.meta.dir, "..", "preview.ts"), recipe, deb]);
  onFinish(async () => fs.rmSync(preview, { force: true }));
  const [root, unpacked] = [path.join(work, "package"), path.join(work, "unpacked")];
  await succeeded(["dpkg-deb", "-R", deb, root]);
  await succeeded(["dpkg-deb", "-R", preview, unpacked]);

  await row("the preview package holds another engine with the build id of the package under a version of its own, and every other file, mode and owner as it was", async () => {
    const [before, after] = [filesIn(root), filesIn(unpacked)];
    const changed = after.filter((file) => !before.includes(file) || digestOf(path.join(root, file)) !== digestOf(path.join(unpacked, file)));
    const checked = await run(["md5sum", "--check", "--strict", "DEBIAN/md5sums"], { cwd: unpacked });
    const linesIn = (directory: string, file: string, own: (line: string) => boolean) => fs.readFileSync(path.join(directory, "DEBIAN", file), "utf8").split("\n").filter((line) => !own(line));
    const kept = (file: string, own: (line: string) => boolean) => linesIn(root, file, own).join("\n") === linesIn(unpacked, file, own).join("\n");
    const seen = { control: kept("control", (line) => line.startsWith("Version: ")), md5sums: kept("md5sums", (line) => line.endsWith(`  ${member}`)), files: before.join() === after.join(), rights: (await rightsIn(deb)) === (await rightsIn(preview)), changed, sums: checked.exitCode, version: await versionOf(preview), id: buildIdOf(path.join(unpacked, member)) };
    const id = buildIdOf(path.join(root, member));
    return verdict(JSON.stringify(seen) === JSON.stringify({ control: true, md5sums: true, files: true, rights: true, changed: ["DEBIAN/control", "DEBIAN/md5sums", member], sums: 0, version: `${await versionOf(deb)}~preview`, id }), `${JSON.stringify(seen)}, the package has ${id.join()}`);
  });

  await row("the engine of the preview package lists the site of its recipe and answers a tool call with the reply of the site", async () => {
    const env = isolatedEnvironment();
    const home = env["HOME"] ?? "";
    const installation = path.join(home, ".local", "share", "dev.ownmcp.desktop");
    const engine = path.join(unpacked, member);
    const account = freshSelector();
    fs.mkdirSync(installation, { recursive: true, mode: 0o700 });
    await unlockedKeyring(env, home);
    const { _tag: enrolled } = await Effect.runPromise(Effect.scoped(Effect.provide(Effect.flatMap(AccountRegistry, (registry) => registry.enrol(account, "site-open", "one")), layerAccountRegistry(installation))));
    if (enrolled !== "Done") throw new Error(`The account was not added: ${enrolled}.`);
    await succeeded([process.execPath, path.join(import.meta.dir, "mirror-start-child.ts"), installation, "seed", account], { ...env, OWNMCP_START_CREDENTIALS: "system" });
    const log = path.join(work, "engine.log");
    const begun = performance.now();
    const daemon = Bun.spawn([engine, "daemon"], { env, stdin: "ignore", stdout: "ignore", stderr: Bun.file(log) });
    tracked(daemon.pid);
    await until(() => answering(engine, env), 10_000, "The answer of the preview engine");
    const cli = (args: ReadonlyArray<string>, stdin?: string) => run([engine, "cli", ...args, "--json"], { env, timeoutMs: 120_000, ...(stdin === undefined ? {} : { stdin }) });
    const up = Math.round(performance.now() - begun);
    const listed = await cli(["integration", "list"]);
    const requested = (route: "status" | "stations") => async () => (await read(served.count(route))).requests > 0;
    const { answer: called, times } = await timed(cli(["tool", "call", "--tool", "list_stations", "--account", account, "--input", "-"], "{}"), {
      chrome: async () => chromeStarted(),
      "sign-in request": requested("status"),
      "tool request": requested("stations"),
    });
    await stopPid(daemon.pid);
    const seen = `engine up after ${up} ms, in the call ${times}, list ${listed.stdout.trim()}${listed.stderr.trim()}, call exit ${called.exitCode} ${called.stdout.trim()}${called.stderr.trim()}, log ${fs.readFileSync(log, "utf8").trim()}`;
    return verdict(listed.stdout.includes('"integration":"site-open"') && called.exitCode === 0 && called.stdout.includes('"stations":['), seen);
  });
});
