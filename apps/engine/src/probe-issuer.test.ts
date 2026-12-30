import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Credentials, unavailable } from "@ownmcp.dev/mirror/credential";
import { Cause, Effect, Exit } from "effect";
import { Command } from "effect/cli";
import { scratch } from "../test/harness.ts";
import { identifier } from "../test/installed-targets.ts";
import { testEngine } from "../test/platform-engine.ts";
import { issuerAt } from "../test/tailscale-route/issuer.ts";
import { closeRoutes } from "../test/tailscale-route/harness.ts";
import { forgotten, type IssuerRun, probeIssuer } from "./probe-issuer.ts";
import { SupervisorChannel } from "./supervised.ts";
import { IssuerStore } from "./tailscale-route/issuer/issuer.ts";
import { layerRouteSwitch } from "./tailscale-route/serve/switch.ts";

const homes = ["HOME", "XDG_DATA_HOME", "LOCALAPPDATA"];

const treeOf = (root: string) => fs.readdirSync(root, { recursive: true, encoding: "utf8" }).toSorted().map((name) => [name, fs.lstatSync(path.join(root, name)).mtimeMs]);

const probed = async (home: string, folder: string, ...flags: ReadonlyArray<string>) => {
  const environment = { ...process.env, ...Object.fromEntries(homes.map((name) => [name, home])), OWNMCP_PROBE: "1" };
  const child = Bun.spawn([process.execPath, ...testEngine, "probe", "issuer", folder, ...flags], { env: environment, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exit, stdout, stderr };
};

const withRealFolder = () => {
  const home = fs.realpathSync(scratch("probe-real"));
  const real = process.platform === "darwin" ? path.join(home, "Library", "Application Support", identifier) : path.join(home, identifier);
  fs.mkdirSync(path.join(real, "storage"), { recursive: true });
  fs.writeFileSync(path.join(real, "installation"), "kept");
  return { home, real };
};

describe("the folder of the sign-in probe", () => {
  test.each([
    ["the data folder of OwnMCP", (real: string) => real],
    ["a link to it", (real: string, home: string) => {
      const link = path.join(home, "link");
      fs.symlinkSync(real, link, "junction");
      return link;
    }],
    ["a new folder in it", (real: string) => path.join(real, "probe")],
    ["the folder around it", (real: string) => path.dirname(real)],
  ] as const)("is refused when it is %s, and nothing in the data folder changes", async (_name, folderOf) => {
    const { home, real } = withRealFolder();
    const folder = folderOf(real, home);
    const before = treeOf(real);
    const { exit, stdout, stderr } = await probed(home, folder);
    expect({ exit, stdout, isNamed: stderr.includes("This folder is the data folder of OwnMCP, holds it or lies in it."), tree: treeOf(real) }).toEqual({ exit: 1, stdout: "", isNamed: true, tree: before });
  });

  test("is refused when it holds files of someone else, which stay as they are", async () => {
    const { home } = withRealFolder();
    const folder = path.join(home, "foreign");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "letter.txt"), "kept");
    const before = treeOf(folder);
    const { exit, stdout, stderr } = await probed(home, folder);
    expect({ exit, stdout, isNamed: stderr.includes("This folder holds files that no earlier run of this probe made."), tree: treeOf(folder) }).toEqual({ exit: 1, stdout: "", isNamed: true, tree: before });
  });

  test.each([
    ["has no name of the probe", () => "kept"],
    ["begins with the name of the probe alone", (own: string) => `${own}0.kept`],
  ] as const)("keeps every key when its note holds one that %s", async (_name, foreign) => {
    const { home } = withRealFolder();
    const folder = path.join(home, "probe");
    fs.mkdirSync(folder);
    const own = `probe-${createHash("sha256").update(fs.realpathSync.native(folder)).digest("hex").slice(0, 16)}`;
    const keys = [`${own}.kept`, foreign(own)].map((account) => ({ purpose: "issuer", account, generation: "1" }));
    fs.writeFileSync(path.join(folder, "probe-issuer.json"), JSON.stringify({ keys }));
    const before = treeOf(folder);
    const { exit, stdout, stderr } = await probed(home, folder, "--forget");
    expect({ exit, stdout, isNamed: stderr.includes("names a key that no run of this probe over this folder made. Every key stays."), tree: treeOf(folder) }).toEqual({ exit: 1, stdout: "", isNamed: true, tree: before });
  });

  test("keeps its note when the credential store is locked, and --forget names the lock", async () => {
    const folder = fs.realpathSync.native(scratch("probe-locked"));
    const own = `probe-${createHash("sha256").update(folder).digest("hex").slice(0, 16)}`;
    const note = JSON.stringify({ keys: [{ purpose: "issuer", account: `${own}.kept`, generation: "1" }] });
    fs.writeFileSync(path.join(folder, "probe-issuer.json"), note);
    const locked = unavailable("ItemLocked");
    const vault: Credentials["Service"] = { keyring: Effect.succeed(locked), lookup: () => Effect.succeed(locked), create: () => Effect.succeed(locked), remove: () => Effect.succeed(locked) };
    const exit = await Effect.runPromiseExit(Effect.provideService(forgotten(folder), Credentials, vault));
    expect({ reason: Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit, note: fs.readFileSync(path.join(folder, "probe-issuer.json"), "utf8") }).toEqual({
      reason: expect.objectContaining({ message: expect.stringContaining("refused to remove a key: StoreLocked (store_locked): ItemLocked. The note still names every key. Unlock the store") }),
      note,
    });
  });
});

