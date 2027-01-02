import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Effect, Option } from "effect";
import { manifestIn, memberIn } from "../../test/client-entry.ts";
import { claudeOn as on, connectIn, definition, destinationIn, extensionPlacesOn, installationOf, installExtension as install, type Options, outcomeOf, prepareDirectory, reconcileIn, type Root, rootIn, undoIn, using } from "../../test/configurator-fixture.ts";
import { windowsPlacesHere } from "../../test/windows-places.ts";
import { system } from "../system.ts";
import { bundleIn } from "./bundle.ts";
import type { Point } from "./configurator.ts";
import { freshInstallation } from "./installation.ts";

const claude = definition("claude-desktop");

const options: Options = { on, qualified: false };

const places = extensionPlacesOn(on).map((_, index) => index);

const connect = (where: Root, more: Options = {}) => connectIn(where, "claude-desktop", { ...options, ...more });

const undo = (where: Root, asked = options) => undoIn(where, "claude-desktop", asked);

const known = new Map<string, { readonly disconnected?: true }>([
  ["default", {}],
  ["closed", { disconnected: true }],
]);

const registration = async (where: Root, asked = options) => outcomeOf(await using(where, (configurator) => configurator.registration(claude, { chosen: "default", find: (profile) => Effect.succeed(Option.fromUndefinedOr(known.get(profile))) }), asked));

const profiles = async (where: Root, asked = options) => outcomeOf(await using(where, (configurator) => configurator.profilesIn(claude), asked));

const step = (destination: string) => ({ ok: { state: "client_managed", reason: "extension", destination, step: expect.objectContaining({ kind: "add" }) } });

describe("the file that installs OwnMCP in the Claude app", () => {
  test("starts the installed program with the profile and the installation, is for the person alone, and leaves the settings file alone", async () => {
    const where = rootIn("bundle");
    const file = bundleIn(where.data);
    expect(await connect(where)).toEqual(step(file));
    expect(JSON.parse(manifestIn(file))).toEqual({
      manifest_version: "0.3",
      name: "ownmcp",
      display_name: "OwnMCP",
      version: expect.any(String),
      description: expect.any(String),
      long_description: expect.any(String),
      author: { name: "OwnMCP" },
      icon: "icon.png",
      server: { type: "binary", entry_point: where.command, mcp_config: { command: where.command, args: ["--client-profile", "default", "--installation", installationOf(where)] } },
      tools_generated: true,
      compatibility: { platforms: [on] },
    });
    expect(fs.existsSync(destinationIn(where, claude, on))).toBe(false);
    if (system !== "win32") expect([file, path.dirname(file)].map((place) => fs.statSync(place).mode & 0o777)).toEqual([0o600, 0o700]);
  });

  test("shows the icon of the app", async () => {
    const where = rootIn("bundle-icon");
    await connect(where);
    const app = fs.readFileSync(new URL("../../../desktop/src-tauri/icons/icon.png", import.meta.url));
    expect(memberIn(bundleIn(where.data), "icon.png").equals(app)).toBe(true);
  });

  test("is written new on each connect, with nothing beside it", async () => {
    const where = rootIn("bundle-again");
    const file = bundleIn(where.data);
    await connect(where);
    const first = fs.readFileSync(file);
    fs.writeFileSync(file, "changed by another program");
    fs.writeFileSync(`${file}.new`, "left by a crash");
    expect(await connect(where)).toEqual(step(file));
    expect({ same: fs.readFileSync(file).equals(first), names: fs.readdirSync(path.dirname(file)) }).toEqual({ same: true, names: ["OwnMCP.mcpb"] });
  });

  test("is not written when the installed program does not answer, and the next connect works", async () => {
    const where = rootIn("bundle-silent");
    const file = bundleIn(where.data);
    expect(await connect(where, { answers: () => Effect.succeed(false) })).toEqual({ error: { _tag: "InstalledCommandFailed" } });
    expect(fs.existsSync(file)).toBe(false);
    expect(await connect(where)).toEqual(step(file));
  });

  test("is not promised when OwnMCP cannot write it, and the next connect works", async () => {
    const where = rootIn("bundle-refused");
    const file = bundleIn(where.data);
    fs.mkdirSync(path.join(file, "in the way"), { recursive: true });
    expect(await connect(where)).toEqual({ error: { _tag: "NotSaved" } });
    fs.rmSync(file, { recursive: true });
    expect(await connect(where)).toEqual(step(file));
  });

  test("is gone after a disconnect, with the half file that a crash left", async () => {
    const where = rootIn("bundle-half");
    const file = bundleIn(where.data);
    await connect(where);
    fs.writeFileSync(`${file}.new`, "left by a crash");
    await undo(where);
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
  });
});

