import { createPublicKey, verify as verifyEd25519 } from "node:crypto";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { Result, Schema } from "effect";
import { type Artifact, type Build, buildMarker, decodeManifest, type Kind, kindsOf, type Manifest, updaterKinds } from "./manifest.ts";

type Bytes = Uint8Array<ArrayBuffer>;

class Unreadable extends Error {}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const latin1 = (bytes: Uint8Array, start = 0, length = bytes.length) => Buffer.from(bytes.subarray(start, start + length)).toString("latin1");
const cString = (bytes: Uint8Array, start: number, length: number) => latin1(bytes, start, length).split("\0", 1)[0] ?? "";
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const align4 = (offset: number) => (offset + 3) & ~3;

const paxKeys = new Set(["path", "mtime", "atime", "ctime", "uid", "gid", "uname", "gname"]);

const untar = (archive: Bytes): ReadonlyMap<string, Bytes> => {
  const files = new Map<string, Bytes>();
  const seen = new Set<string>();
  let offset = 0;
  let longName: string | undefined;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = Number.parseInt(cString(header, 124, 12).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || offset + 512 + size > archive.length) throw new Unreadable("a tar entry runs past the end of its archive");
    const data = archive.subarray(offset + 512, offset + 512 + size);
    const type = cString(header, 156, 1);
    const prefix = latin1(header, 257, 8) === "ustar\u000000" ? cString(header, 345, 155) : "";
    const name = (longName ?? (prefix ? `${prefix}/${cString(header, 0, 100)}` : cString(header, 0, 100))).replace(/^\.\//u, "").replace(/\/$/u, "");
    longName = undefined;
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = cString(data, 0, data.length);
      continue;
    }
    if (type === "x") {
      const records = [...Buffer.from(data).toString("utf8").matchAll(/(?:^|\n)\d+ ([^=\n]+)=([^\n]*)/gu)];
      const unknown = records.map(([, key]) => key ?? "").filter((key) => !paxKeys.has(key));
      if (unknown.length > 0) throw new Unreadable(`a pax header sets ${unknown.join(", ")}`);
      longName = records.find(([, key]) => key === "path")?.[2];
      continue;
    }
    if (type === "g") throw new Unreadable("the archive holds a global pax header");
    if (name.startsWith("/") || name.split("/").includes("..")) throw new Unreadable(`the archive holds the path ${name}`);
    if (seen.has(name)) throw new Unreadable(`the archive holds ${name} twice`);
    seen.add(name);
    if (type === "0" || type === "") files.set(name, data);
  }
  return files;
};

const debMembers = ["debian-binary", "control.tar.gz", "data.tar.gz"];

const unar = (archive: Bytes): ReadonlyMap<string, Bytes> => {
  if (latin1(archive, 0, 8) !== "!<arch>\n") throw new Unreadable("the file is no ar archive");
  const members: [string, Bytes][] = [];
  let offset = 8;
  while (offset + 60 <= archive.length) {
    const name = latin1(archive, offset, 16).trim().replace(/\/$/u, "");
    const size = Number.parseInt(latin1(archive, offset + 48, 10).trim(), 10);
    if (!Number.isSafeInteger(size) || offset + 60 + size > archive.length) throw new Unreadable(`the ar member ${name} runs past the end of the archive`);
    members.push([name, archive.subarray(offset + 60, offset + 60 + size)]);
    offset += 60 + size + (size % 2);
  }
  const names = members.map(([name]) => name);
  if (names.join("\n") !== debMembers.join("\n")) throw new Unreadable(`the package members are ${names.join(", ")}, and a DEB holds ${debMembers.join(", ")} in this order`);
  return new Map(members);
};

const elfMachines: Readonly<Record<number, string>> = { 3: "x86", 62: "x86_64", 183: "arm64" };
const machoMachines: Readonly<Record<number, string>> = { 0x01000007: "x86_64", 0x0100000c: "arm64" };
const peMachines: Readonly<Record<number, string>> = { 0x14c: "x86", 0x8664: "x86_64", 0xaa64: "arm64" };
const named = (names: Readonly<Record<number, string>>, value: number) => names[value] ?? `0x${value.toString(16)}`;

