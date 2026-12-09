import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

export class Unreadable extends Error {}

export const limits = { expanded: 2 ** 30, entries: 100_000, depth: 8 } as const;

export type Entry =
  | { readonly type: "file"; readonly bytes: Uint8Array; readonly mode: number | undefined }
  | { readonly type: "directory"; readonly mode: number | undefined }
  | { readonly type: "link"; readonly target: string };
export type Payload = ReadonlyMap<string, Entry>;
type Type = Entry["type"];

export const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
export const latin1 = (bytes: Uint8Array, start = 0, length = bytes.length) => Buffer.from(bytes.subarray(start, start + length)).toString("latin1");
const cString = (bytes: Uint8Array, start: number, length: number) => latin1(bytes, start, length).split("\0", 1)[0] ?? "";
const zero = (byte: number) => byte === 0;
const align4 = (offset: number) => (offset + 3) & ~3;

const within = (condition: boolean, message: string) => {
  if (!condition) throw new Unreadable(message);
};

export const gunzip = (bytes: Uint8Array) => {
  try {
    return new Uint8Array(gunzipSync(bytes, { maxOutputLength: limits.expanded }));
  } catch (error) {
    throw new Unreadable(`the gzip stream cannot be expanded within ${limits.expanded} bytes: ${error instanceof Error ? error.message : String(error)}`);
  }
};

export const canonical = (raw: string) => {
  const name = raw.replace(/^\.\//u, "").replace(/\/$/u, "");
  if (name === "" || name === ".") return "";
  within(!name.split("/").some((segment) => segment === "" || segment === "." || segment === ".."), `the archive holds the path ${JSON.stringify(raw)}`);
  return name;
};

type Kinds = { readonly kinds: Map<string, Type>; readonly parents: Set<string>; readonly folded?: Map<string, string> };

const fold = (folded: Map<string, string> | undefined, name: string) => {
  const other = folded?.get(name.toLowerCase()) ?? name;
  within(other === name, `the container holds ${other} and ${name}, which differ only by case`);
  folded?.set(name.toLowerCase(), name);
};

const record = ({ kinds, parents, folded }: Kinds, name: string, kind: Type) => {
  within(kinds.size < limits.entries, `the archive holds more than ${limits.entries} entries`);
  within(!kinds.has(name), `the archive holds ${name} twice`);
  within(kind === "directory" || !parents.has(name), `the archive holds ${name} as a ${kind} and as a directory`);
  fold(folded, name);
  const segments = name.split("/");
  for (let end = 1; end < segments.length; end++) {
    const parent = segments.slice(0, end).join("/");
    const existing = kinds.get(parent);
    within(existing === undefined || existing === "directory", `the archive holds ${name} below the ${existing} ${parent}`);
    fold(folded, parent);
    parents.add(parent);
  }
  kinds.set(name, kind);
};

const octal = (field: Uint8Array, what: string) => {
  const text = latin1(field).replace(/[\0 ]+$/u, "").replace(/^ +/u, "");
  within(/^[0-7]{1,12}$/u.test(text), `a tar header has the ${what} ${JSON.stringify(text)}`);
  return Number.parseInt(text, 8);
};

const paxKeys = new Set(["path", "mtime", "atime", "ctime", "uid", "gid", "uname", "gname"]);

const paxPath = (data: Uint8Array) => {
  const records = new Map<string, string>();
  for (let at = 0; at < data.length; ) {
    const space = data.indexOf(0x20, at);
    const length = Number(latin1(data, at, space - at));
    within(space > at && /^[1-9]\d*$/u.test(latin1(data, at, space - at)) && at + length <= data.length && data[at + length - 1] === 0x0a, "a pax record is malformed");
    const body = Buffer.from(data.subarray(space + 1, at + length - 1)).toString("utf8");
    const equals = body.indexOf("=");
    const key = body.slice(0, equals);
    within(equals > 0 && paxKeys.has(key) && !records.has(key), `a pax header sets ${JSON.stringify(key)}`);
    records.set(key, body.slice(equals + 1));
    at += length;
  }
  return records.get("path");
};

export const untar = (archive: Uint8Array): Payload => {
  const entries = new Map<string, Entry>();
  const seen: Kinds = { kinds: new Map(), parents: new Set() };
  let offset = 0;
  let pending: { readonly name: string | undefined } | undefined;
  for (;;) {
    within(offset + 1024 <= archive.length, "the tar archive has no end marker");
    const header = archive.subarray(offset, offset + 512);
    if (header.every(zero)) {
      within(archive.subarray(offset).every(zero), "the tar archive holds data after its end marker");
      return entries;
    }
    const sum = header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 0x20 : byte), 0);
    within(octal(header.subarray(148, 156), "checksum") === sum, "a tar header fails its checksum");
    const size = octal(header.subarray(124, 136), "size");
    const end = offset + 512 + Math.ceil(size / 512) * 512;
    within(end <= archive.length, "a tar entry runs past the end of its archive");
    const data = archive.subarray(offset + 512, offset + 512 + size);
    const type = latin1(header, 156, 1);
    offset = end;
    if (type === "L" || type === "x") {
      within(pending === undefined, "two extended headers precede one tar entry");
      pending = { name: type === "L" ? cString(data, 0, data.length) : paxPath(data) };
      continue;
    }
    const prefix = latin1(header, 257, 8) === "ustar\u000000" ? cString(header, 345, 155) : "";
    const raw = pending?.name ?? (prefix ? `${prefix}/${cString(header, 0, 100)}` : cString(header, 0, 100));
    pending = undefined;
    const kind = type === "0" || type === "\0" ? "file" : type === "5" ? "directory" : type === "2" ? "link" : undefined;
    if (kind === undefined) throw new Unreadable(`the tar archive holds the entry type ${JSON.stringify(type)}`);
    const name = canonical(raw);
    if (name === "" && kind === "directory") continue;
    record(seen, name, kind);
    const mode = octal(header.subarray(100, 108), "mode") & 0o7777;
    entries.set(name, kind === "file" ? { type: kind, bytes: data, mode } : kind === "directory" ? { type: kind, mode } : { type: kind, target: cString(header, 157, 100) });
  }
};

