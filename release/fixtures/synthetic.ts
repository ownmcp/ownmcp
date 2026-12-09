import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import path from "node:path";
import { buildMarker, type Manifest, type Target } from "../manifest.ts";

type Writable<T> = { -readonly [K in keyof T]: Writable<T[K]> };
export type Draft = Writable<Manifest>;
export type FeedDraft = { version: string; pub_date: string; platforms: Record<string, { signature: string; url: string }> };
export type Staging = { readonly files: Map<string, Uint8Array>; readonly manifest: Draft; readonly feed: FeedDraft | undefined };

const text = (value: string) => new Uint8Array(Buffer.from(value, "utf8"));
const join = (...parts: readonly Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const pad = (bytes: Uint8Array, size: number) => (bytes.length % size === 0 ? bytes : join(bytes, new Uint8Array(size - (bytes.length % size))));
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

export const tar = (entries: ReadonlyArray<readonly [string, Uint8Array] | readonly [string, Uint8Array, "0" | "2"]>) =>
  join(
    ...entries.flatMap(([name, data, type = "0"]) => {
      const header = new Uint8Array(512);
      const put = (offset: number, value: string) => header.set(text(value), offset);
      put(0, name);
      put(100, "0000755\0");
      put(108, "0000000\0");
      put(116, "0000000\0");
      put(124, `${data.length.toString(8).padStart(11, "0")}\0`);
      put(136, "00000000000\0");
      put(148, "        ");
      put(156, type);
      put(257, "ustar\u000000");
      put(148, `${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `);
      return [header, pad(data, 512)];
    }),
    new Uint8Array(1024),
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

export const elf = (machine: number, contents = "") => {
  const header = new Uint8Array(64);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  new DataView(header.buffer).setUint16(16, 2, true);
  new DataView(header.buffer).setUint16(18, machine, true);
  return join(header, text(contents));
};

export const macho = (cpu: number, contents: string, teamId: string | undefined) => {
  const team = teamId === undefined ? new Uint8Array() : text(`${teamId}\0`);
  const directory = new Uint8Array(88 + team.length);
  const cd = new DataView(directory.buffer);
  cd.setUint32(0, 0xfade0c02);
  cd.setUint32(4, directory.length);
  cd.setUint32(8, 0x20400);
  cd.setUint32(12, teamId === undefined ? 0x20002 : 0);
  cd.setUint32(48, teamId === undefined ? 0 : 88);
  directory.set(team, 88);
  const cms = new Uint8Array(teamId === undefined ? 8 : 40);
  new DataView(cms.buffer).setUint32(0, 0xfade0b01);
  new DataView(cms.buffer).setUint32(4, cms.length);
  const superblob = new Uint8Array(28);
  const blob = new DataView(superblob.buffer);
  blob.setUint32(0, 0xfade0cc0);
  blob.setUint32(4, 28 + directory.length + cms.length);
  blob.setUint32(8, 2);
  blob.setUint32(12, 0);
  blob.setUint32(16, 28);
  blob.setUint32(20, 0x10000);
  blob.setUint32(24, 28 + directory.length);
  const body = pad(text(contents), 16);
  const header = new Uint8Array(48);
  const head = new DataView(header.buffer);
  head.setUint32(0, 0xfeedfacf, true);
  head.setUint32(4, cpu, true);
  head.setUint32(12, 2, true);
  head.setUint32(16, 1, true);
  head.setUint32(20, 16, true);
  head.setUint32(32, 0x1d, true);
  head.setUint32(36, 16, true);
  head.setUint32(40, 48 + body.length, true);
  head.setUint32(44, superblob.length + directory.length + cms.length, true);
  return join(header, body, superblob, directory, cms);
};

const versionBlock = (key: string, value: Uint8Array, valueLength: number, type: 0 | 1, children: readonly Uint8Array[]) => {
  const block = join(pad(join(new Uint8Array(6), Buffer.from(`${key}\0`, "utf16le")), 4), pad(value, 4), ...children.map((child) => pad(child, 4)));
  const header = new DataView(block.buffer);
  header.setUint16(0, block.length, true);
  header.setUint16(2, valueLength, true);
  header.setUint16(4, type, true);
  return block;
};

export const pe = (machine: number, strings: Readonly<Record<string, string>>, authenticode = false) => {
  const fixed = new Uint8Array(52);
  new DataView(fixed.buffer).setUint32(0, 0xfeef04bd, true);
  const table = Object.entries(strings).map(([key, value]) => versionBlock(key, Buffer.from(`${value}\0`, "utf16le"), value.length + 1, 1, []));
  const translation = versionBlock("Translation", new Uint8Array([0x09, 0x04, 0xb0, 0x04]), 4, 0, []);
  const info = versionBlock("VS_VERSION_INFO", fixed, 52, 0, [
    versionBlock("StringFileInfo", new Uint8Array(), 0, 1, [versionBlock("040904b0", new Uint8Array(), 0, 1, table)]),
    versionBlock("VarFileInfo", new Uint8Array(), 0, 1, [translation]),
  ]);
  const address = 0x1000;
  const section = new Uint8Array(88 + info.length);
  const resources = new DataView(section.buffer);
  for (const [directory, id, target] of [
    [0, 16, 0x80000000 | 24],
    [24, 1, 0x80000000 | 48],
    [48, 0x409, 72],
  ] as const) {
    resources.setUint16(directory + 14, 1, true);
    resources.setUint32(directory + 16, id, true);
    resources.setUint32(directory + 20, target, true);
  }
  resources.setUint32(72, address + 88, true);
  resources.setUint32(76, info.length, true);
  section.set(info, 88);
  const headers = new Uint8Array(0x200);
  const head = new DataView(headers.buffer);
  headers.set(text("MZ"));
  head.setUint32(0x3c, 0x40, true);
  headers.set(text("PE\0\0"), 0x40);
  head.setUint16(0x44, machine, true);
  head.setUint16(0x46, 1, true);
  head.setUint16(0x54, 224, true);
  head.setUint16(0x58, 0x10b, true);
  head.setUint32(0x58 + 96 + 16, address, true);
  head.setUint32(0x58 + 96 + 20, section.length, true);
  const raw = pad(section, 0x200);
  if (authenticode) {
    head.setUint32(0x58 + 96 + 32, 0x200 + raw.length, true);
    head.setUint32(0x58 + 96 + 36, 8, true);
  }
  headers.set(text(".rsrc"), 0x138);
  head.setUint32(0x138 + 8, section.length, true);
  head.setUint32(0x138 + 12, address, true);
  head.setUint32(0x138 + 16, raw.length, true);
  head.setUint32(0x138 + 20, 0x200, true);
  return join(headers, raw, authenticode ? new Uint8Array(8) : new Uint8Array());
};

export type Signer = { readonly keyId: string; readonly publicKey: string; readonly sign: (data: Uint8Array, file: string) => string };

export const minisignKey = (keyNumber: Uint8Array = randomBytes(8)): Signer => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  return {
    keyId: Buffer.from(keyNumber).reverse().toString("hex").toUpperCase(),
    publicKey: Buffer.concat([text("Ed"), keyNumber, raw]).toString("base64"),
    sign: (data, file) => {
      const signature = sign(null, new Bun.CryptoHasher("blake2b512").update(data).digest(), privateKey);
      const trusted = `timestamp:1765238400\tfile:${file}`;
      const global = sign(null, Buffer.concat([signature, text(trusted)]), privateKey);
      const box = `untrusted comment: signature from tauri secret key\n${Buffer.concat([text("ED"), keyNumber, signature]).toString("base64")}\ntrusted comment: ${trusted}\n${global.toString("base64")}\n`;
      return Buffer.from(box).toString("base64");
    },
  };
};

export const authorized = minisignKey();

const mapping = path.join(import.meta.dir, "mapping");
export const lockFixture = new Uint8Array(await Bun.file(path.join(mapping, "bridge.lock.json")).arrayBuffer());
export const mappingFixture = new Uint8Array(await Bun.file(path.join(mapping, "whatsapp.mjs")).arrayBuffer());

export const teamId = "ABCDE12345";
export const commit = "55df3ef3961bd40e1a473969edfecc89264cfb75";
const mappingCommit = "0123456789abcdef0123456789abcdef01234567";

export type Options = {
  readonly version?: string;
  readonly signed?: boolean;
  readonly payloadVersion?: Partial<Record<"app" | "nsis" | "deb", string | null>>;
  readonly debArchitecture?: string;
  readonly setupMachine?: number;
  readonly appCpu?: number;
  readonly debEngineMachine?: number;
  readonly markers?: Partial<Record<Target, string>>;
  readonly lock?: Uint8Array;
  readonly signer?: Signer;
  readonly signingTeam?: string;
  readonly debGzipLevel?: 1 | 9;
  readonly debLink?: string;
  readonly debExtraMember?: boolean;
};

export const buildIds = { "darwin-aarch64": "darwin-aarch64.1001", "windows-x86_64": "windows-x86_64.1001", "linux-x86_64": "linux-x86_64.1001" } as const;

export const stage = (options: Options = {}): Staging => {
  const version = options.version ?? "0.1.0";
  const signed = options.signed ?? true;
  const signer = options.signer ?? authorized;
  const payloadVersion = (kind: "app" | "nsis" | "deb") => (options.payloadVersion?.[kind] === undefined ? version : options.payloadVersion[kind]);
  const marker = (target: Target) => options.markers?.[target] ?? buildMarker(target, buildIds[target]);
  const lock = options.lock ?? lockFixture;
  const team = signed ? (options.signingTeam ?? teamId) : undefined;

  const appVersion = payloadVersion("app");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>ownmcp</string>
<key>CFBundleIdentifier</key><string>dev.ownmcp.desktop</string>
${appVersion === null ? "" : `<key>CFBundleShortVersionString</key><string>${appVersion}</string>`}
</dict></plist>
`;
  const app = Bun.gzipSync(
    tar([
      ["OwnMCP.app/Contents/Info.plist", text(plist)],
      ["OwnMCP.app/Contents/MacOS/ownmcp", macho(options.appCpu ?? machoCpu.arm64, "shell", team)],
      ["OwnMCP.app/Contents/MacOS/ownmcp-engine", macho(options.appCpu ?? machoCpu.arm64, `engine "${marker("darwin-aarch64")}"`, team)],
      ["OwnMCP.app/Contents/Resources/bridge.lock.json", lock],
      ["OwnMCP.app/Contents/Resources/mappings/whatsapp.mjs", mappingFixture],
    ]),
  );
  const dmg = join(text("synthetic disk image"), text("koly"), new Uint8Array(508));

  const setupVersion = payloadVersion("nsis");
  const setup = pe(options.setupMachine ?? peMachine.x86, {
    FileDescription: "OwnMCP",
    FileVersion: version,
    ProductName: "OwnMCP",
    ...(setupVersion === null ? {} : { ProductVersion: setupVersion }),
  });

  const debVersion = payloadVersion("deb");
  const control = [`Package: own-mcp`, ...(debVersion === null ? [] : [`Version: ${debVersion}`]), `Architecture: ${options.debArchitecture ?? "amd64"}`, "Maintainer: ownmcp", ""].join("\n");
  const deb = ar([
    ["debian-binary", text("2.0\n")],
    ["control.tar.gz", Bun.gzipSync(tar([["./control", text(control)]]))],
    [
      "data.tar.gz",
      Bun.gzipSync(
        tar([
          ["./usr/bin/ownmcp", elf(elfMachine.x86_64, "shell")],
          ["./usr/bin/ownmcp-engine", elf(options.debEngineMachine ?? elfMachine.x86_64, `engine "${marker("linux-x86_64")}"`)],
          ["./usr/lib/OwnMCP/bridge.lock.json", lock],
          ["./usr/lib/OwnMCP/mappings/whatsapp.mjs", mappingFixture],
          ...(options.debLink === undefined ? [] : [[options.debLink, new Uint8Array(), "2"] as const]),
        ]),
        { level: options.debGzipLevel ?? 6 },
      ),
    ],
    ...(options.debExtraMember ? [["_gpgbuilder", text("unexpected")] as const] : []),
  ]);

  const files = new Map<string, Uint8Array>();
  const url = (file: string) => `https://ownmcp.dev/releases/${version}/${file}`;
  const bound = (root: string): Draft["builds"][number]["binding"] => ({
    _tag: "Bound",
    lock: { member: `${root}/bridge.lock.json`, sha256: sha256(lockFixture) },
    mappings: [{ repository: "ownmcp-integrations/whatsapp", commit: mappingCommit, member: `${root}/mappings/whatsapp.mjs`, sha256: sha256(mappingFixture) }],
  });
  const artifact = (kind: "dmg" | "app" | "nsis" | "deb", file: string, bytes: Uint8Array): Draft["builds"][number]["artifacts"][number] => {
    files.set(file, bytes);
    const darwin = kind === "dmg" || kind === "app";
    const detached = signed && kind !== "dmg";
    if (detached) files.set(`${file}.sig`, text(signer.sign(bytes, file)));
    return {
      kind,
      file,
      url: url(file),
      length: bytes.length,
      sha256: sha256(bytes),
      signatures: {
        native: signed && darwin ? { _tag: "DeveloperId", teamId } : { _tag: "Absent", reason: signed ? `A ${kind} ships without a native signature in 0.1.` : "The candidate is unsigned." },
        notary: signed && darwin ? { _tag: "Accepted", submissionId: "2f1c6a8e-4b7d-4c1e-9a3f-5d6e7f809a1b" } : { _tag: "Absent", reason: signed ? "Apple notarizes macOS files only." : "The candidate is unsigned." },
        detached: detached ? { _tag: "Minisign", keyId: authorized.keyId, file: `${file}.sig` } : { _tag: "Absent", reason: signed ? "The updater delivers the app archive." : "The candidate is unsigned." },
      },
    };
  };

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
        buildId: buildIds["darwin-aarch64"],
        identity: "dev.ownmcp.desktop",
        binding: bound("Contents/Resources"),
        artifacts: [artifact("dmg", `OwnMCP_${version}_aarch64.dmg`, dmg), artifact("app", "OwnMCP.app.tar.gz", app)],
      },
      {
        target: "windows-x86_64",
        buildId: buildIds["windows-x86_64"],
        identity: "OwnMCP",
        binding: { _tag: "Absent", reason: "The NSIS payload is compressed." },
        artifacts: [artifact("nsis", `OwnMCP_${version}_x64-setup.exe`, setup)],
      },
      {
        target: "linux-x86_64",
        buildId: buildIds["linux-x86_64"],
        identity: "own-mcp",
        binding: bound("usr/lib/OwnMCP"),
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