const machineOf = (bytes: Uint8Array): string => {
  if (bytes.length < 64) return "unknown";
  const data = view(bytes);
  if (data.getUint32(0) === 0x7f454c46) return `elf/${named(elfMachines, data.getUint16(18, bytes[5] === 1))}`;
  if (data.getUint32(0, true) === 0xfeedfacf) return `macho/${named(machoMachines, data.getUint32(4, true))}`;
  if (data.getUint32(0) === 0xcafebabe) return "macho/universal";
  const pe = data.getUint32(0x3c, true);
  if (latin1(bytes, 0, 2) === "MZ" && latin1(bytes, pe, 4) === "PE\0\0") return `pe/${named(peMachines, data.getUint16(pe + 4, true))}`;
  return "unknown";
};

type Block = { readonly key: string; readonly value: Uint8Array; readonly children: readonly Block[] };

const blockAt = (bytes: Uint8Array, start: number): Block => {
  const data = view(bytes);
  const length = data.getUint16(start, true);
  if (length < 6) throw new Unreadable("a version block is shorter than its header");
  let cursor = start + 6;
  let key = "";
  for (let unit = data.getUint16(cursor, true); unit !== 0; unit = data.getUint16(cursor, true)) {
    key += String.fromCharCode(unit);
    cursor += 2;
  }
  cursor = align4(cursor + 2);
  const size = data.getUint16(start + 4, true) === 1 ? data.getUint16(start + 2, true) * 2 : data.getUint16(start + 2, true);
  const value = bytes.subarray(cursor, cursor + size);
  const children: Block[] = [];
  for (cursor = align4(cursor + size); cursor + 6 <= start + length; ) {
    const child = blockAt(bytes, cursor);
    children.push(child);
    cursor = align4(cursor + data.getUint16(cursor, true));
  }
  return { key, value, children };
};

type Pe = { readonly machine: string; readonly strings: ReadonlyMap<string, string>; readonly authenticode: boolean };

const peOf = (bytes: Uint8Array): Pe => {
  const data = view(bytes);
  const pe = data.getUint32(0x3c, true);
  if (latin1(bytes, pe, 4) !== "PE\0\0") throw new Unreadable("the file is no PE image");
  const optional = pe + 24;
  const directories = optional + (data.getUint16(optional, true) === 0x20b ? 112 : 96);
  const sections = Array.from({ length: data.getUint16(pe + 6, true) }, (_, index) => optional + data.getUint16(pe + 20, true) + index * 40);
  const offsetOf = (address: number) => {
    const section = sections.find((at) => {
      const base = data.getUint32(at + 12, true);
      return address >= base && address < base + Math.max(data.getUint32(at + 8, true), data.getUint32(at + 16, true));
    });
    if (section === undefined) throw new Unreadable("a resource address lies outside every section");
    return data.getUint32(section + 20, true) + address - data.getUint32(section + 12, true);
  };
  const root = data.getUint32(directories + 20, true) === 0 ? undefined : offsetOf(data.getUint32(directories + 16, true));
  const entries = (base: number, directory: number) =>
    Array.from({ length: data.getUint16(base + directory + 12, true) + data.getUint16(base + directory + 14, true) }, (_, index) => ({
      id: data.getUint32(base + directory + 16 + index * 8, true),
      target: data.getUint32(base + directory + 20 + index * 8, true),
    }));
  const strings = new Map<string, string>();
  const version = root === undefined ? undefined : entries(root, 0).find((entry) => entry.id === 16);
  if (root !== undefined && version !== undefined) {
    let target = version.target;
    while (target & 0x80000000) target = entries(root, target & 0x7fffffff)[0]?.target ?? 0;
    const at = offsetOf(data.getUint32(root + target, true));
    const info = blockAt(bytes.subarray(at, at + data.getUint32(root + target + 4, true)), 0);
    for (const table of info.children.filter((child) => child.key === "StringFileInfo").flatMap((child) => child.children)) {
      for (const entry of table.children) strings.set(entry.key, Buffer.from(entry.value).toString("utf16le").replace(/\0+$/u, ""));
    }
  }
  return { machine: machineOf(bytes), strings, authenticode: data.getUint32(directories + 36, true) > 0 };
};

type CodeSignature = { readonly developer: boolean; readonly teamId: string | undefined };