export const debMembers = ["debian-binary", "control.tar.gz", "data.tar.gz"] as const;

export const unar = (archive: Uint8Array): ReadonlyMap<string, Uint8Array> => {
  within(latin1(archive, 0, 8) === "!<arch>\n", "the file is no ar archive");
  const members: [string, Uint8Array][] = [];
  let offset = 8;
  while (offset < archive.length) {
    within(offset + 60 <= archive.length && latin1(archive, offset + 58, 2) === "`\n", "an ar header is truncated or lacks its terminator");
    const name = latin1(archive, offset, 16).trimEnd().replace(/\/$/u, "");
    const sizeText = latin1(archive, offset + 48, 10).trimEnd();
    within(/^\d{1,10}$/u.test(sizeText), `the ar member ${name} has the size ${JSON.stringify(sizeText)}`);
    const end = offset + 60 + Number(sizeText);
    within(end <= archive.length && (Number(sizeText) % 2 === 0 || archive[end] === 0x0a), `the ar member ${name} runs past the end of the archive or lacks its padding`);
    members.push([name, archive.subarray(offset + 60, end)]);
    offset = end + (Number(sizeText) % 2);
  }
  const names = members.map(([name]) => name);
  within(names.join("\n") === debMembers.join("\n"), `the package members are ${names.join(", ")}, and a DEB holds ${debMembers.join(", ")} in this order`);
  return new Map(members);
};

const permissions = (text: string) => {
  const match = /^([-dl])([r-][w-][xsS-][r-][w-][xsS-][r-][w-][xtT-])$/u.exec(text);
  within(match?.[1] !== undefined && match[2] !== undefined, `7z lists the mode ${JSON.stringify(text)}`);
  const type = match?.[1] === "d" ? "directory" : match?.[1] === "l" ? "link" : "file";
  const mode = [...(match?.[2] ?? "")].reduce((bits, flag) => bits * 2 + (flag === "-" || flag === "S" || flag === "T" ? 0 : 1), 0);
  return { type, mode } as const;
};