const launchAs = (where: Root, profile: string) => ({ command: where.command, args: ["--client-profile", profile, "--installation", installationOf(where)] });

const manifestAs = (where: Root, profile: string) => JSON.stringify({ server: { mcp_config: launchAs(where, profile) } });

describe("the extension of OwnMCP in the Claude app", () => {
  test.each(places)("counts as its entry in place %d, and a disconnect deletes the file and leaves the extension to the person", async (index) => {
    const where = rootIn(`extension-${index}`);
    const file = bundleIn(where.data);
    const before = await registration(where);
    await connect(where);
    const installed = install(where, manifestIn(file), index);
    expect({ before, after: await registration(where), profiles: await profiles(where), again: await connect(where) }).toEqual({
      before: { ok: { state: "absent" } },
      after: { ok: { state: "valid", profile: "default" } },
      profiles: { ok: { named: ["default"], unread: false } },
      again: { ok: { state: "already_configured", destination: installed } },
    });
    expect(await undo(where)).toEqual({ ok: { state: "client_managed", reason: "extension", destination: installed, step: expect.objectContaining({ kind: "remove" }) } });
    expect({ file: fs.existsSync(file), installed: fs.existsSync(installed) }).toEqual({ file: false, installed: true });
    fs.rmSync(path.dirname(installed), { recursive: true });
    expect(await undo(where)).toEqual({ ok: { state: "already_absent", destination: destinationIn(where, claude, on) } });
  });

  test("of another installation is not ours: a connect gives a new file, a disconnect says that it cannot tell", async () => {
    const where = rootIn("extension-other");
    await connect(where);
    install(where, manifestIn(bundleIn(where.data)).replace(installationOf(where), freshInstallation()));
    expect({ registration: await registration(where), connect: await connect(where), undo: await undo(where) }).toEqual({
      registration: { ok: { state: "changed" } },
      connect: step(bundleIn(where.data)),
      undo: { error: { _tag: "ClientRegistrationChanged" } },
    });
    expect(fs.existsSync(bundleIn(where.data))).toBe(false);
  });

  test("that OwnMCP cannot read is unknown, and a connect repairs it with a new file", async () => {
    const where = rootIn("extension-broken");
    install(where, "{");
    expect({ profiles: await profiles(where), registration: await registration(where), connect: await connect(where), undo: await undo(where) }).toEqual({
      profiles: { ok: { named: [], unread: true } },
      registration: { ok: { state: "unknown" } },
      connect: step(bundleIn(where.data)),
      undo: { error: { _tag: "ConfigUnreadable" } },
    });
  });

  test("counts beside an entry in the settings file, and a disconnect names it once the entry is gone", async () => {
    const where = rootIn("extension-beside-entry");
    const installed = install(where, manifestAs(where, "work"));
    prepareDirectory(where, claude, on);
    const file = destinationIn(where, claude, on);
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { ownmcp: launchAs(where, "default") } }));
    expect(await profiles(where)).toEqual({ ok: { named: ["default", "work"], unread: false } });
    fs.writeFileSync(file, JSON.stringify({ mcpServers: {} }));
    expect(await undo(where)).toEqual({ ok: expect.objectContaining({ state: "client_managed", reason: "extension", destination: installed }) });
  });

  test("still names its profile when OwnMCP cannot read the settings file", async () => {
    const where = rootIn("extension-beside-broken-entry");
    install(where, manifestAs(where, "work"));
    prepareDirectory(where, claude, on);
    fs.writeFileSync(destinationIn(where, claude, on), "{");
    expect(await profiles(where)).toEqual({ ok: { named: ["work"], unread: true } });
  });

  test("is left when a disconnect deletes the file that OwnMCP wrote, and the answer names it", async () => {
    const where = rootIn("extension-beside-own-file");
    prepareDirectory(where, claude, on);
    const qualified = { on, qualified: true };
    expect(await connectIn(where, "claude-desktop", qualified)).toEqual({ ok: expect.objectContaining({ state: "applied" }) });
    const installed = install(where, manifestAs(where, "work"));
    expect(await undoIn(where, "claude-desktop", qualified)).toEqual({ ok: expect.objectContaining({ state: "client_managed", reason: "extension", destination: installed }) });
    expect(fs.existsSync(destinationIn(where, claude, on))).toBe(false);
  });

  test.each([
    ["settings", "changed"],
    ["settings", "unreadable"],
    ["extension", "changed"],
    ["extension", "unreadable"],
  ] as const)("a disconnect keeps the step for our entry in the %s, and says that the entry in the other place is %s", async (ours, alsoLeft) => {
    const where = rootIn("two-places");
    const byHand = { command: "cmd", args: ["/c", where.command, "--client-profile", "work"] };
    const textOf = (place: typeof ours, wrap: (launch: object) => object) => (place !== ours && alsoLeft === "unreadable" ? "{" : JSON.stringify(wrap(place === ours ? launchAs(where, "default") : byHand)));
    prepareDirectory(where, claude, on);
    const settings = destinationIn(where, claude, on);
    const inSettings = textOf("settings", (ownmcp) => ({ mcpServers: { ownmcp } }));
    fs.writeFileSync(settings, inSettings);
    const inExtension = textOf("extension", (mcp_config) => ({ server: { mcp_config } }));
    const extension = install(where, inExtension);
    const left = ours === "settings" ? { reason: "shared_file", destination: settings } : { reason: "extension", destination: extension };
    expect(await undo(where)).toEqual({ ok: { state: "client_managed", ...left, step: expect.objectContaining({ kind: "remove" }), alsoLeft } });
  });

  test("that OwnMCP cannot read counts more than a changed entry in the settings file", async () => {
    const where = rootIn("two-unsure-places");
    prepareDirectory(where, claude, on);
    fs.writeFileSync(destinationIn(where, claude, on), JSON.stringify({ mcpServers: { ownmcp: { command: "other" } } }));
    install(where, "{");
    expect(await undo(where)).toEqual({ error: { _tag: "ConfigUnreadable" } });
  });

  test.each([
    ["changed", "ClientRegistrationChanged", JSON.stringify({ server: { mcp_config: { command: "other" } } })],
    ["unreadable", "ConfigUnreadable", "{"],
  ])("that is %s is in the first answer after a disconnect that a crash stopped", async (_, error, manifest) => {
    const where = rootIn("crash-beside");
    install(where, manifest);
    const crash = (point: Point) => (point === "undo:intent" ? Effect.die(new Error("crash")) : Effect.void);
    await expect(undoIn(where, "claude-desktop", { ...options, reached: crash })).rejects.toThrow("crash");
    expect(outcomeOf(await using(where, (configurator) => Effect.andThen(configurator.reconcile, configurator.undo({ client: claude })), options))).toEqual({ error: expect.objectContaining({ _tag: error }) });
  });
});

