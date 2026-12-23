import { Schema } from "effect";
import type { Rule, Signal } from "./compare.ts";
import { PageFailed } from "./servers.ts";

const Extension = Schema.Record(Schema.String, Schema.Json);

const Frame = Schema.Struct({
  frame_type: Schema.String,
  headers: Schema.optionalKey(Schema.Array(Schema.String)),
  settings: Schema.optionalKey(Schema.Array(Schema.String)),
  increment: Schema.optionalKey(Schema.Number),
  priority: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
});

export const Capture = Schema.Struct({
  http_version: Schema.String,
  method: Schema.String,
  tls: Schema.Struct({ ja4_r: Schema.String, ciphers: Schema.Array(Schema.String), extensions: Schema.Array(Extension) }),
  http2: Schema.Struct({ sent_frames: Schema.Array(Frame) }),
});

export type Capture = typeof Capture.Type;

export const requestKinds = ["navigation", "fetch GET", "fetch POST"] as const;

export type RequestKind = (typeof requestKinds)[number];

export const Wire = Schema.Struct({ navigation: Capture, "fetch GET": Capture, "fetch POST": Capture });

export type Wire = typeof Wire.Type;

export type Context = { readonly method: string; readonly headers: Record<string, string>; readonly hasBody: boolean };

export type Judge = (context: Context) => Readonly<Record<string, Schema.Json>>;

const grease = /^(?:TLS_GREASE.*|0x0?a0a|0x([1-9a-f])a\1a)$/i;

const steady = (value: Schema.Json): Schema.Json => {
  if (typeof value === "string") return grease.test(value) ? "GREASE" : value;
  if (Array.isArray(value)) return value.map(steady);
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [grease.test(key) ? "GREASE" : key, steady(inner)]));
  return value;
};

const presharedKey = "0029";

export const withoutResumption = (ja4r: string) => {
  const [prefix, ciphers, extensions, ...rest] = ja4r.split("_");
  if (prefix === undefined || ciphers === undefined || extensions === undefined) return ja4r;
  const listed = extensions.split(",");
  if (!listed.includes(presharedKey)) return ja4r;
  const count = String(Number(prefix.slice(6, 8)) - 1).padStart(2, "0");
  return [`${prefix.slice(0, 6)}${count}${prefix.slice(8)}`, ciphers, listed.filter((id) => id !== presharedKey).join(","), ...rest].join("_");
};

const nameOf = (extension: typeof Extension.Type) => (typeof extension["name"] === "string" ? extension["name"] : "unnamed");

const isResumption = (name: string) => name.startsWith("pre_shared_key");

const randomFields = new Set(["name", "enc", "config_id", "payload_length"]);

const bodyOf = (extension: typeof Extension.Type): Schema.Json => {
  const { shared_keys: shared, ...rest } = extension;
  const fields = Object.fromEntries(Object.entries(rest).filter(([field]) => !randomFields.has(field)));
  return steady(Array.isArray(shared) ? { ...fields, shared_keys: shared.flatMap((entry) => (typeof entry === "object" && entry !== null ? Object.keys(entry) : [])) } : fields);
};

const headersOf = (capture: Capture) =>
  (capture.http2.sent_frames.findLast(({ frame_type }) => frame_type === "HEADERS")?.headers ?? []).map((line) => {
    const at = line.indexOf(": ", 1);
    return [line.slice(0, at), line.slice(at + 2)] as const;
  });

const isAcknowledgement = ({ frame_type, settings }: typeof Frame.Type) => frame_type === "SETTINGS" && (settings === undefined || settings.length === 0);

