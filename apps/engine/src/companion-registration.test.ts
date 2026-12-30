import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { registrationFile } from "./companion-origin.ts";
import { register, registerAndTell, registration } from "./companion-registration.ts";

const origin = `chrome-extension://${"a".repeat(32)}/`;

const earlier = `chrome-extension://${"b".repeat(32)}/`;

const other = `chrome-extension://${"c".repeat(32)}/`;

const host = "/Applications/OwnMCP.app/Contents/MacOS/ownmcp-native-host";

const inHome = async <A>(work: (home: string) => Promise<A>) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ownmcp-registration-"));
  try {
    return await work(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
};

const registering = (there: string | undefined, { at = host, folder = true }: { readonly at?: string; readonly folder?: boolean } = {}) =>
  inHome(async (home) => {
    const chrome = path.join(home, "Chrome");
    const file = path.join(chrome, "NativeMessagingHosts", registrationFile);
    if (folder) fs.mkdirSync(chrome);
    if (there !== undefined) {
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, there);
    }
    const before = there === undefined ? undefined : fs.statSync(file).ino;
    const outcome = await Effect.runPromise(register({ chrome, host: at, origin, earlier: [earlier] }));
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
    return { outcome, text, touched: before !== undefined && fs.statSync(file).ino !== before, files: fs.existsSync(path.dirname(file)) ? fs.readdirSync(path.dirname(file)) : [] };
  });

const ours = registration(host, origin);

const changed = (change: object) => JSON.stringify({ ...JSON.parse(ours), ...change });

const movedAway = changed({ path: "/Users/ada/Apps/OwnMCP.app/Contents/MacOS/ownmcp-native-host" });

test("writes the file that Chrome reads, with the program beside the engine and the one extension", async () => {
  const { outcome, text, files } = await registering(undefined);
  expect({ outcome, file: JSON.parse(text ?? "null"), files }).toEqual({
    outcome: "written",
    file: { name: "dev.ownmcp.companion", description: expect.any(String), path: host, type: "stdio", allowed_origins: [origin] },
    files: ["dev.ownmcp.companion.json"],
  });
});

test("leaves a file alone that is already right", async () => {
  expect(await registering(ours)).toEqual({ outcome: "in place", text: ours, touched: false, files: [registrationFile] });
});

test.each([
  ["the app moved to another folder", movedAway],
  ["an earlier release registered another extension", changed({ allowed_origins: [earlier], description: "Another text" })],
])("replaces its own file after %s", async (_, there) => {
  expect(await registering(there)).toEqual({ outcome: "written", text: ours, touched: true, files: [registrationFile] });
});

test.each([
  ["with another extension", changed({ allowed_origins: [other] })],
  ["with a second extension", changed({ allowed_origins: [origin, other] })],
  ["with another program", changed({ path: "/usr/local/bin/bridge" })],
  ["with a field that OwnMCP does not write", changed({ supports_native_initiated_connections: true })],
  ["with another name", changed({ name: "dev.example.companion" })],
  ["that is no JSON", "{"],
])("leaves the file of somebody else %s byte for byte", async (_, there) => {
  expect(await registering(there)).toEqual({ outcome: "foreign", text: there, touched: false, files: [registrationFile] });
});

const placed = (home: string) => {
  const chrome = path.join(home, "Chrome");
  const file = path.join(chrome, "NativeMessagingHosts", registrationFile);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return { chrome, file };
};

test.skipIf(process.platform === "win32")("leaves a link in the place of the file, and the file behind it", () =>
  inHome(async (home) => {
    const { chrome, file } = placed(home);
    const behind = path.join(home, "own.json");
    fs.writeFileSync(behind, movedAway);
    fs.symlinkSync(behind, file);
    const outcome = await Effect.runPromise(register({ chrome, host, origin }));
    expect({ outcome, link: fs.lstatSync(file).isSymbolicLink(), text: fs.readFileSync(behind, "utf8") }).toEqual({ outcome: "foreign", link: true, text: movedAway });
  }));

test.skipIf(process.platform === "win32")("leaves a file that it may not read", () =>
  inHome(async (home) => {
    const { chrome, file } = placed(home);
    fs.writeFileSync(file, movedAway);
    fs.chmodSync(file, 0o000);
    const outcome = await Effect.runPromise(register({ chrome, host, origin }));
    fs.chmodSync(file, 0o600);
    expect({ outcome, text: fs.readFileSync(file, "utf8") }).toEqual({ outcome: "foreign", text: movedAway });
  }));

test.skipIf(process.platform === "win32")("the engine starts where Chrome's folder refuses the file", () =>
  inHome(async (home) => {
    const chrome = path.join(home, "Chrome");
    fs.mkdirSync(chrome);
    fs.chmodSync(chrome, 0o500);
    const exit = await Effect.runPromiseExit(registerAndTell({ chrome, host, origin }));
    fs.chmodSync(chrome, 0o700);
    expect({ exit: exit._tag, files: fs.readdirSync(chrome) }).toEqual({ exit: "Success", files: [] });
  }));

test.each([
  ["without Chrome", { folder: false }],
  ["from the disk image", { at: "/Volumes/OwnMCP/OwnMCP.app/Contents/MacOS/ownmcp-native-host" }],
  ["from the place macOS gives a downloaded app for one start", { at: "/private/var/folders/x/T/AppTranslocation/1/d/OwnMCP.app/Contents/MacOS/ownmcp-native-host" }],
])("writes nothing %s", async (_, options) => {
  expect(await registering(undefined, options)).toEqual({ outcome: "left out", text: undefined, touched: false, files: [] });
});
