import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { givenBy } from "./client-entry.ts";
import { launch, shown, type Target, targets } from "./installed-targets.ts";
import { onFinish, requestLines, row, run, script, until, verdict } from "./harness.ts";
import { targets as normalTargets } from "./normal-targets.ts";

type Fields = { readonly [name: string]: unknown };

const sitePort = 47841;
const [bundle = "", normalBundle = ""] = process.argv.slice(2).map((each) => path.resolve(each));
const answers = (stdout: string): ReadonlyArray<Fields> => stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
const powershell = (command: string) => run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command], { timeoutMs: 60_000 });

const idsOf = async (file: string) => {
  const found = process.platform === "win32" ? await powershell(`Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${file}' } | ForEach-Object { $_.ProcessId }`) : await run(["pgrep", "-f", file]);
  return found.stdout.split(/\s+/u).filter((each) => each !== "").toSorted().join(" ");
};
const endOf = async (target: Target) => {
  for (const file of [target.shell, target.engine]) {
    for (const id of (await idsOf(file)).split(" ").filter((each) => each !== "")) await (process.platform === "win32" ? run(["taskkill.exe", "/F", "/T", "/PID", id]) : run(["kill", "-KILL", id]));
    await until(async () => (await idsOf(file)) === "", 15_000, `The end of ${file}`);
  }
};
const using = (target: Target) => async (args: readonly string[], input?: Fields) => {
  const ran = await run([target.command, ...args, ...(input === undefined ? [] : ["--input", "-"]), "--json"], { timeoutMs: 60_000, ...(input === undefined ? {} : { stdin: JSON.stringify(input) }) });
  console.log(`${path.dirname(target.command)} ${args.join(" ")}: exit ${ran.exitCode} ${ran.stdout.slice(0, 700)} ${ran.stderr.slice(0, 500)}`);
  return ran;
};
const keys = async () => {
  const listed = process.platform === "win32" ? await run(["cmdkey.exe", "/list"]) : await run(["security", "dump-keychain"]);
  return [...new Set(listed.stdout.split("\n").map((line) => line.trim()).filter((line) => /ownmcp/iu.test(line)))].toSorted();
};
const places = process.platform === "win32" ? [process.env.APPDATA, process.env.LOCALAPPDATA, os.tmpdir()] : [path.join(os.homedir(), "Library"), os.tmpdir(), "/tmp"];
const under = (folder: string, depth: number): readonly string[] => {
  const entries = (() => {
    try {
      return fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return [];
    }
  })();
  return entries.flatMap((entry) => (/ownmcp/iu.test(entry.name) ? [path.join(folder, entry.name)] : entry.isDirectory() && depth > 0 ? under(path.join(folder, entry.name), depth - 1) : []));
};
const registered = async () => {
  if (process.platform !== "win32") return [];
  const found = await run(["reg.exe", "query", "HKCU\\Software", "/s", "/f", "ownmcp"], { timeoutMs: 120_000 });
  return found.stdout.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("HKEY") && /ownmcp/iu.test(line));
};
const leftovers = async () => [...new Set([...places.flatMap((place) => (place === undefined ? [] : under(place, 3))), ...(await registered()), ...(await keys())])].toSorted();

