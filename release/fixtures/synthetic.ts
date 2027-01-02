import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { RecipeVersion } from "../../packages/format/registry.ts";
import { type Entry, type Extractor, untar } from "../formats.ts";
import type { Manifest } from "../manifest.ts";
import { buildMarker, gstPlugin, type Required, required, type Target } from "../targets.ts";

type Writable<T> = { -readonly [K in keyof T]: Writable<T[K]> };
export type Draft = Writable<Manifest>;
export type FeedDraft = { version: string; pub_date: string; platforms: Record<string, { signature: string; url: string }> };
export type Staging = { readonly files: Map<string, Uint8Array>; readonly manifest: Draft; readonly feed: FeedDraft | undefined };
export type Tree = Map<string, Entry>;

const text = (value: string) => new Uint8Array(Buffer.from(value, "utf8"));
const utf16 = (value: string) => new Uint8Array(Buffer.from(value, "utf16le"));
const join = (...parts: readonly Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const pad = (bytes: Uint8Array, size: number) => (bytes.length % size === 0 ? bytes : join(bytes, new Uint8Array(size - (bytes.length % size))));
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const little = (size: 2 | 4, value: number) => {
  const bytes = new Uint8Array(size);
  if (size === 2) new DataView(bytes.buffer).setUint16(0, value, true);
  else new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
};

export const file = (bytes: Uint8Array, mode = 0o644): Entry => ({ type: "file", bytes, mode });
export const link = (target: string): Entry => ({ type: "link", target });
export const directory = (mode = 0o755): Entry => ({ type: "directory", mode });

const block = (value: string, size: number) => {
  const bytes = text(value);
  if (bytes.length > size) throw new Error(`${JSON.stringify(value)} exceeds ${size} bytes.`);
  return join(bytes, new Uint8Array(size - bytes.length).fill(0x20));
};

type TarEntry = { readonly name: string; readonly bytes: Uint8Array; readonly mode: number; readonly type: "0" | "2" | "5"; readonly target?: string };

export const tar = (entries: readonly TarEntry[]) =>
  join(
    ...entries.flatMap(({ name, bytes, mode, type, target }) => {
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
      put(157, target ?? "");
      put(257, "ustar\u000000");
      put(148, `${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `);
      return [header, pad(bytes, 512)];
    }),
    new Uint8Array(1024),
  );

const expand = (tree: Tree): [string, Entry][] => {
  const all = new Map<string, Entry>();
  for (const name of tree.keys()) {
    const segments = name.split("/");
    for (let end = 1; end < segments.length; end++) {
      const parent = segments.slice(0, end).join("/");
      if (!tree.has(parent)) all.set(parent, directory());
    }
  }
  for (const [name, entry] of tree) all.set(name, entry);
  return [...all].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
};

const nest = (tree: Tree, root: string): Tree => new Map([...tree].map(([name, entry]) => [`${root}/${name}`, entry]));

const tarOf = (tree: Tree, prefix = "") =>
  tar(
    expand(tree).map(([name, entry]) =>
      entry.type === "file"
        ? { name: `${prefix}${name}`, bytes: entry.bytes, mode: entry.mode ?? 0o644, type: "0" as const }
        : entry.type === "directory"
          ? { name: `${prefix}${name}/`, bytes: new Uint8Array(), mode: entry.mode ?? 0o755, type: "5" as const }
          : { name: `${prefix}${name}`, bytes: new Uint8Array(), mode: 0o777, type: "2" as const, target: entry.target },
    ),
  );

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

const versionBlock = (key: string, value: Uint8Array, valueLength: number, type: 0 | 1, children: readonly Uint8Array[]) => {
  const bytes = pad(join(pad(join(little(2, 0), little(2, valueLength), little(2, type), utf16(`${key}\0`)), 4), pad(value, 4), ...children), 4);
  new DataView(bytes.buffer, bytes.byteOffset).setUint16(0, bytes.length, true);
  return bytes;
};

const versionResource = (strings: Readonly<Record<string, string>>) => {
  const fixed = new Uint8Array(52);
  new DataView(fixed.buffer).setUint32(0, 0xfeef04bd, true);
  const entries = Object.entries(strings).map(([key, value]) => versionBlock(key, utf16(`${value}\0`), value.length + 1, 1, []));
  return versionBlock("VS_VERSION_INFO", fixed, fixed.length, 0, [versionBlock("StringFileInfo", new Uint8Array(), 0, 1, [versionBlock("040904b0", new Uint8Array(), 0, 1, entries)])]);
};

const setupImage = (machine: number, strings: Readonly<Record<string, string>>) => {
  const address = 0x1000;
  const resource = versionResource(strings);
  const tree = new Uint8Array(0x58);
  const directories = new DataView(tree.buffer);
  for (const [at, id, target] of [
    [0x00, 16, 0x80000018],
    [0x18, 1, 0x80000030],
    [0x30, 1033, 0x48],
  ] as const) {
    directories.setUint16(at + 14, 1, true);
    directories.setUint32(at + 16, id, true);
    directories.setUint32(at + 20, target, true);
  }
  directories.setUint32(0x48, address + tree.length, true);
  directories.setUint32(0x4c, resource.length, true);
  const section = join(tree, resource);
  const raw = pad(section, 0x200);
  const header = new Uint8Array(0x200);
  const fields = new DataView(header.buffer);
  header.set(text("MZ"));
  fields.setUint32(0x3c, 0x40, true);
  header.set(text("PE\0\0"), 0x40);
  fields.setUint16(0x44, machine, true);
  fields.setUint16(0x46, 1, true);
  fields.setUint16(0x54, 224, true);
  fields.setUint16(0x58, 0x10b, true);
  fields.setUint32(0x58 + 96 + 16, address, true);
  fields.setUint32(0x58 + 96 + 20, section.length, true);
  const sectionHeader = 0x58 + 224;
  header.set(text(".rsrc"), sectionHeader);
  fields.setUint32(sectionHeader + 8, section.length, true);
  fields.setUint32(sectionHeader + 12, address, true);
  fields.setUint32(sectionHeader + 16, raw.length, true);
  fields.setUint32(sectionHeader + 20, header.length, true);
  return join(header, raw);
};

export type Signing = { readonly developer: boolean; readonly team: string; readonly withTeam?: boolean } | "unsigned";

const unsignedMacho = (cpu: number, contents: string) => {
  const header = new Uint8Array(32);
  const head = new DataView(header.buffer);
  head.setUint32(0, 0xfeedfacf, true);
  head.setUint32(4, cpu, true);
  head.setUint32(12, 2, true);
  return join(header, block(contents, 192));
};

const macho = (cpu: number, contents: string, signing: Signing, commandsSize = 16) => {
  if (signing === "unsigned") return unsignedMacho(cpu, contents);
  const team = text(`${signing.team}\0`);
  const codeDirectory = new Uint8Array(88 + team.length);
  const cd = new DataView(codeDirectory.buffer);
  cd.setUint32(0, 0xfade0c02);
  cd.setUint32(4, codeDirectory.length);
  cd.setUint32(8, 0x20400);
  cd.setUint32(12, signing.developer ? 0 : 0x20002);
  cd.setUint32(48, signing.developer || signing.withTeam === true ? 88 : 0);
  codeDirectory.set(team, 88);
  const cms = new Uint8Array(40);
  new DataView(cms.buffer).setUint32(0, 0xfade0b01);
  new DataView(cms.buffer).setUint32(4, signing.developer ? 40 : 8);
  const superblob = new Uint8Array(28);
  const blob = new DataView(superblob.buffer);
  blob.setUint32(0, 0xfade0cc0);
  blob.setUint32(4, 28 + codeDirectory.length + cms.length);
  blob.setUint32(8, 2);
  blob.setUint32(16, 28);
  blob.setUint32(20, 0x10000);
  blob.setUint32(24, 28 + codeDirectory.length);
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
  head.setUint32(44, superblob.length + codeDirectory.length + cms.length, true);
  return join(header, body, superblob, codeDirectory, cms);
};

const fixtures = import.meta.dir;
const read = (name: string) => new Uint8Array(readFileSync(path.join(fixtures, name)));
export const lockFixture = read("mapping/bridge.lock.json");
export const mappingFixture = read("mapping/whatsapp.mjs");
export const mappingCommit = "0123456789abcdef0123456789abcdef01234567";
export const teamId = "ABCDE12345";
export const commit = "55df3ef3961bd40e1a473969edfecc89264cfb75";
export const buildIds: Readonly<Record<Target, string>> = { "darwin-aarch64": "darwin-aarch64.1001", "windows-x86_64": "windows-x86_64.1001", "linux-x86_64": "linux-x86_64.1001" };

export const releasedAt = Date.parse("2026-12-31T08:00:00Z");

export const listOf = (day: string) => `// VERSION: ${day}_08-00-00_UTC`;

const engine = (marker: string, list = listOf("2026-12-23")) => `engine "${marker}" ${list}\n`;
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
  readonly lists?: Partial<Record<Target, string>>;
  readonly lock?: Uint8Array;
  readonly debEngineMachine?: number;
  readonly debShellMachine?: number;
  readonly debLauncherMachine?: number;
  readonly launcherCpu?: number;
  readonly launcherSigning?: Signing;
  readonly frameworkSigning?: Signing;
  readonly nsisLauncherMachine?: number;
  readonly nsisEngineMachine?: number;
  readonly nsisShellMachine?: number;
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
  <string>${options.executable ?? "ownmcp-desktop"}</string>
  <key>CFBundleIdentifier</key>
  <string>dev.ownmcp.desktop</string>
  <key>${version === null ? "CFBundleShortVersionStrinX" : "CFBundleShortVersionString"}</key>
  <string>${version ?? "0.1.0"}</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
</dict>
</plist>
`;
  return new Map([
    ["Contents/Info.plist", file(text(plist))],
    ["Contents/MacOS/ownmcp-desktop", file(macho(cpu, "shell", signing), 0o755)],
    ["Contents/MacOS/ownmcp", file(macho(options.launcherCpu ?? cpu, "command", options.launcherSigning ?? signing), 0o755)],
    ["Contents/MacOS/ownmcp-stdio", file(macho(cpu, "stdio", signing), 0o755)],
    ["Contents/MacOS/ownmcp-native-host", file(macho(cpu, "native host", signing), 0o755)],
    ["Contents/MacOS/ownmcp-engine", file(macho(cpu, engine(markerOf(options, "darwin-aarch64"), options.lists?.["darwin-aarch64"]), signing, options.machoCommandsSize), 0o755)],
    ["Contents/Frameworks/ownmcp-sqlcipher.node", file(macho(cpu, "darwin sqlcipher addon", signing))],
    ["Contents/Frameworks/libownmcp-icu.dylib", file(macho(cpu, "darwin icu library", options.frameworkSigning ?? signing))],
    ["Contents/Resources/icudt79l.dat", file(synthetic("darwin icu data"))],
    ["Contents/Resources/repair.txt", file(synthetic("darwin repair text"))],
    ["Contents/Resources/guides/local.txt", file(synthetic("darwin setup guide"))],
    ["Contents/Resources/guides/leave-client.txt", file(synthetic("darwin leave guide"))],
    ["Contents/Resources/guides/start-fresh.txt", file(synthetic("darwin fresh start guide"))],
    ["Contents/Resources/guides/signed-out.txt", file(synthetic("darwin signed-out guide"))],
    ["Contents/Resources/guides/events.txt", file(synthetic("darwin events guide"))],
    ["Contents/Resources/bridge.lock.json", file(options.lock ?? lockFixture)],
    ["Contents/Resources/mappings/whatsapp.mjs", file(mappingFixture)],
  ]);
};

export const windowsTree = (options: Payloads = {}): Tree =>
  new Map([
    ["ownmcp-new/ownmcp-desktop.exe", file(pe(options.nsisShellMachine ?? peMachine.x86_64, "shell"))],
    ["ownmcp-new/ownmcp.exe", file(pe(options.nsisLauncherMachine ?? peMachine.x86_64, "command"))],
    ["ownmcp-new/ownmcp-stdio.exe", file(pe(peMachine.x86_64, "stdio"))],
    ["ownmcp-new/ownmcp-native-host.exe", file(pe(peMachine.x86_64, "native host"))],
    ["ownmcp-new/ownmcp-engine.exe", file(pe(options.nsisEngineMachine ?? peMachine.x86_64, engine(markerOf(options, "windows-x86_64"), options.lists?.["windows-x86_64"])))],
    ["ownmcp-new/ownmcp-sqlcipher.node", file(synthetic("windows sqlcipher addon"))],
    ["ownmcp-new/ownmcp-icu.dll", file(synthetic("windows icu library"))],
    ["ownmcp-new/icudt79l.dat", file(synthetic("windows icu data"))],
    ["ownmcp-new/repair.txt", file(synthetic("windows repair text"))],
    ["ownmcp-new/guides/local.txt", file(synthetic("windows setup guide"))],
    ["ownmcp-new/guides/leave-client.txt", file(synthetic("windows leave guide"))],
    ["ownmcp-new/guides/start-fresh.txt", file(synthetic("windows fresh start guide"))],
    ["ownmcp-new/guides/signed-out.txt", file(synthetic("windows signed-out guide"))],
    ["ownmcp-new/guides/events.txt", file(synthetic("windows events guide"))],
    ["ownmcp-new/bridge.lock.json", file(options.lock ?? lockFixture)],
    ["ownmcp-new/mappings/whatsapp.mjs", file(mappingFixture)],
  ]);

export const linuxTree = (options: Payloads = {}): Tree =>
  new Map([
    ["usr/bin/ownmcp-desktop", file(elf(options.debShellMachine ?? elfMachine.x86_64, "shell"), 0o755)],
    ["usr/bin/ownmcp", file(elf(options.debLauncherMachine ?? elfMachine.x86_64, "command"), 0o755)],
    ["usr/bin/ownmcp-stdio", file(elf(elfMachine.x86_64, "stdio"), 0o755)],
    ["usr/bin/ownmcp-native-host", file(elf(elfMachine.x86_64, "native host"), 0o755)],
    ["usr/bin/ownmcp-engine", file(elf(options.debEngineMachine ?? elfMachine.x86_64, engine(markerOf(options, "linux-x86_64"), options.lists?.["linux-x86_64"])), 0o755)],
    ["usr/lib/ownmcp/ownmcp-sqlcipher.node", file(synthetic("linux sqlcipher addon"), 0o755)],
    ["usr/lib/ownmcp/libownmcp-icu.so", file(synthetic("linux icu library"), 0o755)],
    ["usr/lib/ownmcp/icudt79l.dat", file(synthetic("linux icu data"))],
    [gstPlugin.member, file(synthetic("linux gstreamer plugin"))],
    ["usr/lib/ownmcp/repair.txt", file(synthetic("linux repair text"))],
    ["usr/lib/ownmcp/guides/local.txt", file(synthetic("linux setup guide"))],
    ["usr/lib/ownmcp/guides/leave-client.txt", file(synthetic("linux leave guide"))],
    ["usr/lib/ownmcp/guides/start-fresh.txt", file(synthetic("linux fresh start guide"))],
    ["usr/lib/ownmcp/guides/signed-out.txt", file(synthetic("linux signed-out guide"))],
    ["usr/lib/ownmcp/guides/events.txt", file(synthetic("linux events guide"))],
    ["usr/share/applications/ownmcp.desktop", file(synthetic("linux desktop entry"))],
    ["usr/share/icons/hicolor/32x32/apps/ownmcp-desktop.png", file(synthetic("linux icon 32"))],
    ["usr/share/icons/hicolor/48x48/apps/ownmcp-desktop.png", file(synthetic("linux icon 48"))],
    ["usr/share/icons/hicolor/128x128/apps/ownmcp-desktop.png", file(synthetic("linux icon 128"))],
    ["usr/share/icons/hicolor/256x256@2/apps/ownmcp-desktop.png", file(synthetic("linux icon 256"))],
    ["usr/lib/ownmcp/bridge.lock.json", file(options.lock ?? lockFixture)],
    ["usr/lib/ownmcp/mappings/whatsapp.mjs", file(mappingFixture)],
  ]);

const syntheticPlugin = linuxTree().get(gstPlugin.member);

export const syntheticRequired: Required = {
  ...required,
  "linux-x86_64": required["linux-x86_64"].map((item) => (item.member === gstPlugin.member && syntheticPlugin?.type === "file" ? { ...item, sha256: sha256(syntheticPlugin.bytes) } : item)),
};

export const recordedListings = { dmg: "7z/OwnMCP_0.1.0_aarch64.dmg.txt", nsis: "7z/OwnMCP_0.1.0_x64-setup.exe.txt" } as const;
export const recordedListing = (kind: keyof typeof recordedListings) => readFileSync(path.join(fixtures, recordedListings[kind]), "utf8");

const appRootName = "OwnMCP/OwnMCP.app";
const marker = "\nfake-7z ";

const fakeContainer = (kind: keyof typeof recordedListings, listed: Tree, written: Tree) => {
  const [listedTar, writtenTar] = [tarOf(listed), tarOf(written)];
  return join(text(`${marker}${kind} ${listedTar.length} ${writtenTar.length}\n`), listedTar, writtenTar);
};

const containerOf = (container: string) => {
  const bytes = readFileSync(container);
  const at = bytes.lastIndexOf(marker);
  if (at < 0) throw new Error("the test extractor finds no container in the file");
  const end = bytes.indexOf("\n", at + 1);
  const [kind, listedLength, writtenLength] = bytes.subarray(at + marker.length, end).toString("latin1").split(" ");
  if (kind !== "dmg" && kind !== "nsis") throw new Error(`the test extractor finds the container kind ${kind}`);
  const listedEnd = end + 1 + Number(listedLength);
  return { kind, listed: new Map(untar(bytes.subarray(end + 1, listedEnd))), written: new Map(untar(bytes.subarray(listedEnd, listedEnd + Number(writtenLength)))) } as const;
};

const sections = (listing: string) => {
  const at = listing.lastIndexOf("\n----------\n") + 12;
  const blocks = listing
    .slice(at)
    .split(/\n\n+/u)
    .map((entry) => entry.replace(/\n+$/u, ""))
    .filter((entry) => entry !== "");
  return { head: listing.slice(0, at), blocks };
};

const pathOf = (listed: string) => /^Path = (.*)$/mu.exec(listed)?.[1] ?? "";

const fill = (template: string, values: Readonly<Record<string, string>>) =>
  template
    .split("\n")
    .map((line) => {
      const key = line.slice(0, line.indexOf(" ="));
      const value = values[key];
      return value === undefined ? line : `${key} = ${value}`;
    })
    .join("\n");

const modeText = (type: "-" | "d", mode: number) => `${type}${[...mode.toString(2).padStart(9, "0").slice(-9)].map((bit, index) => (bit === "1" ? "rwx"[index % 3] : "-")).join("")}`;

const listingOf = (kind: keyof typeof recordedListings, tree: Tree) => {
  const { head, blocks } = sections(recordedListing(kind));
  const template = (name: string) => {
    const found = blocks.find((entry) => pathOf(entry) === name);
    if (found === undefined) throw new Error(`The recorded ${kind} listing has no member ${name}.`);
    return found;
  };
  const rendered =
    kind === "dmg"
      ? [
          ...blocks.filter((entry) => pathOf(entry) !== appRootName && !pathOf(entry).startsWith(`${appRootName}/`)),
          ...expand(nest(tree, appRootName))
            .filter(([name]) => name === appRootName || name.startsWith(`${appRootName}/`))
            .map(([name, entry]) =>
            entry.type === "file"
              ? fill(template(`${appRootName}/Contents/Info.plist`), { Path: name, Size: String(entry.bytes.length), Mode: modeText("-", entry.mode ?? 0o644) })
              : entry.type === "directory"
                ? fill(template(`${appRootName}/Contents`), { Path: name, Mode: modeText("d", entry.mode ?? 0o755) })
                : fill(template("OwnMCP/Applications"), { Path: name, Size: String(Buffer.byteLength(entry.target)) }),
          ),
        ]
      : [
          ...blocks.filter((entry) => pathOf(entry).startsWith("$PLUGINSDIR/")),
          ...expand(tree).flatMap(([name, entry]) => (entry.type === "file" ? [fill(template("ownmcp.exe"), { Path: name, Size: String(entry.bytes.length) })] : [])),
        ];
  return `${head}${rendered.join("\n\n")}\n`;
};

const write = (tree: Tree, base: string) => {
  for (const [name, entry] of expand(tree)) {
    const at = path.join(base, ...name.split("/"));
    if (entry.type === "directory") mkdirSync(at, { recursive: true });
    else if (entry.type === "link") symlinkSync(entry.target, at);
    else {
      writeFileSync(at, entry.bytes);
      chmodSync(at, entry.mode ?? 0o644);
    }
  }
};

export const fakeExtractor: Extractor = {
  list: (container) => {
    const { kind, listed } = containerOf(container);
    return listingOf(kind, listed);
  },
  extract: (container, base, include) => {
    const { kind, written } = containerOf(container);
    if (include.join(" ") !== (kind === "dmg" ? "*/*.app" : "")) throw new Error(`the test extractor takes no selection ${include.join(" ")} for a ${kind}`);
    if (kind === "dmg") write(nest(written, appRootName), base);
    else {
      const plugins = sections(recordedListing("nsis")).blocks.map(pathOf).filter((name) => name.startsWith("$PLUGINSDIR/"));
      write(new Map([...plugins.map((name) => [name, file(text("installer plugin"))] as const), ...written]), base);
    }
  },
};

const koly = () => join(text("koly"), new Uint8Array(508));

export type Signer = { readonly keyId: string; readonly publicKey: string; readonly sign: (data: Uint8Array, file: string, trusted?: string) => string };

export const minisignKey = (keyNumber: Uint8Array = randomBytes(8)): Signer => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  return {
    keyId: Buffer.from(keyNumber).reverse().toString("hex").toUpperCase(),
    publicKey: Buffer.concat([text("Ed"), keyNumber, raw]).toString("base64"),
    sign: (data, name, trusted = `timestamp:1765238400\tfile:${name}`) => {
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
  readonly disk?: (tree: Tree) => void;
  readonly listed?: (tree: Tree) => void;
  readonly written?: (tree: Tree) => void;
  readonly archive?: (tree: Tree) => void;
  readonly setupWritten?: (tree: Tree) => void;
};

export const stage = (options: Options = {}): Staging => {
  const version = options.version ?? "0.1.0";
  const signed = options.signed ?? true;
  const signer = options.signer ?? authorized;
  const payloads: Payloads = { ...options, signing: options.signing ?? { developer: signed, team: teamId } };

  const darwin = darwinTree(payloads);
  options.disk?.(darwin);
  const [listed, written, archiveTree] = [new Map(darwin), new Map(darwin), new Map(darwin)];
  options.listed?.(listed);
  options.written?.(written);
  options.archive?.(archiveTree);
  const dmg = join(fakeContainer("dmg", listed, written), koly());
  const app = Bun.gzipSync(tarOf(nest(archiveTree, "OwnMCP.app")));

  const setupVersion = options.setupVersion === undefined ? version : options.setupVersion;
  const windows = windowsTree(payloads);
  const strings = { ProductName: "OwnMCP", FileDescription: "OwnMCP", LegalCopyright: "OwnMCP fixture", FileVersion: version, ...(setupVersion === null ? {} : { ProductVersion: setupVersion }) };
  const setupWritten = new Map(windows);
  options.setupWritten?.(setupWritten);
  const setup = join(setupImage(options.setupMachine ?? peMachine.x86, strings), fakeContainer("nsis", windows, setupWritten));

  const debVersion = options.debVersion === undefined ? version : options.debVersion;
  const control =
    options.debControl ??
    ["Package: ownmcp", ...(debVersion === null ? [] : [`Version: ${debVersion}`]), `Architecture: ${options.debArchitecture ?? "amd64"}`, "Maintainer: ownmcp", "Description: (none)", " (none)", ""].join("\n");
  const linux = linuxTree(payloads);
  options.linux?.(linux);
  const data = join(
    tarOf(linux, "./").subarray(0, -1024),
    ...(options.debLink === undefined ? [] : [tar([{ name: options.debLink, bytes: new Uint8Array(), mode: 0o777, type: "2", target: "ownmcp" }]).subarray(0, -1024)]),
    new Uint8Array(1024),
  );
  const deb = ar([
    ["debian-binary", text("2.0\n")],
    ["control.tar.gz", Bun.gzipSync(tar([{ name: "./control", bytes: text(control), mode: 0o644, type: "0" }]))],
    ["data.tar.gz", Bun.gzipSync(data, { level: options.debGzipLevel ?? 6 })],
    ...(options.debExtraMember ? [["_gpgbuilder", text("unexpected")] as const] : []),
  ]);

  const files = new Map<string, Uint8Array>();
  const url = (name: string) => `https://ownmcp.dev/releases/${version}/${name}`;
  const absent = (reason: string) => ({ _tag: "Absent" as const, reason: signed ? reason : "The candidate is unsigned." });
  const artifact = (kind: "dmg" | "app" | "nsis" | "deb", name: string, bytes: Uint8Array): Draft["builds"][number]["artifacts"][number] => {
    files.set(name, bytes);
    const darwinKind = kind === "dmg" || kind === "app";
    const detached = signed && kind !== "dmg";
    if (detached) files.set(`${name}.sig`, text(signer.sign(bytes, name)));
    return {
      kind,
      file: name,
      url: url(name),
      length: bytes.length,
      sha256: sha256(bytes),
      signatures: {
        native: signed && darwinKind ? { _tag: "DeveloperIdRecord", teamId } : absent(`A ${kind} ships without a native signature in 0.1.`),
        notary: signed && darwinKind ? { _tag: "AcceptedRecord", submissionId: "2f1c6a8e-4b7d-4c1e-9a3f-5d6e7f809a1b" } : absent("Apple notarizes macOS files only."),
        detached: detached ? { _tag: "Minisign", keyId: authorized.keyId, file: `${name}.sig` } : absent("The updater delivers the app archive."),
      },
    };
  };
  const inventory = (tree: Tree, modes: boolean, pinned: ReadonlySet<string> = new Set()) =>
    [...tree].flatMap(([member, entry]) =>
      entry.type === "file"
        ? [
            {
              member,
              ...(modes ? { mode: entry.mode === 0o755 ? ("0755" as const) : ("0644" as const) } : {}),
              ...(pinned.has(member) ? { sha256: sha256(entry.bytes) } : {}),
            },
          ]
        : [],
    ) as Draft["builds"][number]["inventory"];
  const bound = (root: string): Draft["builds"][number]["binding"] => ({
    _tag: "Bound",
    lock: { member: `${root}bridge.lock.json`, sha256: sha256(lockFixture) },
    mappings: [{ id: "whatsapp", version: RecipeVersion.make("1.0.0"), repository: "ownmcp-integrations/whatsapp", commit: mappingCommit, member: `${root}mappings/whatsapp.mjs`, sha256: sha256(mappingFixture) }],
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
        bridges: ["whatsapp"],
        binding: bound("Contents/Resources/"),
        artifacts: [artifact("dmg", `OwnMCP_${version}_aarch64.dmg`, dmg), artifact("app", "OwnMCP.app.tar.gz", app)],
      },
      {
        target: "windows-x86_64",
        buildId: ids["windows-x86_64"],
        identity: "OwnMCP",
        inventory: inventory(windowsTree(), false),
        bridges: ["whatsapp"],
        binding: bound("ownmcp-new/"),
        artifacts: [artifact("nsis", `OwnMCP_${version}_x64-setup.exe`, setup)],
      },
      {
        target: "linux-x86_64",
        buildId: ids["linux-x86_64"],
        identity: "ownmcp",
        inventory: inventory(linuxTree(), true, new Set([gstPlugin.member])),
        bridges: ["whatsapp"],
        binding: bound("usr/lib/ownmcp/"),
        artifacts: [artifact("deb", `ownmcp_${version}_amd64.deb`, deb)],
      },
    ],
  };

  const signature = (name: string) => Buffer.from(files.get(`${name}.sig`) ?? new Uint8Array()).toString("utf8");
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