describe("the extension of OwnMCP in the two places of the Claude app on Windows", () => {
  windowsPlacesHere();
  const windows: Options = { on: "win32", qualified: false };
  const installed = (where: Root, profile: string, index: number) => install(where, manifestAs(where, profile), index, "win32");

  test.each([
    ["closed", "default"],
    ["default", "closed"],
  ])("reads as connected through the open profile when one place names %s and the other %s", async (first, second) => {
    const where = rootIn("extension-open");
    installed(where, first, 0);
    installed(where, second, 1);
    expect(await registration(where, windows)).toEqual({ ok: { state: "valid", profile: "default" } });
  });

  test("counts in both places when Claude is installed twice, also when OwnMCP cannot read one of them", async () => {
    const where = rootIn("extension-twice");
    const first = installed(where, "work", 0);
    const second = installed(where, "default", 1);
    expect(await profiles(where, windows)).toEqual({ ok: { named: ["work", "default"], unread: false } });
    expect(await undo(where, windows)).toEqual({ ok: expect.objectContaining({ reason: "extension", destination: first, alsoThere: [expect.objectContaining({ reason: "extension", destination: second })] }) });
    fs.writeFileSync(first, "{");
    expect({ profiles: await profiles(where, windows), registration: await registration(where, windows), undo: await undo(where, windows) }).toEqual({
      profiles: { ok: { named: ["default"], unread: true } },
      registration: { ok: { state: "valid", profile: "default" } },
      undo: { ok: expect.objectContaining({ reason: "extension", destination: second, alsoLeft: "unreadable" }) },
    });
    fs.rmSync(second);
    expect(await undo(where, windows)).toEqual({ error: { _tag: "ConfigUnreadable" } });
  });
});
