import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Manifest } from "../manifest.ts";
import { buildMarker, type Target } from "../targets.ts";

type Writable<T> = { -readonly [K in keyof T]: Writable<T[K]> };
export type Draft = Writable<Manifest>;
export type FeedDraft = { version: string; pub_date: string; platforms: Record<string, { signature: string; url: string }> };
export type Staging = { readonly files: Map<string, Uint8Array>; readonly manifest: Draft; readonly feed: FeedDraft | undefined };
export type Member = { readonly bytes: Uint8Array; readonly mode: 0o644 | 0o755 };
export type Tree = Map<string, Member>;

const text = (value: string) => new Uint8Array(Buffer.from(value, "utf8"));
const join = (...parts: readonly Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const pad = (bytes: Uint8Array, size: number) => (bytes.length % size === 0 ? bytes : join(bytes, new Uint8Array(size - (bytes.length % size))));
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

const block = (value: string, size: number) => {
  const bytes = text(value);
  if (bytes.length > size) throw new Error(`${JSON.stringify(value)} exceeds ${size} bytes.`);
  return join(bytes, new Uint8Array(size - bytes.length).fill(0x20));
};

type TarEntry = { readonly name: string; readonly bytes: Uint8Array; readonly mode: number; readonly type: "0" | "2" | "5" };

export const tar = (entries: readonly TarEntry[]) =>
  join(
    ...entries.flatMap(({ name, bytes, mode, type }) => {
      const header = new Uint8Array(512);
      const put = (offset: number, value: string) => header.set(text(value), offset);
      put(0, name);
      put(100, `${mode.toString(8).padStart(7, "0")}\0`);
      put(108, "0000000\0");
      put(116, "0000000\0");
      put(124, `${bytes.length.toString(8).padStart(11, "0")}\0`);
      put(136, "00000000000\0");
      put(148, "        ");
      put(156, type);
      put(257, "ustar\u000000");
      put(148, `${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `);
      return [header, pad(bytes, 512)];
    }),
    new Uint8Array(1024),
  );

const treeTar = (tree: Tree, root: string) => {
  const directories = new Set<string>();
  for (const name of tree.keys()) {
    const segments = `${root}${name}`.split("/");
    for (let end = 1; end < segments.length; end++) directories.add(`${segments.slice(0, end).join("/")}/`);
  }
  return tar([
    ...[...directories].filter((name) => name !== "./").sort().map((name) => ({ name, bytes: new Uint8Array(), mode: 0o755, type: "5" as const })),
    ...[...tree].map(([name, member]) => ({ name: `${root}${name}`, bytes: member.bytes, mode: member.mode, type: "0" as const })),
  ]);
};

export const ar = (members: ReadonlyArray<readonly [string, Uint8Array]>) =>
  join(
    text("!<arch>\n"),
    ...members.flatMap(([name, data]) => [
      text(`${name.padEnd(16)}${"0".padEnd(12)}${"0".padEnd(6)}${"0".padEnd(6)}${"100644".padEnd(8)}${String(data.length).padEnd(10)}\`\n`),
      data.length % 2 === 0 ? data : join(data, text("\n")),
    ]),
  );

export const elfMachine = { x86_64: 62, arm64: 183 } as const;
export const machoCpu = { arm64: 0x0100000c, x86_64: 0x01000007 } as const;
export const peMachine = { x86: 0x14c, x86_64: 0x8664 } as const;

const elf = (machine: number, contents: string) => {
  const header = new Uint8Array(64);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  new DataView(header.buffer).setUint16(16, 2, true);
  new DataView(header.buffer).setUint16(18, machine, true);
  return join(header, block(contents, 192));
};

const pe = (machine: number, contents: string) => {
  const header = new Uint8Array(0x80);
  header.set(text("MZ"));
  new DataView(header.buffer).setUint32(0x3c, 0x40, true);
  header.set(text("PE\0\0"), 0x40);
  new DataView(header.buffer).setUint16(0x44, machine, true);
  return join(header, block(contents, 192));
};

export type Signing = { readonly developer: boolean; readonly team: string };

const macho = (cpu: number, contents: string, signing: Signing, commandsSize = 16) => {
  const team = text(`${signing.team}\0`);
  const directory = new Uint8Array(88 + team.length);
  const cd = new DataView(directory.buffer);
  cd.setUint32(0, 0xfade0c02);
  cd.setUint32(4, directory.length);
  cd.setUint32(8, 0x20400);
  cd.setUint32(12, signing.developer ? 0 : 0x20002);
  cd.setUint32(48, signing.developer ? 88 : 0);
  directory.set(team, 88);
  const cms = new Uint8Array(40);
  new DataView(cms.buffer).setUint32(0, 0xfade0b01);
  new DataView(cms.buffer).setUint32(4, signing.developer ? 40 : 8);
  const superblob = new Uint8Array(28);
  const blob = new DataView(superblob.buffer);
  blob.setUint32(0, 0xfade0cc0);
  blob.setUint32(4, 28 + directory.length + cms.length);
  blob.setUint32(8, 2);
  blob.setUint32(16, 28);
  blob.setUint32(20, 0x10000);
  blob.setUint32(24, 28 + directory.length);
  const body = block(contents, 192);
  const header = new Uint8Array(48);
  const head = new DataView(header.buffer);
  head.setUint32(0, 0xfeedfacf, true);
  head.setUint32(4, cpu, true);
  head.setUint32(12, 2, true);
  head.setUint32(16, 1, true);
  head.setUint32(20, commandsSize, true);
  head.setUint32(32, 0x1d, true);
  head.setUint32(36, 16, true);
  head.setUint32(40, 48 + body.length, true);
  head.setUint32(44, superblob.length + directory.length + cms.length, true);
  return join(header, body, superblob, directory, cms);
};

const fixtures = import.meta.dir;
const read = (name: string) => new Uint8Array(readFileSync(path.join(fixtures, name)));
export const lockFixture = read("mapping/bridge.lock.json");
export const mappingFixture = read("mapping/whatsapp.mjs");
export const mappingCommit = "0123456789abcdef0123456789abcdef01234567";
export const teamId = "ABCDE12345";
export const commit = "55df3ef3961bd40e1a473969edfecc89264cfb75";
export const buildIds: Readonly<Record<Target, string>> = { "darwin-aarch64": "darwin-aarch64.1001", "windows-x86_64": "windows-x86_64.1001", "linux-x86_64": "linux-x86_64.1001" };

const engine = (marker: string) => `engine "${marker}"`;
const synthetic = (name: string) => block(`synthetic ${name}`, 64);

export type Payloads = {
  readonly version?: string;
  readonly plistVersion?: string | null;
  readonly executable?: string;
  readonly appCpu?: number;
  readonly machoCommandsSize?: number;
  readonly signing?: Signing;
  readonly markers?: Partial<Record<Target, string>>;
  readonly buildIds?: Partial<Record<Target, string>>;
  readonly lock?: Uint8Array;
  readonly debEngineMachine?: number;
  readonly nsisEngineMachine?: number;
};

const markerOf = (options: Payloads, target: Target) => options.markers?.[target] ?? buildMarker(target, options.buildIds?.[target] ?? buildIds[target]);

export const darwinTree = (options: Payloads = {}): Tree => {
  const version = options.plistVersion === undefined ? (options.version ?? "0.1.0") : options.plistVersion;
  const signing = options.signing ?? { developer: true, team: teamId };
  const cpu = options.appCpu ?? machoCpu.arm64;
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>${options.executable ?? "ownmcp"}</string>
  <key>CFBundleIdentifier</key>
  <string>dev.ownmcp.desktop</string>
  <key>${version === null ? "CFBundleShortVersionStrinX" : "CFBundleShortVersionString"}</key>
  <string>${version ?? "0.1.0"}</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
</dict>
</plist>
`;
  return new Map<string, Member>([
    ["Contents/Info.plist", { bytes: text(plist), mode: 0o644 }],
    ["Contents/MacOS/ownmcp", { bytes: macho(cpu, "shell", signing), mode: 0o755 }],
    ["Contents/MacOS/ownmcp-engine", { bytes: macho(cpu, engine(markerOf(options, "darwin-aarch64")), signing, options.machoCommandsSize), mode: 0o755 }],
    ["Contents/Frameworks/ownmcp-sqlcipher.node", { bytes: synthetic("darwin sqlcipher addon"), mode: 0o644 }],
    ["Contents/Frameworks/libownmcp-icu.dylib", { bytes: synthetic("darwin icu library"), mode: 0o644 }],
    ["Contents/Resources/icudt79l.dat", { bytes: synthetic("darwin icu data"), mode: 0o644 }],
    ["Contents/Resources/repair.txt", { bytes: synthetic("darwin repair text"), mode: 0o644 }],
    ["Contents/Resources/bridge.lock.json", { bytes: options.lock ?? lockFixture, mode: 0o644 }],
    ["Contents/Resources/mappings/whatsapp.mjs", { bytes: mappingFixture, mode: 0o644 }],
  ]);
};

export const windowsTree = (options: Payloads = {}): Tree =>
  new Map<string, Member>([
    ["ownmcp.exe", { bytes: pe(peMachine.x86_64, "shell"), mode: 0o644 }],
    ["ownmcp-engine.exe", { bytes: pe(options.nsisEngineMachine ?? peMachine.x86_64, engine(markerOf(options, "windows-x86_64"))), mode: 0o644 }],
    ["ownmcp-sqlcipher.node", { bytes: synthetic("windows sqlcipher addon"), mode: 0o644 }],
    ["ownmcp-icu.dll", { bytes: synthetic("windows icu library"), mode: 0o644 }],
    ["icudt79l.dat", { bytes: synthetic("windows icu data"), mode: 0o644 }],
    ["repair.txt", { bytes: synthetic("windows repair text"), mode: 0o644 }],
    ["bridge.lock.json", { bytes: options.lock ?? lockFixture, mode: 0o644 }],
    ["mappings/whatsapp.mjs", { bytes: mappingFixture, mode: 0o644 }],
  ]);

export const linuxTree = (options: Payloads = {}): Tree =>
  new Map<string, Member>([
    ["usr/bin/ownmcp", { bytes: elf(elfMachine.x86_64, "shell"), mode: 0o755 }],
    ["usr/bin/ownmcp-engine", { bytes: elf(options.debEngineMachine ?? elfMachine.x86_64, engine(markerOf(options, "linux-x86_64"))), mode: 0o755 }],
    ["usr/lib/ownmcp/ownmcp-sqlcipher.node", { bytes: synthetic("linux sqlcipher addon"), mode: 0o755 }],
    ["usr/lib/ownmcp/libownmcp-icu.so", { bytes: synthetic("linux icu library"), mode: 0o755 }],
    ["usr/lib/ownmcp/icudt79l.dat", { bytes: synthetic("linux icu data"), mode: 0o644 }],
    ["usr/lib/OwnMCP/gstreamer-1.0/libgsttauriasset.so", { bytes: synthetic("linux gstreamer plugin"), mode: 0o644 }],
    ["usr/lib/OwnMCP/repair.txt", { bytes: synthetic("linux repair text"), mode: 0o644 }],
    ["usr/share/applications/OwnMCP.desktop", { bytes: synthetic("linux desktop entry"), mode: 0o644 }],
    ["usr/lib/OwnMCP/bridge.lock.json", { bytes: options.lock ?? lockFixture, mode: 0o644 }],
    ["usr/lib/OwnMCP/mappings/whatsapp.mjs", { bytes: mappingFixture, mode: 0o644 }],
  ]);

const patch = (container: Uint8Array, from: Uint8Array, to: Uint8Array, what: string) => {
  if (from.length !== to.length) throw new Error(`${what} changes its length, and the container fixture takes only same-length variants.`);
  const buffer = Buffer.from(container);
  const at = buffer.indexOf(Buffer.from(from));
  if (at < 0 || buffer.indexOf(Buffer.from(from), at + 1) >= 0) throw new Error(`${what} appears ${at < 0 ? "nowhere" : "more than once"} in the container fixture.`);
  buffer.set(to, at);
  return new Uint8Array(buffer);
};

const patchTree = (container: Uint8Array, base: Tree, variant: Tree) =>
  [...base].reduce((bytes, [name, member]) => {
    const changed = variant.get(name);
    if (changed === undefined || changed.mode !== member.mode) throw new Error(`The variant drops ${name} or changes its mode.`);
    return Buffer.compare(Buffer.from(changed.bytes), Buffer.from(member.bytes)) === 0 ? bytes : patch(bytes, member.bytes, changed.bytes, name);
  }, container);

const utf16 = (value: string) => new Uint8Array(Buffer.from(value, "utf16le"));

const patchVersionString = (setup: Uint8Array, key: string, from: string, to: string | null) => {
  const buffer = Buffer.from(setup);
  const at = buffer.indexOf(Buffer.from(utf16(`${key}\0`)));
  const value = buffer.indexOf(Buffer.from(utf16(from)), at);
  if (at < 0 || value < 0 || value - at > 2 * key.length + 4) throw new Error(`The setup fixture holds no ${key} ${from}.`);
  if (to === null) buffer.set(utf16(`${key.slice(0, -1)}X`), at);
  else buffer.set(utf16(to), value);
  return new Uint8Array(buffer);
};

export const containers = { dmg: "containers/OwnMCP.dmg", nsis: "containers/OwnMCP-setup.exe" } as const;

export type Signer = { readonly keyId: string; readonly publicKey: string; readonly sign: (data: Uint8Array, file: string, trusted?: string) => string };

export const minisignKey = (keyNumber: Uint8Array = randomBytes(8)): Signer => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  return {
    keyId: Buffer.from(keyNumber).reverse().toString("hex").toUpperCase(),
    publicKey: Buffer.concat([text("Ed"), keyNumber, raw]).toString("base64"),
    sign: (data, file, trusted = `timestamp:1765238400\tfile:${file}`) => {
      const signature = sign(null, new Bun.CryptoHasher("blake2b512").update(data).digest(), privateKey);
      const global = sign(null, Buffer.concat([signature, text(trusted)]), privateKey);
      const box = `untrusted comment: signature from tauri secret key\n${Buffer.concat([text("ED"), keyNumber, signature]).toString("base64")}\ntrusted comment: ${trusted}\n${global.toString("base64")}\n`;
      return Buffer.from(box).toString("base64");
    },
  };
};

export const authorized = minisignKey();

export type Options = Payloads & {
  readonly signed?: boolean;
  readonly setupVersion?: string | null;
  readonly debVersion?: string | null;
  readonly debArchitecture?: string;
  readonly debControl?: string;
  readonly setupMachine?: number;
  readonly signer?: Signer;
  readonly debGzipLevel?: 1 | 9;
  readonly debLink?: string;
  readonly debExtraMember?: boolean;
  readonly linux?: (tree: Tree) => void;
  readonly archive?: (tree: Tree) => void;
};

export const stage = (options: Options = {}): Staging => {
  const version = options.version ?? "0.1.0";
  const signed = options.signed ?? true;
  const signer = options.signer ?? authorized;
  const payloads: Payloads = { ...options, signing: options.signing ?? { developer: signed, team: teamId } };

  const darwin = darwinTree(payloads);
  const dmg = patchTree(read(containers.dmg), darwinTree(), darwin);
  const archiveTree = new Map(darwin);
  options.archive?.(archiveTree);
  const app = Bun.gzipSync(treeTar(archiveTree, "OwnMCP.app/"));

  const setupVersion = options.setupVersion === undefined ? version : options.setupVersion;
  let setup = patchTree(read(containers.nsis), windowsTree(), windowsTree(payloads));
  setup = patchVersionString(setup, "FileVersion", "0.1.0", version);
  setup = patchVersionString(setup, "ProductVersion", "0.1.0", setupVersion);
  if (options.setupMachine !== undefined) {
    const pe = new DataView(setup.buffer, setup.byteOffset).getUint32(0x3c, true);
    new DataView(setup.buffer, setup.byteOffset).setUint16(pe + 4, options.setupMachine, true);
  }

  const debVersion = options.debVersion === undefined ? version : options.debVersion;
  const control =
    options.debControl ??
    ["Package: own-mcp", ...(debVersion === null ? [] : [`Version: ${debVersion}`]), `Architecture: ${options.debArchitecture ?? "amd64"}`, "Maintainer: ownmcp", "Description: (none)", " (none)", ""].join("\n");
  const linux = linuxTree(payloads);
  options.linux?.(linux);
  const data = join(
    treeTar(linux, "./").subarray(0, -1024),
    ...(options.debLink === undefined ? [] : [tar([{ name: options.debLink, bytes: new Uint8Array(), mode: 0o777, type: "2" }]).subarray(0, -1024)]),
    new Uint8Array(1024),
  );
  const deb = ar([
    ["debian-binary", text("2.0\n")],
    ["control.tar.gz", Bun.gzipSync(tar([{ name: "./control", bytes: text(control), mode: 0o644, type: "0" }]))],
    ["data.tar.gz", Bun.gzipSync(data, { level: options.debGzipLevel ?? 6 })],
    ...(options.debExtraMember ? [["_gpgbuilder", text("unexpected")] as const] : []),
  ]);

  const files = new Map<string, Uint8Array>();
  const url = (file: string) => `https://ownmcp.dev/releases/${version}/${file}`;
  const absent = (reason: string) => ({ _tag: "Absent" as const, reason: signed ? reason : "The candidate is unsigned." });
  const artifact = (kind: "dmg" | "app" | "nsis" | "deb", file: string, bytes: Uint8Array): Draft["builds"][number]["artifacts"][number] => {
    files.set(file, bytes);
    const darwinKind = kind === "dmg" || kind === "app";
    const detached = signed && kind !== "dmg";
    if (detached) files.set(`${file}.sig`, text(signer.sign(bytes, file)));
    return {
      kind,
      file,
      url: url(file),
      length: bytes.length,
      sha256: sha256(bytes),
      signatures: {
        native: signed && darwinKind ? { _tag: "DeveloperIdRecord", teamId } : absent(`A ${kind} ships without a native signature in 0.1.`),
        notary: signed && darwinKind ? { _tag: "AcceptedRecord", submissionId: "2f1c6a8e-4b7d-4c1e-9a3f-5d6e7f809a1b" } : absent("Apple notarizes macOS files only."),
        detached: detached ? { _tag: "Minisign", keyId: authorized.keyId, file: `${file}.sig` } : absent("The updater delivers the app archive."),
      },
    };
  };
  const inventory = (tree: Tree, modes: boolean, pinned: ReadonlySet<string> = new Set()) =>
    [...tree].map(([member, entry]) => ({
      member,
      ...(modes ? { mode: entry.mode === 0o755 ? ("0755" as const) : ("0644" as const) } : {}),
      ...(pinned.has(member) ? { sha256: sha256(entry.bytes) } : {}),
    })) as Draft["builds"][number]["inventory"];
  const bound = (root: string): Draft["builds"][number]["binding"] => ({
    _tag: "Bound",
    lock: { member: `${root}bridge.lock.json`, sha256: sha256(lockFixture) },
    mappings: [{ repository: "ownmcp-integrations/whatsapp", commit: mappingCommit, member: `${root}mappings/whatsapp.mjs`, sha256: sha256(mappingFixture) }],
  });
  const ids = { ...buildIds, ...options.buildIds };

  const manifest: Draft = {
    format: "ownmcp-release-manifest@1",
    product: "ownmcp/ownmcp",
    component: "desktop",
    version,
    tag: `v${version}`,
    commit,
    updaterKey: signed ? { _tag: "Minisign", keyId: authorized.keyId, publicKey: authorized.publicKey } : { _tag: "Absent", reason: "The candidate is unsigned." },
    feed: signed ? { _tag: "Static", channel: "stable" } : { _tag: "Absent", reason: "The candidate is unsigned." },
    builds: [
      {
        target: "darwin-aarch64",
        buildId: ids["darwin-aarch64"],
        identity: "dev.ownmcp.desktop",
        inventory: inventory(darwinTree(), true),
        binding: bound("Contents/Resources/"),
        artifacts: [artifact("dmg", `OwnMCP_${version}_aarch64.dmg`, dmg), artifact("app", "OwnMCP.app.tar.gz", app)],
      },
      {
        target: "windows-x86_64",
        buildId: ids["windows-x86_64"],
        identity: "OwnMCP",
        inventory: inventory(windowsTree(), false),
        binding: bound(""),
        artifacts: [artifact("nsis", `OwnMCP_${version}_x64-setup.exe`, setup)],
      },
      {
        target: "linux-x86_64",
        buildId: ids["linux-x86_64"],
        identity: "own-mcp",
        inventory: inventory(linuxTree(), true, new Set(["usr/lib/OwnMCP/gstreamer-1.0/libgsttauriasset.so"])),
        binding: bound("usr/lib/OwnMCP/"),
        artifacts: [artifact("deb", `OwnMCP_${version}_amd64.deb`, deb)],
      },
    ],
  };

  const signature = (file: string) => Buffer.from(files.get(`${file}.sig`) ?? new Uint8Array()).toString("utf8");
  const feed: FeedDraft | undefined = signed
    ? {
        version,
        pub_date: "2026-12-09T00:00:00Z",
        platforms: Object.fromEntries(
          manifest.builds.flatMap((build) =>
            build.artifacts.flatMap((entry) => (entry.kind === "dmg" ? [] : [[`${build.target}-${entry.kind}`, { signature: signature(entry.file), url: entry.url }]])),
          ),
        ),
      }
    : undefined;
  return { files, manifest, feed };
};