test.skipIf(process.platform !== "linux").each([[[]], [["--serve"]]])("the sign-in probe with the flags %j gives a key the name of its folder", async (flags) => {
  const folder = path.join(scratch("probe-keys"), "data");
  const ref = { purpose: "issuer", account: "test-alone", generation: "1" } as const;
  const run = ({ credentials }: IssuerRun) =>
    Credentials.use(({ create, remove }) => Effect.andThen(Effect.exit(create(ref, new Uint8Array(32))), Effect.exit(remove(ref)))).pipe(Effect.provide(credentials), Effect.asVoid);
  await Effect.runPromise(Command.runWith(probeIssuer(run), { version: "1" })([folder, ...flags]).pipe(Effect.provide(BunServices.layer)));
  const own = `probe-${createHash("sha256").update(fs.realpathSync.native(folder)).digest("hex").slice(0, 16)}`;
  expect(JSON.parse(fs.readFileSync(path.join(folder, "probe-issuer.json"), "utf8"))).toEqual({ keys: [{ ...ref, account: `${own}.test-alone` }] });
});

describe("the sign-in probe", () => {
  afterEach(closeRoutes);

  test.each([
    ["a name outside a tailnet", ["--host", "evil.example"], "--host takes the name of a device in a tailnet"],
    ["localhost", ["--host", "localhost:8080"], "--host takes the name of a device in a tailnet"],
    ["a name with a port that no address has", ["--host", "device.net.ts.net:65536"], "--host takes the name of a device in a tailnet"],
    ["a port above the range", ["--port", "65536"], "--port takes a number of 0 to 65535."],
    ["a port below the range", ["--port", "-1"], "--port takes a number of 0 to 65535."],
    ["a port of the stand-in beside the installed Tailscale", ["--serve", "--port", "0"], "so --serve takes neither."],
    ["a name of the stand-in beside the installed Tailscale", ["--serve", "--host", "device.net.ts.net"], "so --serve takes neither."],
    ["the desktop app without the installed Tailscale", ["--supervised"], "--supervised goes with --serve."],
  ] as const)("refuses %s before it makes its folder", async (_name, flags, reason) => {
    const { home } = withRealFolder();
    const folder = path.join(home, "probe");
    const { exit, stdout, stderr } = await probed(home, folder, ...flags);
    expect({ exit, stdout, isNamed: stderr.includes(reason), isMade: fs.existsSync(folder) }).toEqual({ exit: 1, stdout: "", isNamed: true, isMade: false });
  });

  test("ends with the reason when its route does not open", async () => {
    const { issuer } = await issuerAt(scratch("probe-route"));
    const run = ({ route }: IssuerRun) =>
      Effect.gen(function* () {
        const { ended } = yield* SupervisorChannel;
        yield* Effect.exit(Effect.scoped(route(() => Effect.die(new TypeError("closed")))));
        yield* Effect.timeoutOption(ended, "2 seconds");
      }).pipe(Effect.provideService(IssuerStore, issuer), Effect.provide(layerRouteSwitch(path.join(scratch("probe-switch"), "tailscale-route.json"))));
    const exit = await Effect.runPromiseExit(Command.runWith(probeIssuer(run), { version: "1" })([path.join(scratch("probe-closed"), "data")]).pipe(Effect.provide(BunServices.layer)));
    expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit).toMatchObject({ _tag: "ProbeRefused", message: "The route does not open: TypeError" });
  });
});
