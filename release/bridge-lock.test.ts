import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Arborist from "@npmcli/arborist";
import { Result } from "effect";
import { integrityOf, packageTar, packed } from "../apps/engine/test/bridge/archives.ts";
import { fingerprintOf, lockedFingerprint } from "../apps/engine/src/bridge/fingerprint.ts";
import { decodeLock, npmRegistry } from "../apps/engine/src/bridge/lock.ts";
import { changedPaths } from "./bridge-archives.ts";
import { archivesFrom, frozenTree, lockOf, measured, type Platform, projected, resolveLockfile } from "./bridge-lock.ts";

type Entry = Readonly<Record<string, unknown>>;
type Lockfile = { readonly packages: Readonly<Record<string, Entry>> };

const retained = path.join(import.meta.dir, "fixtures", "linejs-3.6.12");
const lockfile = JSON.parse(await readFile(path.join(retained, "package-lock.json"), "utf8")) as Lockfile;
const pathsOf = ({ packages }: Lockfile) => Object.keys(packages).filter((place) => place !== "").toSorted();
const nameOf = (place: string) => place.slice(place.lastIndexOf("node_modules/") + "node_modules/".length);

const work = await mkdtemp(path.join(tmpdir(), "bridge-lock-"));
afterAll(() => rm(work, { recursive: true, force: true }));

const folderWith = async (name: string, packages: Lockfile["packages"], manifest: Entry = packages[""] ?? {}) => {
  const folder = path.join(work, name);
  await mkdir(folder, { recursive: true });
  await Promise.all([writeFile(path.join(folder, "package.json"), JSON.stringify(manifest)), writeFile(path.join(folder, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, requires: true, packages }))]);
  return folder;
};

const linux: Platform = { os: "linux", cpu: "x64", libc: "glibc" };

describe("the frozen lockfile of LINEJS 3.6.12", () => {
  test("is read with the pinned tools, each placement at its path", async () => {
    const versions = await Promise.all(["@npmcli/arborist", "npm-install-checks"].map(async (name) => ((await Bun.file(path.join(import.meta.dir, "..", "node_modules", name, "package.json")).json()) as { version: string }).version));
    expect(versions).toEqual(["10.0.5", "9.0.0"]);
    const placements = projected(await frozenTree(retained), linux).map(({ location }) => location);
    expect(placements).toHaveLength(21);
    expect(placements.toSorted()).toEqual(pathsOf(lockfile));
  });

  test("has no placement in a tree that is read from an empty node_modules", async () => {
    expect((await new Arborist({ path: retained }).loadActual()).edgesOut.get("@evex-dev/linejs")?.to ?? null).toBeNull();
  });
});

const packumentsOf = (packages: Lockfile["packages"]) =>
  new Map(
    Object.entries(packages).flatMap(([place, { version, resolved, integrity, ...manifest }]) =>
      place === "" ? [] : [[nameOf(place), { name: nameOf(place), "dist-tags": { latest: version }, versions: { [String(version)]: { ...manifest, name: nameOf(place), version, dist: { tarball: resolved, integrity } } } }] as const],
    ),
  );