export type Listed = { readonly name: string; readonly type: Type; readonly size: number | undefined; readonly mode: number | undefined };

export const parseListing = (output: string, expanded: number = limits.expanded): readonly Listed[] => {
  const text = output.replaceAll("\r\n", "\n");
  const start = text.lastIndexOf("\n----------\n");
  within(start >= 0, "7z lists no members");
  const seen: Kinds = { kinds: new Map(), parents: new Set(), folded: new Map() };
  let total = 0;
  return text
    .slice(start + 12)
    .split(/\n\n+/u)
    .filter((block) => block.trim() !== "")
    .map((block) => {
      const fields = new Map<string, string>();
      for (const line of block.split("\n").filter((entry) => entry !== "")) {
        const match = /^([A-Za-z][A-Za-z ]*?) =(?: (.*))?$/u.exec(line);
        const key = match?.[1];
        if (key === undefined) throw new Unreadable(`7z lists the line ${JSON.stringify(line)}`);
        within(!fields.has(key), `7z lists the field ${key} twice for one member`);
        fields.set(key, match?.[2] ?? "");
      }
      const raw = fields.get("Path") ?? "";
      within(raw !== "", "7z lists a member without a path");
      const mode = fields.get("Mode");
      const listed = mode === undefined || mode === "" ? undefined : permissions(mode);
      const folder = fields.get("Folder");
      const type = listed?.type ?? (folder === "+" ? "directory" : "file");
      within(folder === undefined || folder === "" || (folder === "+") === (type === "directory"), `7z lists ${raw} as a folder and as a ${type}`);
      const sizeText = fields.get("Size") ?? "";
      within(/^\d*$/u.test(sizeText), `7z lists ${raw} with the size ${JSON.stringify(sizeText)}`);
      const size = sizeText === "" ? undefined : Number(sizeText);
      total += size ?? 0;
      within(Number.isSafeInteger(total) && total <= expanded, `the container expands to more than ${expanded} bytes`);
      const name = canonical(raw.replaceAll("\\", "/"));
      record(seen, name, type);
      return { name, type, size, mode: listed?.mode };
    });
};

export type Extractor = {
  readonly list: (file: string) => string;
  readonly extract: (file: string, directory: string, include: readonly string[]) => void;
};

const run7z = (args: readonly string[]) => {
  const result = spawnSync("7z", args, { maxBuffer: 1 << 26, timeout: 600_000, killSignal: "SIGKILL" });
  within(result.error === undefined, `7z cannot run: ${result.error?.message ?? ""}`);
  within(result.status === 0, `7z exits with ${result.status ?? result.signal}: ${result.stderr.toString("utf8").trim().split("\n").at(-1) ?? ""}`);
  return result.stdout.toString("utf8");
};

export const sevenZip: Extractor = {
  list: (file) => run7z(["l", "-slt", "-sns-", "--", file]),
  extract: (file, directory, include) => {
    run7z(["x", "-y", "-sns-", `-o${directory}`, "--", file, ...include]);
  },
};

export type Layout = {
  readonly include: readonly string[];
  readonly root: (members: readonly Listed[]) => string | undefined;
  readonly skip?: string;
  readonly sizes: boolean;
};

const walk = (base: string, prefix: string, found: Map<string, Stats>) => {
  for (const name of readdirSync(path.join(base, ...prefix.split("/").filter(Boolean)))) {
    const relative = prefix === "" ? name : `${prefix}/${name}`;
    within(found.size < limits.entries, `the container holds more than ${limits.entries} entries`);
    const stats = lstatSync(path.join(base, ...relative.split("/")));
    found.set(relative, stats);
    if (stats.isDirectory()) walk(base, relative, found);
  }
  return found;
};