const codeSignatureOf = (bytes: Uint8Array): CodeSignature => {
  const data = view(bytes);
  let cursor = 32;
  for (let command = 0; command < data.getUint32(16, true); command++) {
    if (data.getUint32(cursor, true) === 0x1d) {
      const blob = data.getUint32(cursor + 8, true);
      if (data.getUint32(blob) !== 0xfade0cc0) throw new Unreadable("the code signature is no embedded signature blob");
      let cms = false;
      let adhoc = true;
      let teamId: string | undefined;
      for (let index = 0; index < data.getUint32(blob + 8); index++) {
        const type = data.getUint32(blob + 12 + index * 8);
        const at = blob + data.getUint32(blob + 16 + index * 8);
        if (type === 0) {
          adhoc = (data.getUint32(at + 12) & 0x2) !== 0;
          const team = data.getUint32(at + 8) >= 0x20200 ? data.getUint32(at + 48) : 0;
          teamId = team === 0 ? undefined : cString(bytes, at + team, 64);
        }
        if (type === 0x10000) cms = data.getUint32(at + 4) > 8;
      }
      return { developer: cms && !adhoc, teamId };
    }
    cursor += data.getUint32(cursor + 4, true);
  }
  return { developer: false, teamId: undefined };
};

const spki = Buffer.from("302a300506032b6570032100", "hex");
const ed25519 = (key: Uint8Array, message: Uint8Array, signature: Uint8Array) =>
  signature.length === 64 && verifyEd25519(null, message, createPublicKey({ key: Buffer.concat([spki, key]), format: "der", type: "spki" }), signature);
const keyIdOf = (bytes: Uint8Array) => Buffer.from(bytes).reverse().toString("hex").toUpperCase();

type PublicKey = { readonly keyId: string; readonly key: Uint8Array };

export const publicKeyOf = (line: string): PublicKey | undefined => {
  const raw = Buffer.from(line, "base64");
  return raw.length === 42 && latin1(raw, 0, 2) === "Ed" ? { keyId: keyIdOf(raw.subarray(2, 10)), key: raw.subarray(10) } : undefined;
};

export const minisignProblem = (encoded: string, signed: Uint8Array, key: PublicKey): string | undefined => {
  const [, signatureLine, trustedLine, globalLine] = Buffer.from(encoded.trim(), "base64").toString("utf8").split("\n");
  const signature = Buffer.from(signatureLine ?? "", "base64");
  const trusted = trustedLine?.startsWith("trusted comment: ") ? trustedLine.slice("trusted comment: ".length) : undefined;
  if (signature.length !== 74 || trusted === undefined || globalLine === undefined) return "is no minisign signature";
  const algorithm = latin1(signature, 0, 2);
  if (algorithm !== "Ed" && algorithm !== "ED") return `uses the unknown algorithm ${algorithm}`;
  const keyId = keyIdOf(signature.subarray(2, 10));
  if (keyId !== key.keyId) return `names the key ${keyId}, and the authorized key is ${key.keyId}`;
  const message = algorithm === "ED" ? new Bun.CryptoHasher("blake2b512").update(signed).digest() : signed;
  if (!ed25519(key.key, message, signature.subarray(10))) return "does not verify the staged bytes";
  if (!ed25519(key.key, Buffer.concat([signature.subarray(10), Buffer.from(trusted, "utf8")]), Buffer.from(globalLine, "base64"))) {
    return "does not verify its trusted comment";
  }
  return undefined;
};

const compare = (field: string, actual: string | undefined, wanted: string) =>
  actual === undefined ? [`${field} is absent.`] : actual === wanted ? [] : [`${field} is ${actual}, and the manifest requires ${wanted}.`];

