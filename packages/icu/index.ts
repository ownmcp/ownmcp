import { dlopen, FFIType, ptr } from "bun:ffi";
import manifest from "./source-manifest.json";

export const libraryName = (platform: string = process.platform) => (platform === "darwin" ? "libownmcp-icu.dylib" : platform === "win32" ? "ownmcp-icu.dll" : "libownmcp-icu.so");

export const pinned = { icu: "79.1", unicode: "18.0", data: "79.1", dataName: manifest.icu.data.file, dataSha256: manifest.icu.data.sha256 } as const;

const { i32, ptr: pointer } = FFIType;

const bufferOverflow = 15;

export interface Versions {
  readonly icu: string;
  readonly unicode: string;
  readonly data: string;
}

export interface Normalized {
  readonly text: string;
  readonly map: Int32Array;
  readonly fallbacks: number;
}

export interface Icu {
  readonly path: string;
  readonly versions: Versions;
  readonly nfc: (text: string) => Normalized;
  readonly graphemes: (text: string) => Int32Array;
}

export class IcuFailed extends Error {
  constructor(
    readonly operation: string,
    readonly code: number,
  ) {
    super(`${operation} failed with ICU error ${code}`);
  }
}

const symbols = {
  ownmcp_icu_init: { args: [pointer, i32], returns: i32 },
  ownmcp_icu_versions: { args: [pointer], returns: i32 },
  ownmcp_icu_nfc: { args: [pointer, i32, pointer, i32, pointer, i32, pointer, pointer, pointer], returns: i32 },
  ownmcp_icu_graphemes: { args: [pointer, i32, pointer, i32, pointer], returns: i32 },
} as const;

const units = (text: string) => {
  const array = new Uint16Array(Math.max(1, text.length));
  for (let index = 0; index < text.length; index += 1) array[index] = text.charCodeAt(index);
  return array;
};

const textOf = (array: Uint16Array, length: number) => {
  let text = "";
  for (let index = 0; index < length; index += 8192) text += String.fromCharCode(...array.subarray(index, Math.min(length, index + 8192)));
  return text;
};

const versionOf = (bytes: Uint8Array, offset: number) => {
  const parts = Array.from(bytes.subarray(offset, offset + 4));
  while (parts.length > 2 && parts.at(-1) === 0) parts.pop();
  return parts.join(".");
};

const succeeded = (operation: string, code: number) => {
  if (code > 0) throw new IcuFailed(operation, code);
};

export const loadIcu = (library: string, data: Uint8Array): Icu => {
  const native = dlopen(library, symbols).symbols;
  succeeded("init", native.ownmcp_icu_init(ptr(data), data.length));
  const versionBytes = new Uint8Array(12);
  succeeded("versions", native.ownmcp_icu_versions(ptr(versionBytes)));
  const status = new Int32Array(1);
  const mapLength = new Int32Array(1);
  const fallbacks = new Int32Array(1);

  const nfc = (text: string): Normalized => {
    const source = units(text);
    let capacity = text.length + 16;
    let mapCapacity = 2 * text.length + 4;
    for (;;) {
      const target = new Uint16Array(capacity);
      const map = new Int32Array(mapCapacity);
      const written = native.ownmcp_icu_nfc(ptr(source), text.length, ptr(target), capacity, ptr(map), mapCapacity, ptr(mapLength), ptr(fallbacks), ptr(status));
      const code = status[0] ?? 0;
      if (code === bufferOverflow && (written > capacity || (mapLength[0] ?? 0) > mapCapacity)) {
        capacity = Math.max(capacity, written);
        mapCapacity = Math.max(mapCapacity, mapLength[0] ?? 0);
        continue;
      }
      succeeded("nfc", code);
      return { text: textOf(target, written), map: map.slice(0, mapLength[0] ?? 0), fallbacks: fallbacks[0] ?? 0 };
    }
  };

  const graphemes = (text: string): Int32Array => {
    const source = units(text);
    let capacity = text.length + 1;
    for (;;) {
      const out = new Int32Array(capacity);
      const count = native.ownmcp_icu_graphemes(ptr(source), text.length, ptr(out), capacity, ptr(status));
      const code = status[0] ?? 0;
      if (code === bufferOverflow && count > capacity) {
        capacity = count;
        continue;
      }
      succeeded("graphemes", code);
      return out.slice(0, count);
    }
  };

  return {
    path: library,
    versions: { icu: versionOf(versionBytes, 0), unicode: versionOf(versionBytes, 4), data: versionOf(versionBytes, 8) },
    nfc,
    graphemes,
  };
};

export interface Service {
  readonly nfc: (text: string) => Normalized;
  readonly graphemes: (text: string) => Int32Array;
}

export type Range = readonly [start: number, end: number];

const firstPair = (map: Int32Array, reaches: (normalized: number) => boolean) => {
  let low = 0;
  let high = map.length >> 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (reaches(map[middle * 2 + 1] ?? 0)) high = middle;
    else low = middle + 1;
  }
  return low;
};

const segmentStart = (map: Int32Array, normalized: number) => {
  const after = firstPair(map, (value) => value > normalized);
  return after === 0 ? 0 : (map[(after - 1) * 2] ?? 0);
};

const segmentEnd = (map: Int32Array, normalized: number) => {
  const at = firstPair(map, (value) => value >= normalized);
  return at < map.length >> 1 ? (map[at * 2] ?? 0) : (map.at(-2) ?? 0);
};

export const originalRange = (map: Int32Array, [start, end]: Range): Range => [segmentStart(map, start), segmentEnd(map, end)];

export const literalRanges = (service: Service, body: string, query: string, limit = Number.POSITIVE_INFINITY): ReadonlyArray<Range> => {
  const normalizedBody = service.nfc(body);
  const needle = service.nfc(query).text;
  if (needle === "") return [];
  const boundaries = new Set(service.graphemes(normalizedBody.text));
  const ranges: Range[] = [];
  for (let at = normalizedBody.text.indexOf(needle); at !== -1 && ranges.length < limit; at = normalizedBody.text.indexOf(needle, at + 1)) {
    if (boundaries.has(at) && boundaries.has(at + needle.length)) ranges.push(originalRange(normalizedBody.map, [at, at + needle.length]));
  }
  return ranges;
};
