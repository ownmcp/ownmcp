import { Result } from "effect";

const block = 512;
const longestMember = 32 * 1024 * 1024;
const longestExtension = 1024 * 1024;

export type Member = { readonly path: string; readonly type: "file" | "directory"; readonly bytes: Uint8Array };

export type TarRefusal =
  | "checksum"
  | "format"
  | "size field"
  | "name field"
  | "prefix field"
  | "truncated"
  | "end marker"
  | "data after the end"
  | "member type"
  | "directory with a size"
  | "member too large"
  | "extension too large"
  | "extension record"
  | "extension without a member"
  | "extension size"
  | "path"
  | "top folder"
  | "collision";

type Read<A> = Result.Result<A, TarRefusal>;

const refused = (reason: TarRefusal) => Result.fail(reason);

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const textOf = (bytes: Uint8Array): string | undefined => {
  try {
    return strict.decode(bytes);
  } catch {
    return undefined;
  }
};

const isZero = (byte: number) => byte === 0;

const terminated = (field: Uint8Array): string | undefined => {
  const end = field.indexOf(0);
  if (end === -1) return textOf(field);
  return field.subarray(end).every(isZero) ? textOf(field.subarray(0, end)) : undefined;
};

const octal = (field: Uint8Array): number | undefined => {
  const digits = /^ *([0-7]*)[\0 ]*$/u.exec(Buffer.from(field).toString("latin1"))?.[1];
  return digits === undefined ? undefined : digits === "" ? 0 : Number.parseInt(digits, 8);
};

const isTime = (field: Uint8Array) => /^[0-7]{1,11}[\0 ]+$/u.test(Buffer.from(field).toString("latin1"));

const prefixOf = (header: Uint8Array): string | undefined => {
  const star = header[475] === 0 && isTime(header.subarray(476, 488)) && isTime(header.subarray(488, 500));
  return terminated(header.subarray(345, star ? 476 : 500));
};

const isIntact = (header: Uint8Array) => {
  const sum = header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 0x20 : byte), 0);
  return octal(header.subarray(148, 156)) === sum;
};

type Extension = { readonly path?: string; readonly size?: string; readonly mtime?: string };

const extensionOf = (data: Uint8Array): Extension | undefined => {
  const records: Record<string, string> = {};
  for (let at = 0; at < data.length; ) {
    const space = data.indexOf(0x20, at);
    const digits = Buffer.from(data.subarray(at, Math.max(at, space))).toString("latin1");
    const end = at + (/^[1-9][0-9]{0,6}$/u.test(digits) ? Number(digits) : 0);
    if (end <= space || end > data.length || data[end - 1] !== 0x0a) return undefined;
    const [, key, value] = /^(path|size|mtime)=((?<=path=)[^]+|(?<=size=)(?:0|[1-9][0-9]*)|(?<=mtime=)-?[0-9]+(?:\.[0-9]+)?)$/u.exec(textOf(data.subarray(space + 1, end - 1)) ?? "") ?? [];
    if (key === undefined || value === undefined) return undefined;
    records[key] = value;
    at = end;
  }
  return records;
};

const forbidden = /[\\\u0000-\u001f<>:"|?*\ufffd]|[. ]$|^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/iu;

const pathRefusal = (path: string, top: string, isDirectory: boolean): TarRefusal | undefined => {
  const segments = (isDirectory ? path.replace(/\/$/u, "") : path).split("/");
  if (segments.some((segment) => segment === "" || forbidden.test(segment))) return "path";
  return path.startsWith(`${top}/`) ? undefined : "top folder";
};

const foldersOf = (path: string) => {
  const segments = path.split("/");
  return segments.slice(1).map((_, index) => segments.slice(0, index + 1).join("/"));
};

const collide = (members: readonly Member[]) => {
  const files = new Set(members.filter(({ type }) => type === "file").map(({ path }) => path));
  const spelled = new Map<string, string>();
  const isSpelledOnce = (path: string) => {
    const key = path.normalize("NFC").toLowerCase();
    const held = spelled.get(key) ?? path;
    spelled.set(key, held);
    return held === path;
  };
  if (new Set(members.map(({ path }) => path)).size !== members.length) return true;
  return members.some(({ path }) => !isSpelledOnce(path) || foldersOf(path).some((folder) => files.has(folder) || !isSpelledOnce(folder)));
};

export const readTar = (archive: Uint8Array): Read<readonly Member[]> => {
  const members: Member[] = [];
  let top: string | undefined;
  let extension: Extension | undefined;
  let offset = 0;
  while (true) {
    const header = archive.subarray(offset, offset + block);
    if (header.length < block) return refused("end marker");
    if (header.every(isZero)) {
      const second = archive.subarray(offset + block, offset + 2 * block);
      if (second.length < block || !second.every(isZero)) return refused("end marker");
      if (!archive.subarray(offset + 2 * block).every(isZero)) return refused("data after the end");
      break;
    }
    if (!isIntact(header)) return refused("checksum");
    if (Buffer.from(header.subarray(257, 265)).toString("latin1") !== "ustar\u000000") return refused("format");
    const size = octal(header.subarray(124, 136));
    if (size === undefined) return refused("size field");
    const name = terminated(header.subarray(0, 100));
    if (name === undefined) return refused("name field");
    const prefix = prefixOf(header);
    if (prefix === undefined) return refused("prefix field");
    const start = offset + block;
    const bytes = archive.subarray(start, start + size);
    if (bytes.length < size) return refused("truncated");
    offset = start + Math.ceil(size / block) * block;
    const type = String.fromCharCode(header[156] ?? 0);
    if (type === "x") {
      if (size > longestExtension) return refused("extension too large");
      if (extension !== undefined) return refused("extension without a member");
      extension = extensionOf(bytes);
      if (extension === undefined) return refused("extension record");
      continue;
    }
    if (type !== "0" && type !== "\0" && type !== "5") return refused("member type");
    const isDirectory = type === "5";
    if (isDirectory && size !== 0) return refused("directory with a size");
    if (size > longestMember) return refused("member too large");
    const raw = prefix === "" ? name : `${prefix}/${name}`;
    const path = extension?.path ?? raw;
    top ??= raw.split("/", 1)[0] ?? "";
    const refusal = pathRefusal(raw, top, isDirectory) ?? pathRefusal(path, top, isDirectory);
    if (refusal !== undefined) return refused(refusal);
    if (extension?.size !== undefined && Number(extension.size) !== size) return refused("extension size");
    extension = undefined;
    members.push({ path: isDirectory ? path.replace(/\/$/u, "") : path, type: isDirectory ? "directory" : "file", bytes });
  }
  if (extension !== undefined) return refused("extension without a member");
  if (collide(members)) return refused("collision");
  const root = `${top ?? ""}/`;
  return Result.succeed(members.flatMap((member) => (member.path.startsWith(root) ? [{ ...member, path: member.path.slice(root.length) }] : [])));
};
