import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { localClients } from "@ownmcp/actions/clients";
import { Effect, Schema } from "effect";
import { enrolmentWith, scriptedBrowser, stableChrome } from "../test/connect-engine.ts";
import { commandsIn, connectsAccount, guides } from "../test/guides.ts";
import { scratch } from "../test/harness.ts";
import { childEnvironment, childTarget, cliChild, integration, platformAt, runDaemon } from "../test/platform-engine.ts";
import { until } from "../test/registered-accounts.ts";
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
    expect({ none, directory, file: guidesBeside(engine) }).toEqual({ none: {}, directory: {}, file: { local } });
  });

  test.skipIf(process.platform === "win32")("are not named when a link leads out of the installation", () => {
    const root = scratch("guides-link");
    const engine = path.join(root, "bin", "ownmcp-engine");
    fs.mkdirSync(guidesFolder(engine), { recursive: true });
    fs.writeFileSync(path.join(root, "elsewhere.txt"), "elsewhere");
    fs.symlinkSync(path.join(root, "elsewhere.txt"), path.join(guidesFolder(engine), "local.txt"));
    expect(guidesBeside(engine)).toEqual({});
  });

  test("name every assistant except the two that the app does not offer yet", () => {
    const text = textOf("local.txt");
    expect(localClients.map(({ id }) => id).filter((id) => !text.includes(id))).toEqual(["claude-desktop", "grok-terminal"]);
  });
});

const Started = Schema.Struct({ attempt: Schema.String });

describe("the sign-in of the setup guide", () => {
  test("connects an account with the commands as the guide writes them, once the person closed the window", async () => {
    const commands = commandsIn(textOf("local.txt")).filter(connectsAccount);
    const [start, follow, ...rest] = commands;
    if (start === undefined || follow === undefined) throw new Error(`The guide has ${commands.length} commands for a sign-in.`);
    const root = scratch("guide-root");
    const home = scratch("guide-home");
    const browser = scriptedBrowser(root);
    const daemon = runDaemon(platformAt(root).place, await Effect.runPromise(childTarget(home)), undefined, enrolmentWith(browser, [stableChrome]));
    await daemon.announced;
    closers.push(daemon.stop);
    const env = childEnvironment(home);
    const typed = (command: string, replaced: { readonly [word: string]: string }) => cliChild(env, command.split(" ").slice(1).map((word) => replaced[word] ?? word));
    const started = await typed(start, { linkedin: integration });
    const { attempt } = Schema.decodeUnknownSync(Started)(started.output);
    await until(async () => browser.openWindows() === 1 && browser.windows.length === 1);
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
      rest: [],
      started: 0,
      end: { state: "connected", attempt, account: expect.any(String) },
      listed: { exitCode: 0, output: { accounts: [expect.objectContaining({ integration, state: "active" })] } },
    });
  });
});