const plistString = (xml: string, key: string) => new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`, "u").exec(xml)?.[1];

const controlFields = (text: string) =>
  new Map(
    text.split("\n").flatMap((line) => {
      const [, field, value] = /^([A-Za-z0-9-]+):[ \t]*(.*)$/u.exec(line) ?? [];
      return field === undefined ? [] : [[field, value ?? ""] as const];
    }),
  );

const markerPattern = /ownmcp-build:(?:darwin-aarch64|windows-x86_64|linux-x86_64):[A-Za-z0-9._-]{1,64}/gu;

type Layout = { readonly shell: string; readonly engine: string; readonly machine: string };

const layouts = {
  app: { shell: "Contents/MacOS/ownmcp", engine: "Contents/MacOS/ownmcp-engine", machine: "macho/arm64" },
  deb: { shell: "usr/bin/ownmcp", engine: "usr/bin/ownmcp-engine", machine: "elf/x86_64" },
} as const satisfies Partial<Record<Kind, Layout>>;

const payloadProblems = (payload: ReadonlyMap<string, Uint8Array>, layout: Layout, build: Build): string[] => {
  const problems: string[] = [];
  for (const member of [layout.shell, layout.engine]) {
    const bytes = payload.get(member);
    const machine = bytes === undefined ? undefined : machineOf(bytes);
    if (machine === undefined) problems.push(`${member} is missing from the payload.`);
    else if (machine !== layout.machine) problems.push(`${member} is ${machine}, and the target ${build.target} requires ${layout.machine}.`);
  }
  const engine = payload.get(layout.engine);
  if (engine !== undefined) {
    const markers = [...new Set(latin1(engine).match(markerPattern))];
    const wanted = buildMarker(build.target, build.buildId);
    if (markers.length === 0) problems.push(`${layout.engine} embeds no build identity.`);
    else if (markers.length > 1) problems.push(`${layout.engine} embeds several build identities: ${markers.join(", ")}.`);
    else if (markers[0] !== wanted) problems.push(`${layout.engine} embeds ${markers[0]}, and the manifest requires ${wanted}.`);
  }
  if (build.binding._tag === "Bound") {
    for (const pinned of [build.binding.lock, ...build.binding.mappings]) {
      const bytes = payload.get(pinned.member);
      const digest = bytes === undefined ? undefined : sha256(bytes);
      if (digest === undefined) problems.push(`${pinned.member} is missing from the payload.`);
      else if (digest !== pinned.sha256) problems.push(`${pinned.member} has SHA-256 ${digest}, and the binding records ${pinned.sha256}.`);
    }
  }
  return problems;
};

type Inspect = (bytes: Bytes, build: Build, artifact: Artifact, manifest: Manifest) => string[];

const inspect: Record<Kind, Inspect> = {
  dmg: (bytes) => (latin1(bytes, bytes.length - 512, 4) === "koly" ? [] : ["the file is no UDIF disk image."]),
  app: (bytes, build, artifact, manifest) => {
    const entries = untar(Bun.gunzipSync(bytes));
    const roots = [...new Set([...entries.keys()].map((name) => name.split("/", 1)[0] ?? ""))];
    const [root] = roots;
    if (roots.length !== 1 || !root?.endsWith(".app")) return ["the archive does not hold exactly one .app bundle."];
    const payload = new Map([...entries].map(([name, data]) => [name.slice(root.length + 1), data]));
    const plist = payload.get("Contents/Info.plist");
    if (plist === undefined) return ["Contents/Info.plist is missing from the payload."];
    const xml = Buffer.from(plist).toString("utf8");
    if (xml.startsWith("bplist")) return ["Contents/Info.plist is a binary property list."];
    const problems = [
      ...compare("CFBundleShortVersionString", plistString(xml, "CFBundleShortVersionString"), manifest.version),
      ...compare("CFBundleIdentifier", plistString(xml, "CFBundleIdentifier"), build.identity),
      ...payloadProblems(payload, layouts.app, build),
    ];
    const native = artifact.signatures.native;
    for (const member of [layouts.app.shell, layouts.app.engine]) {
      const binary = payload.get(member);
      if (binary === undefined || machineOf(binary) !== layouts.app.machine) continue;
      const signature = codeSignatureOf(binary);
      if (native._tag === "Absent" && signature.developer) problems.push(`${member} carries a Developer ID signature that the manifest does not record.`);
      if (native._tag === "DeveloperId" && !signature.developer) problems.push(`${member} carries no Developer ID signature.`);
      if (native._tag === "DeveloperId" && signature.developer && signature.teamId !== native.teamId) {
        problems.push(`${member} is signed by the team ${signature.teamId ?? "none"}, and the manifest records ${native.teamId}.`);
      }
    }
    return problems;
  },
  nsis: (bytes, build, _artifact, manifest) => {
    const pe = peOf(bytes);
    return [
      ...(pe.machine === "pe/x86" ? [] : [`the setup is ${pe.machine}, and the NSIS setup must be pe/x86.`]),
      ...compare("ProductVersion", pe.strings.get("ProductVersion"), manifest.version),
      ...compare("ProductName", pe.strings.get("ProductName"), build.identity),
      ...(pe.authenticode ? ["the setup carries an Authenticode signature that the manifest does not record."] : []),
    ];
  },
  deb: (bytes, build, _artifact, manifest) => {
    const members = unar(bytes);
    const control = members.get("control.tar.gz");
    const data = members.get("data.tar.gz");
    if (latin1(members.get("debian-binary") ?? new Uint8Array()) !== "2.0\n" || control === undefined || data === undefined) {
      return ["the package holds no debian-binary 2.0."];
    }
    const fields = controlFields(Buffer.from(untar(Bun.gunzipSync(control)).get("control") ?? new Uint8Array()).toString("utf8"));
    return [
      ...compare("Package", fields.get("Package"), build.identity),
      ...compare("Version", fields.get("Version"), manifest.version),
      ...compare("Architecture", fields.get("Architecture"), "amd64"),
      ...payloadProblems(untar(Bun.gunzipSync(data)), layouts.deb, build),
    ];
  },
};

const duplicates = <T>(values: readonly T[]) => [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];

const manifestProblems = (manifest: Manifest, key: PublicKey | undefined): string[] => {
  const pairs = manifest.builds.flatMap((build) => build.artifacts.map((artifact) => ({ build, artifact })));
  const signatureFiles = pairs.flatMap(({ artifact }) => (artifact.signatures.detached._tag === "Minisign" ? [artifact.signatures.detached.file] : []));
  const problems = [
    ...(manifest.tag === `v${manifest.version}` ? [] : [`The tag ${manifest.tag} does not name the version ${manifest.version}.`]),
    ...duplicates(manifest.builds.map((build) => build.target)).map((target) => `The target ${target} appears in more than one build.`),
    ...duplicates(manifest.builds.map((build) => build.buildId)).map((id) => `The build ID ${id} names more than one build.`),
    ...duplicates([...pairs.map(({ artifact }) => artifact.file), ...signatureFiles]).map((file) => `The file ${file} is named more than once.`),
    ...manifest.builds.flatMap((build) => duplicates(build.artifacts.map((artifact) => artifact.kind)).map((kind) => `The target ${build.target} has more than one ${kind}.`)),
  ];
  if (manifest.updaterKey._tag === "Minisign" && key?.keyId !== manifest.updaterKey.keyId) {
    problems.push(`The authorized key ID ${manifest.updaterKey.keyId} does not match its public key.`);
  }
  if (manifest.feed._tag === "Static" && manifest.updaterKey._tag === "Absent") problems.push("The feed has no authorized key.");
  for (const { build, artifact } of pairs) {
    const { native, notary, detached } = artifact.signatures;
    const darwin = artifact.kind === "dmg" || artifact.kind === "app";
    const fail = (text: string) => problems.push(`${artifact.file}: ${text}`);
    if (!(kindsOf[build.target] as readonly Kind[]).includes(artifact.kind)) fail(`the kind ${artifact.kind} does not belong to the target ${build.target}.`);
    if (native._tag === "DeveloperId" && !darwin) fail(`a ${artifact.kind} carries no Developer ID signature.`);
    if (notary._tag === "Accepted" && native._tag !== "DeveloperId") fail("notarization requires a Developer ID signature.");
    if (detached._tag === "Minisign" && manifest.updaterKey._tag === "Minisign" && detached.keyId !== manifest.updaterKey.keyId) {
      fail(`the detached signature names the key ${detached.keyId}, and the authorized key is ${manifest.updaterKey.keyId}.`);
    }
    if (detached._tag === "Minisign" && manifest.updaterKey._tag === "Absent") fail("the detached signature has no authorized key.");
    if (manifest.feed._tag === "Static" && updaterKinds.has(artifact.kind) && detached._tag === "Absent") fail("the feed delivers it without a detached signature.");
  }
  return problems;
};

const Feed = Schema.Struct({
  version: Schema.String,
  notes: Schema.optionalKey(Schema.String),
  pub_date: Schema.optionalKey(Schema.String),
  platforms: Schema.Record(Schema.String, Schema.Struct({ signature: Schema.String, url: Schema.String })),
});

const decodeFeed = Schema.decodeUnknownResult(Schema.fromJsonString(Feed), { onExcessProperty: "error", errors: "all" });

const feedProblems = (manifest: Manifest, name: string, text: string, signatures: ReadonlyMap<string, string>): string[] => {
  const decoded = decodeFeed(text);
  if (Result.isFailure(decoded)) return [`${name}: ${decoded.failure.message}`];
  const feed = decoded.success;
  const problems = feed.version === manifest.version ? [] : [`${name}: the feed announces ${feed.version}, and the manifest releases ${manifest.version}.`];
  const expected = new Map<string, Artifact>(
    manifest.builds.flatMap((build) => build.artifacts.flatMap((artifact) => (updaterKinds.has(artifact.kind) ? [[`${build.target}-${artifact.kind}`, artifact] as const] : []))),
  );
  for (const [entryName, artifact] of expected) {
    const entry = feed.platforms[entryName];
    const detached = artifact.signatures.detached;
    const staged = detached._tag === "Minisign" ? signatures.get(detached.file) : undefined;
    if (entry === undefined) problems.push(`${name}: the feed lacks the entry ${entryName}.`);
    else if (entry.url !== artifact.url) problems.push(`${name}: ${entryName} points to ${entry.url}, and the manifest records ${artifact.url}.`);
    else if (staged !== undefined && entry.signature.trim() !== staged.trim()) problems.push(`${name}: ${entryName} carries another signature than ${artifact.file}.`);
  }
  for (const entryName of Object.keys(feed.platforms)) {
    if (!expected.has(entryName)) problems.push(`${name}: the entry ${entryName} delivers no artifact of this release.`);
  }
  return problems;
};

export const verify = async (staging: string, manifestFile: string): Promise<readonly string[]> => {
  const decoded = decodeManifest(await Bun.file(manifestFile).text());
  if (Result.isFailure(decoded)) return [`${manifestFile}: ${decoded.failure.message}`];
  const manifest = decoded.success;
  const key = manifest.updaterKey._tag === "Minisign" ? publicKeyOf(manifest.updaterKey.publicKey) : undefined;
  const problems = manifestProblems(manifest, key);
  const read = async (name: string) => {
    const file = Bun.file(path.join(staging, name));
    if (await file.exists()) return new Uint8Array(await file.arrayBuffer());
    problems.push(`${name}: the file is missing from the staging directory.`);
    return undefined;
  };
  const feedName = manifest.feed._tag === "Static" ? `${manifest.feed.channel}.json` : undefined;
  const named = new Set(feedName === undefined ? [] : [feedName]);
  const signatures = new Map<string, string>();
  for (const build of manifest.builds) {
    for (const artifact of build.artifacts) {
      named.add(artifact.file);
      const detached = artifact.signatures.detached;
      if (detached._tag === "Minisign") named.add(detached.file);
      const bytes = await read(artifact.file);
      if (bytes === undefined) continue;
      const fail = (text: string) => problems.push(`${artifact.file}: ${text}`);
      if (bytes.length !== artifact.length) fail(`${bytes.length} bytes, and the manifest records ${artifact.length}.`);
      const digest = sha256(bytes);
      if (digest !== artifact.sha256) fail(`SHA-256 ${digest}, and the manifest records ${artifact.sha256}.`);
      try {
        for (const problem of inspect[artifact.kind](bytes, build, artifact, manifest)) fail(problem);
      } catch (error) {
        fail(`the ${artifact.kind} cannot be read: ${error instanceof Error ? error.message : String(error)}.`);
      }
      if (detached._tag !== "Minisign" || key === undefined) continue;
      const signature = await read(detached.file);
      if (signature === undefined) continue;
      const text = Buffer.from(signature).toString("utf8");
      signatures.set(detached.file, text);
      const problem = minisignProblem(text, bytes, key);
      if (problem !== undefined) problems.push(`${detached.file}: the signature ${problem}.`);
    }
  }
  if (feedName !== undefined) {
    const feed = await read(feedName);
    if (feed !== undefined) problems.push(...feedProblems(manifest, feedName, Buffer.from(feed).toString("utf8"), signatures));
  }
  for (const entry of await readdir(staging, { withFileTypes: true })) {
    if (!entry.isFile() || !named.has(entry.name)) problems.push(`${entry.name}: the manifest does not name this staged entry.`);
  }
  return problems;
};

if (import.meta.main) {
  const [staging, manifest, ...rest] = process.argv.slice(2);
  if (staging === undefined || manifest === undefined || rest.length > 0) {
    console.error("Usage: bun run release:verify <staging directory> <manifest>");
    process.exit(2);
  }
  const problems = await verify(staging, manifest);
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exit(1);
  console.log(`The staged files in ${staging} match ${manifest}.`);
}
