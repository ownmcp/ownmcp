import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { Archive } from "../../src/bridge/lock.ts";
import type { TarRefusal } from "../../src/bridge/tar.ts";

const block = 512;
const encode = (text: string) => new TextEncoder().encode(text);
const bytesOf = (value: string | Uint8Array) => (typeof value === "string" ? encode(value) : value);
export const joined = (...parts: readonly Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const padded = (bytes: Uint8Array) => joined(bytes, new Uint8Array((block - (bytes.length % block)) % block));
const octal = (value: number, width: number) => `${value.toString(8).padStart(width - 1, "0")}\0`;

type Header = {
  readonly name: string | Uint8Array;
  readonly prefix?: string | Uint8Array;
  readonly times?: readonly [string, string];
  readonly type?: string;
  readonly size?: number;
  readonly sizeField?: string | Uint8Array;
  readonly format?: string;
  readonly target?: string;
  readonly checksumOffset?: number;
};

const header = ({ name, prefix = "", times = ["", ""], type = "0", size = 0, sizeField = octal(size, 12), format = "ustar\u000000", target = "", checksumOffset = 0 }: Header) => {
  const bytes = new Uint8Array(block);
  const fields: readonly (readonly [number, string | Uint8Array])[] = [
    [0, name],
    [100, octal(0o644, 8)],
    [108, octal(0, 8)],
    [116, octal(0, 8)],
    [124, sizeField],
    [136, octal(0, 12)],
    [148, "        "],
    [156, type],
    [157, target],
    [257, format],
    [345, prefix],
    [476, times[0]],
    [488, times[1]],
  ];
  for (const [offset, value] of fields) if (value.length > 0) bytes.set(bytesOf(value), offset);
  const sum = bytes.reduce((total, byte) => total + byte, checksumOffset);
  bytes.set(encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
  return bytes;
};

export const file = (name: string | Uint8Array, body: string | Uint8Array, extra: Partial<Header> = {}) => joined(header({ name, size: bytesOf(body).length, ...extra }), padded(bytesOf(body)));
const folder = (name: string, size = 0) => header({ name, type: "5", size });

const record = (key: string, value: string) => {
  const body = encode(` ${key}=${value}\n`).length;
  const length = [1, 2, 3, 4, 5, 6, 7].map((digits) => body + digits).find((total) => String(total).length === total - body);
  return `${length} ${key}=${value}\n`;
};
const rawExtension = (body: string, type = "x") => file("PaxHeader/x", body, { type });
const extension = (records: Readonly<Record<string, string>>, type = "x") =>
  rawExtension(
    Object.entries(records)
      .map(([key, value]) => record(key, value))
      .join(""),
    type,
  );

const end = new Uint8Array(2 * block);
export const tarOf = (...members: readonly Uint8Array[]) => joined(...members, end);

const wasm = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
const base = [folder("package/"), file("package/package.json", '{"name":"x"}'), file("package/index.js", "export{}"), file("package/m.wasm", wasm)];
const withBase = (...members: readonly Uint8Array[]) => tarOf(...base, ...members);
const long = `package/${"d".repeat(120)}.js\0`;
const times = ["14522514440\0", "14522514440\0"] as const;
const withTail = (name: string, tail: string) => joined(encode(name), new Uint8Array(1), encode(tail));

export type Crafted = { readonly id: string; readonly what: string; readonly refusal?: TarRefusal; readonly paths?: readonly string[]; readonly tar: () => Uint8Array };

const basePaths = ["package.json", "index.js", "m.wasm"];

export const crafted: readonly Crafted[] = [
  { id: "T1", what: "a plain archive", paths: basePaths, tar: () => withBase() },
  { id: "T2", what: "a wrong checksum", refusal: "checksum", tar: () => tarOf(folder("package/"), file("package/a.js", "x", { checksumOffset: 1 })) },
  { id: "T3", what: "a body that ends early", refusal: "truncated", tar: () => joined(folder("package/"), header({ name: "package/a.js", size: 2000 }), new Uint8Array(block)) },
  { id: "T4", what: "no end marker", refusal: "end marker", tar: () => joined(...base) },
  { id: "T5", what: "one zero block at the end", refusal: "end marker", tar: () => joined(...base, new Uint8Array(block)) },
  { id: "T6", what: "a member after the end marker", refusal: "data after the end", tar: () => joined(withBase(), file("package/late.js", "late")) },
  { id: "T7", what: "a symbolic link", refusal: "member type", tar: () => withBase(header({ name: "package/link", type: "2", target: "/etc/passwd" })) },
  { id: "T8", what: "a hard link", refusal: "member type", tar: () => withBase(header({ name: "package/hl", type: "1", target: "package/index.js" })) },
  { id: "T9", what: "an extension path that leaves the folder", refusal: "path", tar: () => withBase(extension({ path: "../evil.js" }), file("package/ok.js", "x")) },
  { id: "T10", what: "a raw name that leaves the folder under a clean extension path", refusal: "path", tar: () => withBase(extension({ path: "package/ok.js" }), file("../evil.js", "x")) },
  { id: "T11", what: "a name with invalid UTF-8", refusal: "name field", tar: () => withBase(file(joined(encode("package/a"), new Uint8Array([0xff]), encode(".js")), "x")) },
  { id: "T12", what: "bytes after the end of the name", refusal: "name field", tar: () => withBase(file(withTail("package/b.js", "../../evil"), "x")) },
  { id: "T13", what: "a global extension", refusal: "member type", tar: () => tarOf(extension({ comment: "global", mtime: "0" }, "g"), ...base) },
  { id: "T14", what: "a GNU long name", refusal: "member type", tar: () => withBase(file("././@LongLink", long, { type: "L" }), file("package/short.js", "x")) },
  { id: "T15", what: "an extension size that repeats the size", paths: [...basePaths, "s.js"], tar: () => withBase(extension({ size: "1" }), file("package/s.js", "x")) },
  { id: "T15b", what: "an extension size that differs", refusal: "extension size", tar: () => withBase(extension({ size: "1" }), header({ name: "package/s.js" }), padded(encode("x"))) },
  { id: "T16", what: "a binary size", refusal: "size field", tar: () => withBase(file("package/b256.js", "x", { sizeField: new Uint8Array([0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]) })) },
  { id: "T17", what: "one path twice", refusal: "collision", tar: () => withBase(file("package/index.js", "again")) },
  { id: "T18", what: "paths that differ in case", refusal: "collision", tar: () => withBase(file("package/Index.js", "x")) },
  { id: "T19", what: "an unknown extension record", refusal: "extension record", tar: () => withBase(extension({ "SCHILY.xattr.user.x": "1" }), file("package/x.js", "x")) },
  { id: "T20", what: "a long path in the prefix field", paths: [...basePaths, `${"p".repeat(90)}/f.js`], tar: () => withBase(file("f.js", "x", { prefix: `package/${"p".repeat(90)}` })) },
  { id: "T21", what: "a header without a format", refusal: "format", tar: () => withBase(file("package/v7.js", "x", { format: "" })) },
  { id: "T22", what: "the GNU format", refusal: "format", tar: () => withBase(file("package/gnu.js", "x", { format: "ustar  \0" })) },
  { id: "T23", what: "a folder with a body", refusal: "directory with a size", tar: () => withBase(folder("package/d/", block), padded(encode("hidden"))) },
  { id: "T23b", what: "a folder whose body is a header", refusal: "directory with a size", tar: () => withBase(folder("package/d/", block), header({ name: "package/smuggled.js" })) },
  { id: "T24", what: "a member beside the top folder", refusal: "top folder", tar: () => withBase(file("other/x.js", "x")) },
  { id: "T25", what: "paths that differ in Unicode form", refusal: "collision", tar: () => withBase(file("package/caf\u00e9.js", "x"), file("package/cafe\u0301.js", "y")) },
  { id: "T26", what: "an absolute path", refusal: "path", tar: () => withBase(file("/package/abs.js", "x")) },
  { id: "T27", what: "an extension of 2 MiB", refusal: "extension too large", tar: () => withBase(extension({ comment: "c".repeat(2 * 1024 * 1024) }), file("package/big.js", "x")) },
  { id: "T28", what: "a replacement character in a name", refusal: "path", tar: () => withBase(file("package/a\ufffd.js", "x")) },
  { id: "X1", what: "star times and an empty prefix", paths: [...basePaths, "t.js"], tar: () => withBase(file("package/t.js", "x", { times })) },
  { id: "X2", what: "star times after a prefix", paths: [...basePaths, "t2.js"], tar: () => withBase(file("t2.js", "x", { prefix: "package", times })) },
  { id: "X3", what: "bytes after the end of the name with star times", refusal: "name field", tar: () => withBase(file(withTail("package/b.js", "../../evil"), "x", { times })) },
  { id: "X4", what: "a path in place of a star time", refusal: "prefix field", tar: () => withBase(file("package/t.js", "x", { times: ["../../evil\0\0", times[1]] })) },
  { id: "X5", what: "a prefix that reaches the star times", refusal: "prefix field", tar: () => withBase(file("f.js", "x", { prefix: `package/${"p".repeat(123)}`, times })) },
  { id: "X6", what: "a byte between the prefix and the star times", refusal: "prefix field", tar: () => withBase(file("t.js", "x", { prefix: withTail("package", "\0\0\0\0\0\0\0\0\0\0\0\0A"), times })) },
];

export const furtherArchives: readonly Crafted[] = [
  { id: "top", what: "a top folder of another name", paths: ["package.json", "lib", "lib/a.js"], tar: () => tarOf(file("node-int64/package.json", "{}"), folder("node-int64/lib/"), file("node-int64/lib/a.js", "x")) },
  { id: "two tops", what: "two top folders", refusal: "top folder", tar: () => tarOf(file("one/a.js", "x"), file("two/b.js", "x")) },
  { id: "dot top", what: "a top folder named ..", refusal: "path", tar: () => tarOf(file("../a.js", "x")) },
  { id: "long name", what: "an extension path with characters of several bytes", paths: [...basePaths, "h\u00e9.js"], tar: () => withBase(extension({ path: "package/h\u00e9.js", mtime: "1.5" }), file("package/h.js", "x")) },
  { id: "record length", what: "an extension record with a wrong length", refusal: "extension record", tar: () => withBase(rawExtension("0 path=package/a.js\n"), file("package/b.js", "x")) },
  ...["size=0x200", "size=5.12e2", "size=512.0", "size=0512", "size=", "path=", "mtime=soon"].map((body): Crafted => {
    const [key = "", value = ""] = body.split("=");
    return { id: `record ${body}`, what: `the extension record ${body}, which another reader reads in another way`, refusal: "extension record", tar: () => withBase(extension({ [key]: value }), file("package/data.bin", header({ name: "package/smuggled.js" }))) };
  }),
  { id: "two extensions", what: "an extension after an extension", refusal: "extension without a member", tar: () => withBase(extension({ path: "package/a.js" }), extension({ mtime: "0" }), file("package/b.js", "x")) },
  { id: "long member", what: "a member of more than 32 MiB", refusal: "member too large", tar: () => withBase(file("package/big.bin", new Uint8Array(32 * 1024 * 1024 + 1))) },
  { id: "loose extension", what: "an extension without a member", refusal: "extension without a member", tar: () => withBase(extension({ path: "package/a.js" })) },
  { id: "file as folder", what: "a file that is the folder of another", refusal: "collision", tar: () => withBase(file("package/index.js/a.js", "x")) },
  { id: "folder case", what: "folders that differ in case", refusal: "collision", tar: () => withBase(file("package/lib/a.js", "x"), file("package/Lib/b.js", "x")) },
  { id: "empty segment", what: "a path with an empty part", refusal: "path", tar: () => withBase(file("package//index.js", "x")) },
  ...["a.js:evil", "aux.js", "aux .js", "CONOUT$", "lib. /a.js"].map((name): Crafted => ({ id: name, what: `the name ${name}, which Windows reads as another file`, refusal: "path", tar: () => withBase(file(`package/${name}`, "x")) })),
];

export const packed = (tar: Uint8Array, level = 9) => new Uint8Array(gzipSync(tar, { level }));
export const archiveOf = (bytes: Uint8Array): Archive => ({ mediaType: "application/gzip", size: bytes.length, digest: `sha512:${createHash("sha512").update(bytes).digest("hex")}` });
export const integrityOf = (bytes: Uint8Array) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

export const packageTar = (name: string, version: string, files: Readonly<Record<string, string | Uint8Array>> = {}) =>
  tarOf(file("package/package.json", JSON.stringify({ name, version })), ...Object.entries(files).map(([path, body]) => file(`package/${path}`, body)));
