import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { isOffered, localClients, systems } from "@ownmcp.dev/actions/clients";
import { qualifiedOperations } from "@ownmcp.dev/actions/qualified";
import { credentialId } from "@ownmcp.dev/mirror/credential";
import { Effect, Schema } from "effect";
import { enrolmentWith, scriptedBrowser, stableChrome } from "../test/connect-engine.ts";
import { commandsIn, connectsAccount, guides, preparationIn } from "../test/guides.ts";
import { run, scratch } from "../test/harness.ts";
import { childEnvironment, childTarget, cliChild, integration, platformAt, runDaemon } from "../test/platform-engine.ts";
import { until } from "../test/registered-accounts.ts";
import { dataIn } from "../test/stdio-arguments.ts";
import { guidesBeside, guidesFolder } from "./guides.ts";

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const textOf = (name: string) => {
  const guide = guides.find((each) => each.name === name);
  if (guide === undefined) throw new Error(`docs/guides has no source of ${name}.`);
  return guide.bytes.toString("utf8");
};

describe("the installed guides", () => {
  test("lie beside repair.txt in the installed layout of each system", () => {
    expect({
      darwin: guidesFolder("/Applications/OwnMCP.app/Contents/MacOS/ownmcp-engine", "darwin"),
      win32: guidesFolder("C:\\Users\\Ann Lee\\AppData\\Local\\OwnMCP\\ownmcp-engine.exe", "win32"),
      linux: guidesFolder("/usr/bin/ownmcp-engine", "linux"),
    }).toEqual({
      darwin: "/Applications/OwnMCP.app/Contents/Resources/guides",
      win32: "C:\\Users\\Ann Lee\\AppData\\Local\\OwnMCP\\guides",
      linux: "/usr/lib/ownmcp/guides",
    });
  });

  test("are named only when they are files of the installation", () => {
    const root = scratch("guides");
    const engine = path.join(root, "bin", "ownmcp-engine");
    const folder = guidesFolder(engine);
    const none = guidesBeside(engine);
    const local = path.join(folder, "local.txt");
    fs.mkdirSync(local, { recursive: true });
    fs.writeFileSync(path.join(folder, "other.txt"), "other");
    const directory = guidesBeside(engine);
    fs.rmdirSync(local);
    fs.writeFileSync(local, "setup");
    const one = guidesBeside(engine);
    expect({ none, directory, one }).toEqual({ none: {}, directory: {}, one: { local } });
  });

  test("are all named in an installation with every guide", () => {
    const engine = path.join(scratch("guides"), "bin", "ownmcp-engine");
    const folder = guidesFolder(engine);
    fs.mkdirSync(folder, { recursive: true });
    const written = guides.map(({ name }) => path.join(folder, name));
    for (const file of written) fs.writeFileSync(file, "guide");
    expect(Object.values(guidesBeside(engine)).toSorted()).toEqual(written.toSorted());
  });

  test.skipIf(process.platform === "win32")("are not named when a link leads out of the installation", () => {
    const root = scratch("guides-link");
    const engine = path.join(root, "bin", "ownmcp-engine");
    fs.mkdirSync(guidesFolder(engine), { recursive: true });
    fs.writeFileSync(path.join(root, "elsewhere.txt"), "elsewhere");
    fs.symlinkSync(path.join(root, "elsewhere.txt"), path.join(guidesFolder(engine), "local.txt"));
    expect(guidesBeside(engine)).toEqual({});
  });

  test.each(["local.txt", "leave-client.txt"])("%s names each assistant that the app offers, and no other", (name) => {
    const text = textOf(name);
    const offered = new Set<string>(localClients.filter(({ id }) => systems.some((system) => isOffered(qualifiedOperations, id, system))).map(({ name }) => name));
    expect(localClients.filter(({ id }) => text.includes(id)).map(({ id }) => id)).toEqual(localClients.filter(({ name }) => offered.has(name)).map(({ id }) => id));
  });

  test.skipIf(process.platform !== "linux")("rename the data folder of OwnMCP with the line for a terminal", async () => {
    const env = { ...childEnvironment(scratch("fresh-home")) };
    const data = dataIn(env);
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, "accounts.sqlite"), "rows");
    const { exitCode } = await run(["/bin/sh"], { env, stdin: `${preparationIn(textOf("start-fresh.txt")).join("\n")}\n` });
    expect({ exitCode, folders: fs.readdirSync(path.dirname(data)), kept: fs.readFileSync(path.join(`${data}.old`, "accounts.sqlite"), "utf8") }).toEqual({ exitCode: 0, folders: ["dev.ownmcp.desktop.old"], kept: "rows" });
  });
});

const Started = Schema.Struct({ attempt: Schema.String });

const signingIn = async () => {
  const commands = commandsIn(textOf("local.txt")).filter(connectsAccount);
  const [start, follow, ...rest] = commands;
  if (start === undefined || follow === undefined) throw new Error(`The guide has ${commands.length} commands for a sign-in.`);
  const root = scratch("guide-root");
  const home = scratch("guide-home");
  const browser = scriptedBrowser(root);
  const daemon = runDaemon(platformAt(root).place, childTarget(home), undefined, enrolmentWith(browser, [stableChrome]));
  await daemon.announced;
  closers.push(daemon.stop);
  const env = childEnvironment(home);
  const typed = (command: string, replaced: { readonly [word: string]: string }) => cliChild(env, command.split(" ").slice(1).map((word) => replaced[word] ?? word));
  const started = await typed(start, { linkedin: integration });
  await until(async () => browser.openWindows() === 1 && browser.windows.length === 1);
  return { root, env, browser, typed, follow, rest, started };
};

describe("the key entries in the guide for a fresh start", () => {
  test("are the ones of the files that belong to no single account", async () => {
    const { root } = await signingIn();
    const made = fs.readdirSync(path.join(root, "keys")).flatMap((name) => {
      const [, account, generation] = /^journal-(.+)-(.+)\.key$/u.exec(name) ?? [];
      return account === undefined || generation === undefined ? [] : [credentialId({ purpose: "journal", account, generation })];
    });
    const named = Array.from(textOf("start-fresh.txt").matchAll(/ownmcp\/journal\/\S+/gu), ([entry]) => entry);
    expect(named.sort()).toEqual(made.sort());
    expect(made.length).toBeGreaterThan(0);
  });
});

describe("the sign-in of the setup guide", () => {
  test("connects an account with the commands as the guide writes them, once the person closed the window", async () => {
    const { env, browser, typed, follow, rest, started } = await signingIn();
    const { attempt } = Schema.decodeUnknownSync(Started)(started.output);
    browser.signsIn("ann");
    browser.closes();
    const states: Array<unknown> = [];
    await until(async () => {
      const { output } = await typed(follow, { ATTEMPT: attempt });
      states.push(output);
      return JSON.stringify(output).includes('"connected"');
    });
    const listed = await cliChild(env, ["account", "list"]);
    expect({ rest, started: started.exitCode, end: states.at(-1), listed }).toEqual({
      rest: [expect.stringMatching(/^op read .+ --secret-stdin$/u)],
      started: 6,
      end: { state: "connected", attempt, account: expect.any(String) },
      listed: { exitCode: 0, output: { accounts: [expect.objectContaining({ integration, state: "active" })] } },
    });
  });
});