const signalsOf = (kind: RequestKind, capture: Capture, judge: Judge): ReadonlyArray<Signal> => {
  const signal = (name: string, value: Schema.Json, rule: Rule = { kind: "exact" }): Signal => ({ layer: "L1", name: `${kind}: ${name}`, value, rule });
  const listed = (name: string, value: Schema.Json): Signal => ({ ...signal(name, value), absence: "measured" });
  const { tls, http2 } = capture;
  const names = tls.extensions.map(nameOf);
  const kept = tls.extensions.filter((extension) => !isResumption(nameOf(extension)));
  const frames = http2.sent_frames.filter((frame) => !isAcknowledgement(frame));
  const lines = headersOf(capture);
  const headers = lines.filter(([name]) => !name.startsWith(":"));
  const context = { method: capture.method, headers: Object.fromEntries(headers), hasBody: capture.method === "POST" };
  return [
    signal("TLS session", names.some(isResumption) ? "resumed" : "fresh", { kind: "observed", reason: "Chrome resumes a TLS session in some runs and starts a fresh one in others" }),
    signal("HTTP version", capture.http_version),
    signal("JA4_r", withoutResumption(tls.ja4_r)),
    signal("ciphers", steady(tls.ciphers)),
    signal("TLS extensions", kept.map((extension) => steady(nameOf(extension))).map(String).toSorted()),
    ...kept.filter((extension) => !grease.test(nameOf(extension))).map((extension) => listed(`TLS extension ${nameOf(extension)}`, bodyOf(extension))),
    signal("HTTP/2 frames", frames.map(({ frame_type }) => frame_type)),
    signal("HTTP/2 settings", frames.flatMap(({ settings }) => settings ?? [])),
    signal("HTTP/2 window update", frames.flatMap(({ increment }) => (increment === undefined ? [] : [increment]))),
    signal("HTTP/2 stream priority", frames.flatMap(({ priority }) => (priority === undefined ? [] : [priority]))),
    signal("pseudo-header order", lines.flatMap(([name]) => (name.startsWith(":") ? [name] : []))),
    signal("header order", headers.map(([name]) => name), { kind: "commonOrder" }),
    ...headers.map(([name, value]) => listed(`header ${name}`, value)),
    ...Object.entries(judge(context)).map(([name, value]) => signal(`RQ4 ${name}`, value)),
  ];
};

export const wireSignals = (wire: Wire, judge: Judge) => requestKinds.flatMap((kind) => signalsOf(kind, wire[kind], judge));

const reloadedAfterError = ({ navigation }: Wire) => headersOf(navigation).some(([name, value]) => name === "cache-control" && value === "max-age=0");

const loads = 3;

export const firstLoad = async <A extends { readonly wire: Wire }>(load: () => Promise<A>): Promise<{ readonly loaded: A; readonly repeated: ReadonlyArray<string> }> => {
  const repeated: Array<string> = [];
  for (;;) {
    const last = repeated.length === loads - 1;
    const loaded = await load().catch((error: unknown) => {
      if (last || !(error instanceof PageFailed)) throw error;
      repeated.push(error.message);
      return undefined;
    });
    if (loaded === undefined) continue;
    if (last || !reloadedAfterError(loaded.wire)) return { loaded, repeated };
    repeated.push("Chrome reloaded the page");
  }
};

const editFrames = (capture: Capture, edit: (frame: typeof Frame.Type) => typeof Frame.Type): Capture => ({ ...capture, http2: { sent_frames: capture.http2.sent_frames.map(edit) } });

export const withHeader = (wire: Wire, kind: RequestKind, header: string, value: string): Wire => ({
  ...wire,
  [kind]: editFrames(wire[kind], (frame) => (frame.headers === undefined ? frame : { ...frame, headers: [...frame.headers.filter((line) => !line.startsWith(`${header}: `)), `${header}: ${value}`] })),
});

export const changedValues: Readonly<Record<string, (wire: Wire) => Wire>> = {
  "L1 navigation: HTTP/2 settings": (wire) => ({ ...wire, navigation: editFrames(wire.navigation, (frame) => (frame.settings === undefined || frame.settings.length === 0 ? frame : { ...frame, settings: frame.settings.slice(1) })) }),
  "L1 fetch GET: HTTP/2 stream priority": (wire) => ({ ...wire, "fetch GET": editFrames(wire["fetch GET"], (frame) => (frame.priority === undefined ? frame : { ...frame, priority: { ...frame.priority, weight: 1 } })) }),
  "L1 fetch POST: header content-type": (wire) => withHeader(wire, "fetch POST", "content-type", "text/plain"),
  "L1 navigation: TLS extensions": (wire) => ({
    ...wire,
    navigation: { ...wire.navigation, tls: { ...wire.navigation.tls, extensions: wire.navigation.tls.extensions.filter((extension) => !nameOf(extension).startsWith("compress_certificate")) } },
  }),
};