await script(async () => {
  if (process.env.CI !== "true") throw new Error("This check installs two packages, so it runs only on a disposable CI runner.");
  const [test, normal] = [await targets[process.platform]?.(bundle), await normalTargets[process.platform]?.(normalBundle)];
  if (test === undefined || normal === undefined) throw new Error("No package for this system.");
  onFinish(async () => {
    await endOf(test);
    await endOf(normal);
  });
  const [cli, normalCli] = [using(test), using(normal)];
  const install = async (target: Target) => {
    const installed = await target.install();
    if (installed.exitCode !== 0) throw new Error(`The install failed: ${shown(installed)}`);
  };
  await install(normal);
  const running = await launch(normal);
  const normalFile = String(JSON.parse((await normalCli(["client", "connect", "--client", "claude-desktop"])).stdout).destination);
  const normalState = async () => ({ shell: await idsOf(normal.shell), engine: await idsOf(normal.engine), doctor: (await run([normal.engine, "doctor"])).exitCode, file: Bun.hash(fs.readFileSync(normalFile)).toString(), scheme: await normal.scheme() });
  const before = await normalState();
  const without = await leftovers();
  const unchanged = async () => {
    const now = await normalState();
    return verdict(before.engine !== "" && JSON.stringify(now) === JSON.stringify(before), JSON.stringify({ before, now }));
  };

  await install(test);
  await row("OwnMCP keeps running while a person installs OwnMCP Test", unchanged);
  await row("OwnMCP Test starts while another program holds the port of the test site", async () => {
    const held = createServer();
    await new Promise<void>((resolve) => void held.listen(sitePort, "127.0.0.1", resolve));
    const app = await launch(test);
    const answered = (await run([test.engine, "doctor"])).exitCode;
    await app.stop();
    await endOf(test);
    await new Promise((resolve) => void held.close(resolve));
    return verdict(answered === 0, `doctor ${answered}`);
  });
  await launch(test);
  await row("only OwnMCP Test has the test site", async () => {
    const [ours, theirs] = [(await cli(["integration", "list"])).stdout, (await normalCli(["integration", "list"])).stdout];
    return verdict(ours.includes('"Test site"') && !theirs.includes('"Test site"'), "");
  });
  await row("a person signs in at the test site without a click", async () => {
    const { attempt } = JSON.parse((await cli(["account", "connect"], { integration: "fixture-site", label: "Ada" })).stdout);
    let last = "";
    await until(
      async () => {
        await Bun.sleep(2_000);
        last = (await cli(["account", "connect"], { form: "follow", attempt })).stdout;
        return last.includes('"connected"') || last.includes('"cancelled"') || last.includes('"error"');
      },
      120_000,
      "The end of the sign-in",
    );
    return verdict(last.includes('"connected"') && !(await normalCli(["account", "list"])).stdout.includes("Ada"), last);
  });
  await row("the file for Claude has its own name, starts OwnMCP Test, and a conversation of the test site is readable", async () => {
    const connected = await cli(["client", "connect", "--client", "claude-desktop"]);
    const { launch: started, entry } = givenBy(connected.stdout);
    const manifest = JSON.parse(entry);
    const names = [...JSON.stringify(answers((await run(started, { stdin: requestLines(["server/discover"], ["tools/list"]), timeoutMs: 60_000 })).stdout).at(-1)).matchAll(/"name":"([^"]+)"/gu)].map((found) => found[1] ?? "");
    const name = names.find((each) => each.endsWith("list_conversations")) ?? "";
    const read = await run(started, { stdin: requestLines(["server/discover"], ["tools/call", { name, arguments: {} }]), timeoutMs: 60_000 });
    const reply = JSON.stringify(answers(read.stdout).at(-1));
    const own = manifest.name === "ownmcptest" && manifest.display_name === "OwnMCP Test" && started[0]?.startsWith(path.dirname(test.stdio)) === true && connected.stdout.includes('"key":"OwnMCP Test"');
    return verdict(own && reply.includes('"title"'), JSON.stringify({ name: manifest.name, shown: manifest.display_name, started, tool: name, reply: reply.slice(0, 700) }));
  });
  await row("a link of OwnMCP opens OwnMCP", async () => {
    const seen = running.lines.length;
    await run([...normal.opener("ownmcp://settings")]);
    await until(async () => running.lines.slice(seen).includes("shown /settings"), 30_000, `The page in OwnMCP, ${JSON.stringify(running.lines)}`);
    return verdict(true, "shown /settings");
  });
  await row("OwnMCP is unchanged while OwnMCP Test works", unchanged);
  await endOf(test);
  const removed = await test.remove();
  await row("OwnMCP is unchanged after OwnMCP Test is gone", unchanged);
  const left = (await leftovers()).filter((each) => !without.includes(each));
  console.log(`the removal ended with ${removed.exitCode}. Left over from OwnMCP Test:\n${left.join("\n")}`);
  await row("everything that OwnMCP Test leaves has its own name", async () => verdict(left.length > 0 && left.every((each) => /ownmcp[ ._-]?test/iu.test(each)), `${left.length} places`));
});