export const unpack = (extractor: Extractor, file: string, layout: Layout, expanded: number = limits.expanded): Payload => {
  const members = parseListing(extractor.list(file), expanded);
  const root = layout.root(members);
  const relative = (name: string) => (root === undefined ? name : name.slice(root.length + 1));
  const inside = (name: string) => (root === undefined || name.startsWith(`${root}/`)) && !(layout.skip !== undefined && (relative(name) === layout.skip || relative(name).startsWith(`${layout.skip}/`)));
  const listed = new Map(members.filter((member) => inside(member.name)).map((member) => [relative(member.name), member]));
  const implied = new Set([...listed.keys()].flatMap((name) => name.split("/").slice(0, -1).map((_, index, segments) => segments.slice(0, index + 1).join("/"))));
  const directory = mkdtempSync(path.join(tmpdir(), "release-verify-"));
  try {
    extractor.extract(file, directory, layout.include);
    const base = root === undefined ? directory : path.join(directory, ...root.split("/"));
    within(lstatSync(base, { throwIfNoEntry: false })?.isDirectory() === true, `the extraction holds no directory ${root}`);
    const payload = new Map<string, Entry>();
    let total = 0;
    for (const [name, stats] of walk(base, "", new Map())) {
      const skipped = layout.skip !== undefined && (name === layout.skip || name.startsWith(`${layout.skip}/`));
      if (stats.isFile()) {
        total += stats.size;
        within(total <= expanded, `the container expands to more than ${expanded} bytes`);
      }
      if (skipped) continue;
      const member = listed.get(name);
      const type = stats.isFile() ? "file" : stats.isDirectory() ? "directory" : stats.isSymbolicLink() ? "link" : undefined;
      within(type !== undefined && (member?.type ?? (implied.has(name) ? "directory" : undefined)) === type, `the extraction holds ${name} as a ${type ?? "special file"}, and 7z lists ${member === undefined ? "no such member" : `a ${member.type}`}`);
      const at = path.join(base, ...name.split("/"));
      if (type === "file") {
        within(!layout.sizes || member?.size === stats.size, `the extraction holds ${name} with ${stats.size} bytes, and 7z lists ${member?.size ?? "no size"}`);
        payload.set(name, { type, bytes: new Uint8Array(readFileSync(at)), mode: member?.mode });
      } else if (type === "link") payload.set(name, { type, target: readlinkSync(at) });
      else payload.set(name, { type: "directory", mode: member?.mode });
    }
    for (const name of listed.keys()) within(payload.has(name), `7z lists ${name}, and the extraction does not hold it`);
    return payload;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

export const appRoot = (members: readonly { readonly name: string; readonly type: string }[]) => {
  const roots = members.filter((member) => member.type === "directory" && /^[^/]+\/[^/]+\.app$/u.test(member.name));
  within(roots.length === 1, `the disk image holds ${roots.length} app bundles at its top level`);
  return roots[0]?.name;
};

type Plist = string | number | boolean | readonly Plist[] | { readonly [key: string]: Plist };

type Token = { readonly kind: "open" | "close" | "empty"; readonly tag: string } | { readonly kind: "text"; readonly text: string };

const entities: Readonly<Record<string, string>> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

const decodeText = (text: string) =>
  text.replace(/&(#x[0-9A-Fa-f]+|#\d+|[a-z]+);/gu, (whole, name: string) => {
    if (name.startsWith("#x")) return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return String.fromCodePoint(Number(name.slice(1)));
    const value = entities[name];
    within(value !== undefined, `the property list uses the entity ${whole}`);
    return value ?? "";
  });

export const plistDict = (xml: string): ReadonlyMap<string, Plist> => {
  within(!xml.startsWith("bplist"), "Contents/Info.plist is a binary property list");
  const tokens: Token[] = [...xml.replace(/^\uFEFF/u, "").replace(/<\?xml[^>]*\?>|<!DOCTYPE[^>]*>|<!--[\s\S]*?-->/gu, "").matchAll(/<(\/?)([A-Za-z]+)(?:\s[^>]*?)?(\/?)>|([^<]+)/gu)].flatMap(
    ([whole, close, tag, empty, text]): Token[] => {
      if (text !== undefined) return text.trim() === "" ? [] : [{ kind: "text", text }];
      within(tag !== undefined && !whole.includes("<", 1), "the property list holds a malformed tag");
      return [{ kind: close ? "close" : empty ? "empty" : "open", tag: tag ?? "" }];
    },
  );
  let at = 0;
  const take = (): Token => {
    const token = tokens[at++];
    if (token === undefined) throw new Unreadable("the property list ends early");
    return token;
  };
  const close = (tag: string) => {
    const token = take();
    within(token.kind === "close" && token.tag === tag, `the property list does not close <${tag}>`);
  };
  const text = (tag: string) => {
    const token = tokens[at];
    if (token?.kind === "text") at++;
    close(tag);
    return token?.kind === "text" ? decodeText(token.text) : "";
  };
  const value = (depth: number): Plist => {
    within(depth <= limits.depth, "the property list nests too deep");
    const token = take();
    if (token.kind === "empty") {
      const empty: Readonly<Record<string, Plist>> = { true: true, false: false, string: "", dict: {}, array: [] };
      const found = empty[token.tag];
      if (found === undefined) throw new Unreadable(`the property list holds an empty <${token.tag}>`);
      return found;
    }
    if (token.kind !== "open") throw new Unreadable("the property list holds text or a closing tag where a value belongs");
    if (token.tag === "string" || token.tag === "date" || token.tag === "data") return text(token.tag);
    if (token.tag === "integer" || token.tag === "real") {
      const number = Number(text(token.tag).trim());
      within(Number.isFinite(number), `the property list holds a malformed <${token.tag}>`);
      return number;
    }
    if (token.tag === "array") {
      const items: Plist[] = [];
      while (tokens[at]?.kind !== "close") items.push(value(depth + 1));
      close("array");
      return items;
    }
    within(token.tag === "dict", `the property list holds <${token.tag}>`);
    const entries = new Map<string, Plist>();
    while (tokens[at]?.kind !== "close") {
      const key = take();
      within(key.kind === "open" && key.tag === "key", "the property list holds a value where a key belongs");
      const name = text("key");
      within(!entries.has(name), `the property list holds the key ${name} twice`);
      entries.set(name, value(depth + 1));
    }
    close("dict");
    return Object.fromEntries(entries);
  };
  const open = take();
  within(open.kind === "open" && open.tag === "plist", "the property list has no <plist> root");
  const root = value(1);
  close("plist");
  within(at === tokens.length, "the property list holds content after its root");
  if (typeof root !== "object" || Array.isArray(root)) throw new Unreadable("the property list root is no dict");
  return new Map(Object.entries(root));
};

export const controlFields = (text: string): ReadonlyMap<string, string> => {
  const fields = new Map<string, string>();
  let last: string | undefined;
  for (const line of text.replace(/\n$/u, "").split("\n")) {
    within(line.trim() !== "", "the control file holds more than one paragraph");
    if (/^[ \t]/u.test(line)) {
      within(last !== undefined, "the control file opens with a continuation line");
      continue;
    }
    const match = /^([A-Za-z0-9][A-Za-z0-9-]*):[ \t]*(.*)$/u.exec(line);
    within(match?.[1] !== undefined, `the control file holds the line ${JSON.stringify(line)}`);
    const field = match?.[1] ?? "";
    within(!fields.has(field.toLowerCase()), `the control file holds the field ${field} twice`);
    fields.set(field.toLowerCase(), match?.[2] ?? "");
    last = field;
  }
  return fields;
};

const elfMachines: Readonly<Record<number, string>> = { 3: "x86", 62: "x86_64", 183: "arm64" };
const machoMachines: Readonly<Record<number, string>> = { 0x01000007: "x86_64", 0x0100000c: "arm64" };
const peMachines: Readonly<Record<number, string>> = { 0x14c: "x86", 0x8664: "x86_64", 0xaa64: "arm64" };
const named = (names: Readonly<Record<number, string>>, value: number) => names[value] ?? `0x${value.toString(16)}`;

export const machineOf = (bytes: Uint8Array): string => {
  if (bytes.length < 64) return "unknown";
  const data = view(bytes);
  if (data.getUint32(0) === 0x7f454c46) return `elf/${named(elfMachines, data.getUint16(18, bytes[5] === 1))}`;
  if (data.getUint32(0, true) === 0xfeedfacf) return `macho/${named(machoMachines, data.getUint32(4, true))}`;
  if (data.getUint32(0) === 0xcafebabe) return "macho/universal";
  const pe = data.getUint32(0x3c, true);
  if (latin1(bytes, 0, 2) === "MZ" && pe + 6 <= bytes.length && latin1(bytes, pe, 4) === "PE\0\0") return `pe/${named(peMachines, data.getUint16(pe + 4, true))}`;
  return "unknown";
};

type Block = { readonly key: string; readonly value: Uint8Array; readonly children: readonly Block[] };

const blockAt = (bytes: Uint8Array, start: number, limit: number, depth: number): Block => {
  within(depth <= limits.depth, "the version resource nests too deep");
  const data = view(bytes);
  const length = data.getUint16(start, true);
  const end = start + length;
  within(length >= 6 && end <= limit, "a version block runs past its parent");
  let cursor = start + 6;
  let key = "";
  for (let unit = data.getUint16(cursor, true); unit !== 0; unit = data.getUint16(cursor, true)) {
    key += String.fromCharCode(unit);
    cursor += 2;
    within(cursor + 2 <= end, "a version key runs past its block");
  }
  cursor = align4(cursor + 2);
  const size = data.getUint16(start + 4, true) === 1 ? data.getUint16(start + 2, true) * 2 : data.getUint16(start + 2, true);
  within(cursor + size <= end, "a version value runs past its block");
  const value = bytes.subarray(cursor, cursor + size);
  const children: Block[] = [];
  for (cursor = align4(cursor + size); cursor + 6 <= end; ) {
    children.push(blockAt(bytes, cursor, end, depth + 1));
    cursor = align4(cursor + data.getUint16(cursor, true));
  }
  return { key, value, children };
};

export type Pe = { readonly machine: string; readonly strings: ReadonlyMap<string, string>; readonly authenticode: boolean };

export const peOf = (bytes: Uint8Array): Pe => {
  const data = view(bytes);
  const pe = data.getUint32(0x3c, true);
  within(latin1(bytes, 0, 2) === "MZ" && latin1(bytes, pe, 4) === "PE\0\0", "the file is no PE image");
  const optional = pe + 24;
  const directories = optional + (data.getUint16(optional, true) === 0x20b ? 112 : 96);
  const sections = Array.from({ length: data.getUint16(pe + 6, true) }, (_, index) => optional + data.getUint16(pe + 20, true) + index * 40);
  const offsetOf = (address: number) => {
    const section = sections.find((at) => {
      const base = data.getUint32(at + 12, true);
      return address >= base && address < base + Math.max(data.getUint32(at + 8, true), data.getUint32(at + 16, true));
    });
    within(section !== undefined, "a resource address lies outside every section");
    return data.getUint32((section ?? 0) + 20, true) + address - data.getUint32((section ?? 0) + 12, true);
  };
  const strings = new Map<string, string>();
  const size = data.getUint32(directories + 20, true);
  if (size > 0) {
    const root = offsetOf(data.getUint32(directories + 16, true));
    const visited = new Set<number>();
    const entries = (directory: number) => {
      within(!visited.has(directory) && visited.size < 64, "the resource directory loops or holds too many tables");
      visited.add(directory);
      const count = data.getUint16(root + directory + 12, true) + data.getUint16(root + directory + 14, true);
      within(count <= 256, "a resource directory holds too many entries");
      return Array.from({ length: count }, (_, index) => ({
        id: data.getUint32(root + directory + 16 + index * 8, true),
        target: data.getUint32(root + directory + 20 + index * 8, true),
      }));
    };
    const leaves = (target: number, level: number): number[] => {
      if (!(target & 0x80000000)) return [target];
      within(level < 3, "the resource directory nests deeper than type, name and language");
      return entries(target & 0x7fffffff).flatMap((entry) => leaves(entry.target, level + 1));
    };
    for (const leaf of entries(0)
      .filter((entry) => entry.id === 16)
      .flatMap((entry) => leaves(entry.target, 1))) {
      const at = offsetOf(data.getUint32(root + leaf, true));
      const length = data.getUint32(root + leaf + 4, true);
      within(at + length <= bytes.length, "the version resource runs past the end of the file");
      const resource = bytes.subarray(at, at + length);
      const info = blockAt(resource, 0, resource.length, 0);
      for (const table of info.children.filter((child) => child.key === "StringFileInfo").flatMap((child) => child.children)) {
        for (const entry of table.children) {
          const text = Buffer.from(entry.value).toString("utf16le").replace(/\0+$/u, "");
          within(strings.get(entry.key) === undefined || strings.get(entry.key) === text, `the version resource gives two values for ${entry.key}`);
          strings.set(entry.key, text);
        }
      }
    }
  }
  return { machine: machineOf(bytes), strings, authenticode: data.getUint32(directories + 36, true) > 0 };
};

export type CodeDirectory = { readonly adhoc: boolean; readonly cms: boolean; readonly teamId: string | undefined };

export const codeDirectoryOf = (bytes: Uint8Array): CodeDirectory | undefined => {
  const data = view(bytes);
  const count = data.getUint32(16, true);
  const commandsEnd = 32 + data.getUint32(20, true);
  within(commandsEnd <= bytes.length && count <= 10_000, "the Mach-O load commands run past the file");
  let found: CodeDirectory | undefined;
  for (let command = 0, cursor = 32; command < count; command++) {
    const size = data.getUint32(cursor + 4, true);
    within(size >= 8 && size % 8 === 0 && cursor + size <= commandsEnd, "a Mach-O load command runs past its region");
    if (data.getUint32(cursor, true) === 0x1d) {
      within(found === undefined && size === 16, "the Mach-O file holds a malformed or second code signature command");
      const blob = data.getUint32(cursor + 8, true);
      const region = data.getUint32(cursor + 12, true);
      within(blob >= commandsEnd && blob + region <= bytes.length, "the code signature lies outside the file");
      const length = data.getUint32(blob + 4);
      const entries = data.getUint32(blob + 8);
      within(data.getUint32(blob) === 0xfade0cc0 && length <= region && 12 + entries * 8 <= length, "the code signature is no embedded signature blob");
      let directory: { readonly adhoc: boolean; readonly teamId: string | undefined } | undefined;
      let cms = false;
      for (let index = 0; index < entries; index++) {
        const type = data.getUint32(blob + 12 + index * 8);
        const offset = data.getUint32(blob + 16 + index * 8);
        within(offset + 8 <= length && offset + data.getUint32(blob + offset + 4) <= length, "a code signature blob runs past its superblob");
        const at = blob + offset;
        const size = data.getUint32(at + 4);
        if (type === 0) {
          within(data.getUint32(at) === 0xfade0c02 && size >= 52, "the code directory is malformed");
          const team = data.getUint32(at + 8) >= 0x20200 ? data.getUint32(at + 48) : 0;
          const end = team === 0 ? -1 : bytes.subarray(at + team, at + size).indexOf(0);
          within(team === 0 || (team < size && end > 0), "the code directory team ID runs past its blob");
          directory = { adhoc: (data.getUint32(at + 12) & 0x2) !== 0, teamId: team === 0 ? undefined : latin1(bytes, at + team, end) };
        }
        if (type === 0x10000) cms = size > 8;
      }
      within(directory !== undefined, "the code signature holds no code directory");
      found = { adhoc: directory?.adhoc ?? true, cms, teamId: directory?.teamId };
    }
    cursor += size;
  }
  return found;
};