describe("a resolution", () => {
  const scoped: Lockfile["packages"] = {
    "node_modules/@evex-dev/app": { version: "1.0.0", resolved: `${npmRegistry}/@evex-dev/app/-/app-1.0.0.tgz`, integrity: integrityOf(new Uint8Array()), peerDependencies: { "asked-peer": "1.0.0" } },
    "node_modules/asked-peer": { version: "1.0.0", resolved: `${npmRegistry}/asked-peer/-/asked-peer-1.0.0.tgz`, integrity: integrityOf(new Uint8Array()) },
  };
  const packuments = new Map([...packumentsOf(lockfile.packages), ...packumentsOf(scoped)]);
  const credentials: (string | null)[] = [];
  const foreign: string[] = [];
  const servers: Bun.Server<undefined>[] = [];
  const serve = (fetch: (request: Request) => Response) => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
    servers.push(server);
    return server.url;
  };
  let registry: URL;
  beforeAll(() => {
    registry = serve(({ url, headers }) => {
      credentials.push(headers.get("authorization"));
      const packument = packuments.get(decodeURIComponent(new URL(url).pathname.slice(1)));
      return Response.json(packument ?? {}, { status: packument === undefined ? 404 : 200 });
    });
  });
  afterAll(() => Promise.all(servers.map((server) => server.stop(true))));

  const resolved = async (folder: string, environment: Readonly<Record<string, string>> = {}, temporary = work) => {
    const program = `import { resolveLockfile } from ${JSON.stringify(path.join(import.meta.dir, "bridge-lock.ts"))};\nawait resolveLockfile(${JSON.stringify(folder)}, ${JSON.stringify({ registry: registry.origin, temporary })});`;
    const child = Bun.spawn([process.execPath, "-e", program], { env: { ...process.env, ...environment }, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    const [output, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    if (exitCode !== 0) throw new Error(`The resolution ends with ${exitCode}: ${output}`);
    return readFile(path.join(folder, "package-lock.json"), "utf8");
  };
  const pathsIn = (text: string) => pathsOf(JSON.parse(text) as Lockfile);

  test("keeps the hoisted paths when the environment asks for nested ones", async () => {
    const folder = path.join(work, "nested");
    await mkdir(folder);
    await copyFile(path.join(retained, "package.json"), path.join(folder, "package.json"));
    expect(pathsIn(await resolved(folder, { npm_config_install_strategy: "nested" }))).toEqual(pathsOf(lockfile));
  }, 180_000);

  test("reads no npm setting of the user, the project, the process or a folder above", async () => {
    const other = serve(({ url }) => {
      foreign.push(url);
      return new Response(null, { status: 500 });
    });
    const settings = `@evex-dev:registry=${other.origin}\nlegacy-peer-deps=true\n//${registry.host}/:_authToken=synthetic\n`;
    const [home, plain, folder, above] = ["home", "plain", "configured", "above"].map((name) => path.join(work, name)) as [string, string, string, string];
    const manifest = JSON.stringify({ private: true, dependencies: { "@evex-dev/app": "1.0.0" } });
    await Promise.all([home, plain, folder, above].map((each) => mkdir(each)));
    await Promise.all([
      writeFile(path.join(home, ".npmrc"), settings),
      writeFile(path.join(folder, ".npmrc"), settings),
      writeFile(path.join(above, ".npmrc"), settings),
      writeFile(path.join(above, "package.json"), JSON.stringify({ private: true, workspaces: ["*/project"] })),
      ...[plain, folder].map((each) => writeFile(path.join(each, "package.json"), manifest)),
    ]);
    const linked = path.join(work, "linked");
    await symlink(above, linked, "junction");
    const expected = await resolved(plain);
    expect(pathsIn(expected)).toEqual(["node_modules/@evex-dev/app", "node_modules/asked-peer"]);
    credentials.length = 0;
    const environment = { HOME: home, USERPROFILE: home, npm_config_legacy_peer_deps: "true", NPM_CONFIG_USERCONFIG: path.join(home, ".npmrc") };
    expect(await resolved(folder, environment, linked)).toBe(expected);
    expect(await readdir(home)).not.toContain(".npm");
    expect({ foreign, sent: credentials.filter((credential) => credential !== null), asked: credentials.length > 0 }).toEqual({ foreign: [], sent: [], asked: true });
  }, 180_000);

  const stray = packageTar("stray", "1.0.0");
  const strayFolder = path.join(work, "stray");
  const strayArchive = path.join(work, "stray.tgz");
  beforeAll(async () => {
    await mkdir(strayFolder);
    await Promise.all([writeFile(path.join(strayFolder, "package.json"), JSON.stringify({ name: "stray", version: "1.0.0" })), writeFile(strayArchive, packed(stray))]);
  });

  const stopped = async (name: string, manifest: (origin: string) => Entry, answer: (address: URL) => Response) => {
    const asked: string[] = [];
    const other = serve(({ url }) => {
      asked.push(new URL(url).pathname);
      return answer(new URL(url));
    });
    const folder = path.join(work, name);
    await mkdir(folder);
    await writeFile(path.join(folder, "package.json"), JSON.stringify({ private: true, ...manifest(other.origin) }));
    const reason = await resolveLockfile(folder, { registry: other.origin, temporary: work }).then(() => "resolved", (error: unknown) => (error instanceof Error ? error.message : String(error)));
    return { reason: reason.replaceAll(other.origin, "<other>"), asked, files: await readdir(folder) };
  };
  const strayResponse = () => new Response(packed(stray));

  type Published = Readonly<Record<string, Readonly<Record<string, Entry>>>>;
  const published = (packages: Published) => ({ origin, pathname }: URL) => {
    const name = pathname.slice(1);
    const versions = Object.fromEntries(Object.entries(packages[name] ?? {}).map(([version, manifest]) => [version, { name, version, ...manifest, dist: { tarball: `${origin}/${name}-${version}.tgz`, integrity: integrityOf(new Uint8Array()) } }]));
    return Response.json({ name, "dist-tags": { latest: Object.keys(versions).at(-1) }, versions });
  };

  test("places the version of an optional peer where npm 12.2.3 does, asks for packages alone, and the lock names the package that npm breaks", async () => {
    const { reason, asked } = await stopped(
      "optional-peer",
      () => ({ dependencies: { first: "1.0.0", second: "1.0.0" } }),
      published({ first: { "1.0.0": { peerDependencies: { shared: "^1.0.0" }, peerDependenciesMeta: { shared: { optional: true } } } }, second: { "1.0.0": { dependencies: { shared: "^2.0.0" } } }, shared: { "1.0.0": {}, "2.0.0": {} } }),
    );
    expect({ reason, asked: asked.toSorted() }).toEqual({ reason: "resolved", asked: ["/first", "/second", "/shared"] });
    const { packages } = JSON.parse(await readFile(path.join(work, "optional-peer", "package-lock.json"), "utf8")) as Lockfile;
    expect(Object.entries(packages).flatMap(([place, { version }]) => (place.endsWith("/shared") ? [[place, version]] : []))).toEqual([["node_modules/shared", "1.0.0"]]);
    const tree = await frozenTree(path.join(work, "optional-peer"));
    expect(() => projected(tree, linux)).toThrow("shared, a dependency of node_modules/second, does not fit node_modules/shared (INVALID).");
  }, 60_000);

  test("takes the newest version that runs with npm 12.2.3", async () => {
    const { reason } = await stopped("engines", () => ({ dependencies: { tool: "^1.0.0" } }), published({ tool: { "1.0.0": {}, "1.1.0": { engines: { npm: ">=12.2.3" } }, "1.2.0": { engines: { npm: "<12" } } } }));
    const { packages } = JSON.parse(await readFile(path.join(work, "engines", "package-lock.json"), "utf8")) as Lockfile;
    expect({ reason, version: packages["node_modules/tool"]?.["version"] }).toEqual({ reason: "resolved", version: "1.1.0" });
  }, 60_000);

  test("asks again after the registry answered 503 once", async () => {
    const answers = [new Response(null, { status: 503 })];
    const { reason, asked, files } = await stopped("unavailable", () => ({ dependencies: { tool: "1.0.0" } }), (address) => answers.pop() ?? published({ tool: { "1.0.0": {} } })(address));
    expect({ reason, asked, files: files.toSorted() }).toEqual({ reason: "resolved", asked: ["/tool", "/tool"], files: ["package-lock.json", "package.json"] });
  }, 60_000);

  test("stops at a package below a dependency whose peer has another version", async () => {
    const { reason, files } = await stopped(
      "peer-conflict",
      () => ({ dependencies: { host: "1.0.0" } }),
      published({ host: { "1.0.0": { dependencies: { plugin: "1.0.0", shared: "1.0.0" } } }, plugin: { "1.0.0": { peerDependencies: { shared: "2.0.0" } } }, shared: { "1.0.0": {}, "2.0.0": {} } }),
    );
    expect({ reason, files }).toEqual({ reason: expect.stringContaining("is not resolved: "), files: ["package.json"] });
  }, 60_000);

  test.each([
    ["git", (origin: string) => `git+${origin}/stray.git`],
    ["remote", (origin: string) => `${origin}/stray.tgz`],
    ["file", () => pathToFileURL(strayArchive).href],
    ["directory", () => pathToFileURL(strayFolder).href],
  ])("stops at a dependency of the type %s before any request", async (type, address) => {
    const { reason, ...seen } = await stopped(`from-${type}`, (origin) => ({ dependencies: { stray: address(origin) } }), strayResponse);
    expect(reason).toContain(`is not resolved: Fetching packages of type "${type}" have been disabled (stray@`);
    expect(seen).toEqual({ asked: [], files: ["package.json"] });
  }, 60_000);

  test("stops at a package with bundled dependencies before it asks for the archive", async () => {
    const { reason, ...seen } = await stopped(
      "bundled",
      () => ({ dependencies: { stray: "1.0.0" } }),
      ({ origin, pathname }) =>
        pathname === "/stray"
          ? Response.json({ name: "stray", "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { name: "stray", version: "1.0.0", dependencies: { inner: "1.0.0" }, bundleDependencies: ["inner"], dist: { tarball: `${origin}/stray.tgz`, integrity: integrityOf(packed(stray)) } } } })
          : strayResponse(),
    );
    expect(reason).toContain('is not resolved: Fetching packages of type "remote" have been disabled (<other>/stray.tgz)');
    expect(seen).toEqual({ asked: ["/stray"], files: ["package.json"] });
  }, 60_000);

  test("an optional dependency from another place is absent from the lockfile, and the lock is not written", async () => {
    const { reason, asked, files } = await stopped("optional", (origin) => ({ optionalDependencies: { stray: `${origin}/stray.tgz` } }), strayResponse);
    expect({ reason, asked, files: files.toSorted() }).toEqual({ reason: "resolved", asked: [], files: ["package-lock.json", "package.json"] });
    const tree = await frozenTree(path.join(work, "optional"));
    expect(() => projected(tree, linux)).toThrow("stray, a dependency of the package.json, is absent from the lockfile.");
  }, 60_000);
});

const locked = (version: string, extra: Entry = {}): Entry => ({ version, resolved: `${npmRegistry}/x/-/x-${version}.tgz`, integrity: integrityOf(new Uint8Array()), ...extra });

const invented: Lockfile["packages"] = {
  "": { dependencies: { app: "1.0.0", plugin: "1.0.0", host: "1.0.0" } },
  "node_modules/app": locked("1.0.0", {
    dependencies: { host: "2.0.0", plugin: "2.0.0" },
    optionalDependencies: { "for-mac": "1.0.0", "for-windows": "1.0.0", "for-glibc": "1.0.0", "for-musl": "1.0.0", "not-windows": "1.0.0", "not-arm": "1.0.0" },
    peerDependencies: { "absent-peer": "1.0.0" },
    peerDependenciesMeta: { "absent-peer": { optional: true } },
  }),
  "node_modules/app/node_modules/host": locked("2.0.0"),
  "node_modules/app/node_modules/plugin": locked("2.0.0", { peerDependencies: { host: "2.0.0" } }),
  "node_modules/host": locked("1.0.0"),
  "node_modules/plugin": locked("1.0.0", { peerDependencies: { host: "1.0.0" } }),
  "node_modules/for-mac": locked("1.0.0", { optional: true, os: ["darwin"] }),
  "node_modules/for-windows": locked("1.0.0", { optional: true, os: ["win32"], cpu: ["x64"], dependencies: { "windows-child": "1.0.0" } }),
  "node_modules/windows-child": locked("1.0.0", { optional: true }),
  "node_modules/for-glibc": locked("1.0.0", { optional: true, os: ["linux"], libc: ["glibc"] }),
  "node_modules/for-musl": locked("1.0.0", { optional: true, os: ["linux"], libc: ["musl"] }),
  "node_modules/not-windows": locked("1.0.0", { optional: true, os: ["!win32"] }),
  "node_modules/not-arm": locked("1.0.0", { optional: true, cpu: ["!arm64", "!arm"] }),
};

const changedAt = (place: string, change: Entry): Lockfile["packages"] => ({ ...invented, [place]: { ...invented[place], ...change } });
const without = (place: string): Lockfile["packages"] => Object.fromEntries(Object.entries(invented).filter(([key]) => key !== place));

describe("the placements of a target", () => {
  test("follow its system, processor and libc on five invented targets", async () => {
    const root = await frozenTree(await folderWith("invented", invented));
    const extras = (platform: Platform) =>
      projected(root, platform)
        .map(({ location }) => nameOf(location))
        .filter((name) => !["app", "host", "plugin"].includes(name))
        .toSorted();
    expect({
      macArm: extras({ os: "darwin", cpu: "arm64" }),
      macIntel: extras({ os: "darwin", cpu: "x64" }),
      windows: extras({ os: "win32", cpu: "x64" }),
      glibc: extras(linux),
      muslArm: extras({ os: "linux", cpu: "arm64", libc: "musl" }),
    }).toEqual({
      macArm: ["for-mac", "not-windows"],
      macIntel: ["for-mac", "not-arm", "not-windows"],
      windows: ["for-windows", "not-arm", "windows-child"],
      glibc: ["for-glibc", "not-arm", "not-windows"],
      muslArm: ["for-musl", "not-windows"],
    });
  });

  test("hold a peer beside the package that asks for it, at each of two versions", async () => {
    const places = projected(await frozenTree(await folderWith("peers", invented)), linux).map(({ location, version }) => `${location} ${version}`);
    expect(places.filter((place) => /(?:host|plugin) /u.test(place)).toSorted()).toEqual(["node_modules/app/node_modules/host 2.0.0", "node_modules/app/node_modules/plugin 2.0.0", "node_modules/host 1.0.0", "node_modules/plugin 1.0.0"]);
  });

  const stops: readonly { readonly name: string; readonly packages: Lockfile["packages"]; readonly text: string; readonly manifest?: Entry }[] = [
    { name: "an optional package that is absent", packages: without("node_modules/for-glibc"), text: "for-glibc, a dependency of node_modules/app, is absent from the lockfile." },
    { name: "a peer that is absent", packages: without("node_modules/host"), text: "host, a dependency of node_modules/plugin, is absent from the lockfile." },
    { name: "a peer of another version", packages: without("node_modules/app/node_modules/host"), text: "host, a dependency of node_modules/app/node_modules/plugin, does not fit node_modules/host (INVALID)." },
    { name: "a required package of another system", packages: changedAt("node_modules/plugin", { os: ["win32"] }), text: "plugin, a dependency of the package.json, does not run on linux x64 glibc." },
    { name: "an alias", packages: changedAt("node_modules/not-arm", { name: "other" }), text: "node_modules/not-arm is an alias of other." },
    { name: "a bundled package", packages: changedAt("node_modules/not-arm", { inBundle: true }), text: "node_modules/not-arm is bundled with another package." },
    { name: "a package that bundles others", packages: changedAt("node_modules/app", { bundleDependencies: ["host"] }), text: "node_modules/app bundles other packages." },
    { name: "a patched package", packages: changedAt("node_modules/not-arm", { patched: { path: "a.patch", integrity: "sha512-x" } }), text: "node_modules/not-arm is transformed." },
    { name: "a link", packages: { ...changedAt("node_modules/not-arm", { link: true, resolved: "local" }), local: { name: "not-arm", version: "1.0.0" } }, text: "node_modules/not-arm is a link." },
    { name: "an override", packages: invented, manifest: { ...invented[""], overrides: { "for-mac": "1.0.0" } }, text: "The package.json has overrides." },
  ];
  stops.forEach(({ name, packages, text, manifest }, index) => {
    test(`stop at ${name}`, async () => {
      const root = await frozenTree(await folderWith(`stop-${index}`, packages, manifest));
      expect(() => projected(root, linux)).toThrow(text);
    });
  });

  test("come from a lockfile of version 3 alone", async () => {
    const folder = await folderWith("old", invented);
    await writeFile(path.join(folder, "package-lock.json"), JSON.stringify({ lockfileVersion: 2, packages: invented }));
    await expect(frozenTree(folder)).rejects.toThrow("has no package-lock.json of version 3.");
  });
});

const address = (name: string, version: string) => `${npmRegistry}/${name}/-/${name}-${version}.tgz`;
const mapping = { id: "line", version: "1.2.3", repository: "ownmcp-integrations/line", commit: "a".repeat(40), member: "mappings/line.mjs", sha256: "b".repeat(64) };

const chat = JSON.parse(await readFile(path.join(import.meta.dir, "..", "fixtures", "chat", "capabilities.json"), "utf8")) as Entry;

const bridgesWith = async (name: string, library: Entry | undefined, entry: Entry) => {
  const [capabilities, input] = [`${name}.capabilities.json`, path.join(work, `${name}.json`)];
  await writeFile(path.join(work, capabilities), JSON.stringify({ ...chat, ...(library === undefined ? {} : { library: { source: "https://registry.npmjs.org", ...library } }) }));
  await writeFile(input, JSON.stringify([{ ...mapping, capabilities, ...entry }]));
  return input;
};

describe("a written lock", () => {
  const archives = new Map([
    [address("app", "1.0.0"), packed(packageTar("app", "1.0.0", { "a.js": "x", "a.wasm": "wasm" }))],
    [address("for-glibc", "1.0.0"), packed(packageTar("for-glibc", "1.0.0"))],
  ]);
  const entry = (name: string, extra: Entry = {}) => ({ version: "1.0.0", resolved: address(name, "1.0.0"), integrity: integrityOf(archives.get(address(name, "1.0.0")) ?? new Uint8Array()), ...extra });
  const packages = {
    "": { dependencies: { app: "1.0.0" } },
    "node_modules/app": entry("app", { optionalDependencies: { "for-glibc": "1.0.0" } }),
    "node_modules/for-glibc": entry("for-glibc", { optional: true, os: ["linux"], libc: ["glibc"] }),
  };
  let bridges: string;
  let registry: Bun.Server<undefined>;
  const missing = new Set<string>();
  beforeAll(async () => {
    await folderWith("line", packages);
    bridges = await bridgesWith("line", { name: "app", version: "1.0.0" }, { packages: "line" });
    registry = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: ({ url }) => {
        const source = `${npmRegistry}${new URL(url).pathname}`;
        const bytes = archives.get(source);
        return missing.has(source) || bytes === undefined ? new Response(null, { status: 404 }) : new Response(bytes);
      },
    });
  });
  afterAll(() => registry.stop(true));

  test("names each placement with its targets, its archive, its files and its WASM members", async () => {
    const lock = Result.getOrThrow(decodeLock(await lockOf(bridges, archivesFrom(registry.url.origin))));
    expect<unknown>(lock.mappings.map(({ placements, ...pin }) => ({ pin, placements: placements.map(({ path: place, address: from, files, wasm, targets }) => ({ place, from, files, wasm: wasm.map(({ member, size }) => [member, size]), targets })) }))).toEqual([
      {
        pin: { ...mapping, library: true },
        placements: [
          { place: "node_modules/app", from: address("app", "1.0.0"), files: 3, wasm: [["a.wasm", 4]], targets: ["darwin-aarch64", "windows-x86_64", "linux-x86_64"] },
          { place: "node_modules/for-glibc", from: address("for-glibc", "1.0.0"), files: 1, wasm: [], targets: ["linux-x86_64"] },
        ],
      },
    ]);
  });

  test("is not written for a library with a place that the release refuses, unless the input names it as known", async () => {
    const text = 'Function("return this");';
    const bytes = packed(packageTar("risky", "1.0.0", { "a.js": text }));
    const fetchArchive = async () => bytes;
    await folderWith("risky", { "": { dependencies: { risky: "1.0.0" } }, "node_modules/risky": { version: "1.0.0", resolved: address("risky", "1.0.0"), integrity: integrityOf(bytes) } });
    const library = { name: "risky", version: "1.0.0" };
    const input = await bridgesWith("risky", library, { packages: "risky" });
    await expect(lockOf(input, fetchArchive)).rejects.toThrow("The library of line is refused:\nnode_modules/risky/a.js has Function, places: 1, at 1:1.");
    const known = [{ file: "node_modules/risky/a.js", sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"), kind: "Function", places: 1 }];
    await bridgesWith("risky", library, { packages: "risky", known });
    expect(Result.getOrThrow(decodeLock(await lockOf(input, fetchArchive))).mappings[0]?.placements.map(({ path: place }) => place)).toEqual(["node_modules/risky"]);
  });

  test("is not written for a refused place in a package that Linux alone gets", async () => {
    const [plain, risky] = [packed(packageTar("plain", "1.0.0")), packed(packageTar("risky", "1.0.0", { "a.js": "eval(1);" }))];
    const entryOf = (name: string, bytes: Uint8Array) => ({ version: "1.0.0", resolved: address(name, "1.0.0"), integrity: integrityOf(bytes) });
    await folderWith("linux-alone", {
      "": { dependencies: { plain: "1.0.0" }, optionalDependencies: { risky: "1.0.0" } },
      "node_modules/plain": entryOf("plain", plain),
      "node_modules/risky": { ...entryOf("risky", risky), optional: true, os: ["linux"] },
    });
    const input = await bridgesWith("linux-alone", { name: "plain", version: "1.0.0" }, { packages: "linux-alone" });
    await expect(lockOf(input, async (from) => (from === address("plain", "1.0.0") ? plain : risky))).rejects.toThrow("The library of line is refused:\nnode_modules/risky/a.js has eval, places: 1, at 1:1.");
  });

  test("has no placement for a bridge whose capabilities name no library, and asks no registry", async () => {
    const input = await bridgesWith("own", undefined, { id: "moodle" });
    const lock = await lockOf(input, () => Promise.reject(new Error("a request")));
    expect<unknown>(Result.getOrThrow(decodeLock(lock)).mappings).toEqual([{ ...mapping, id: "moodle", library: false, placements: [] }]);
  });

  test("is not written when the packages do not fit the library of the capabilities", async () => {
    const entryOf = (name: string, version: string, rest = {}) => ({ version, resolved: address(name, version), integrity: integrityOf(packed(packageTar(name, version))), ...rest });
    await folderWith("nested", {
      "": { dependencies: { app: "2.0.0", x: "1.0.0" } },
      "node_modules/app": entryOf("app", "2.0.0"),
      "node_modules/x": entryOf("x", "1.0.0", { dependencies: { app: "1.0.0" } }),
      "node_modules/x/node_modules/app": entryOf("app", "1.0.0"),
    });
    const message = async (name: string, library: Entry | undefined, entry: Entry) => lockOf(await bridgesWith(name, library, entry), archivesFrom(registry.url.origin)).then(() => "written", (error: Error) => error.message);
    expect(
      await Promise.all([
        message("unnamed", undefined, { packages: "line" }),
        message("without-packages", { name: "app", version: "1.0.0" }, {}),
        message("another-version", { name: "app", version: "1.0.1" }, { packages: "line" }),
        message("nested-alone", { name: "app", version: "1.0.0" }, { packages: "nested" }),
        message("known-alone", undefined, { known: [{ file: "a.js", sha256: "c".repeat(64), kind: "eval", places: 1 }] }),
      ]),
    ).toEqual([
      "line has packages, and its capabilities name no library.",
      "The packages of line lack the library app 1.0.0 of its capabilities.",
      "The packages of line lack the library app 1.0.1 of its capabilities.",
      "The packages of line lack the library app 1.0.0 of its capabilities.",
      "The library of line is refused:\nThe known eval of a.js does not fit the tree.",
    ]);
  });

  test("is not written while a selected optional archive is missing", async () => {
    missing.add(address("for-glibc", "1.0.0"));
    const text = await lockOf(bridges, archivesFrom(registry.url.origin)).then(
      () => "written",
      (error: Error) => error.message,
    );
    missing.clear();
    expect(text).toBe(`registry unreachable: ${registry.url.origin}/for-glibc/-/for-glibc-1.0.0.tgz (status 404)`);
  });

  test("names the address of a registry that refuses the connection", async () => {
    const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const { origin } = closed.url;
    await closed.stop(true);
    await expect(archivesFrom(origin)(address("app", "1.0.0"))).rejects.toThrow(`registry unreachable: ${origin}/app/-/app-1.0.0.tgz`);
  });

  test("follows no redirect of the registry", async () => {
    using moved = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: ({ url }) => (new URL(url).pathname === "/moved" ? new Response("archive") : Response.redirect("/moved", 302)) });
    await expect(archivesFrom(moved.url.origin)(address("app", "1.0.0"))).rejects.toThrow(`registry unreachable: ${moved.url.origin}/app/-/app-1.0.0.tgz`);
  });

  test("asks no other address than the public registry", async () => {
    const asked: string[] = [];
    const pinAt = (from: string) => ({ path: "node_modules/app", name: "app", version: "1.0.0", address: from, integrity: integrityOf(new Uint8Array()), targets: ["linux-x86_64"] }) as const;
    const others = ["http://user:synthetic@127.0.0.1:9/app-1.0.0.tgz", `${npmRegistry}.example/app/-/app-1.0.0.tgz`, address("other", "1.0.0"), ""];
    const answers = await Promise.all(
      others.map((from) =>
        measured(pinAt(from), async (source) => {
          asked.push(source);
          return new Uint8Array();
        }).then(
          () => "measured",
          (error: Error) => error.message,
        ),
      ),
    );
    expect({ asked, answers }).toEqual({ asked: [], answers: others.map(() => `node_modules/app: the lockfile names no archive of app in ${npmRegistry}.`) });
  });

  test("is not written for a changed archive", async () => {
    await expect(lockOf(bridges, async (from) => new Uint8Array([...(archives.get(from) ?? []), 0]))).rejects.toThrow(`node_modules/app: the archive of ${address("app", "1.0.0")} is refused (digest).`);
  });

  test("differs from a tree with the same counts and another archive", async () => {
    const [first, second] = [packed(packageTar("app", "1.0.0", { "a.js": "x" })), packed(packageTar("app", "1.0.0", { "a.js": "y" }))];
    const pinOf = (bytes: Uint8Array) => measured({ path: "node_modules/app", name: "app", version: "1.0.0", address: address("app", "1.0.0"), integrity: integrityOf(bytes), targets: ["linux-x86_64"] }, async () => bytes);
    const [before, after] = await Promise.all([pinOf(first), pinOf(second)]);
    const locked = [lockedFingerprint(before)];
    expect(changedPaths(locked, [Result.getOrThrow(fingerprintOf(before, first))])).toEqual([]);
    expect(changedPaths(locked, [Result.getOrThrow(fingerprintOf(after, second))])).toEqual(["node_modules/app"]);
  });
});
