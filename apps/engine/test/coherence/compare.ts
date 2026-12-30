import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIPv4, isIPv6 } from "node:net";
import path from "node:path";
import { establish, memoryCustodian, redact } from "@ownmcp.dev/core/redact";
import { Effect, Schema } from "effect";

export type Layer = "L1" | "L2";

export type Rule = { readonly kind: "exact" } | { readonly kind: "within"; readonly distance: number } | { readonly kind: "ordinary"; readonly values: ReadonlyArray<Schema.Json> } | { readonly kind: "commonOrder" } | { readonly kind: "observed"; readonly reason: string };

export type Signal = { readonly layer: Layer; readonly name: string; readonly value: Schema.Json; readonly rule: Rule; readonly absence?: "measured" };

type Compared = { readonly layer: Layer; readonly signal: string };

export type Row = Compared &
  (
    | { readonly outcome: "equal" }
    | { readonly outcome: "differs"; readonly reference: Schema.Json; readonly subject: Schema.Json }
    | { readonly outcome: "missing"; readonly from: "reference" | "subject"; readonly value: Schema.Json }
    | { readonly outcome: "not compared"; readonly reason: string }
  );

const isList = (value: Schema.Json): value is ReadonlyArray<Schema.Json> => Array.isArray(value);

const canonical = (value: Schema.Json): string =>
  JSON.stringify(value, (_, inner) => (typeof inner === "object" && inner !== null && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).toSorted(([left], [right]) => (left < right ? -1 : 1))) : inner));

const holds = (rule: Rule, reference: Schema.Json, subject: Schema.Json) => {
  if (rule.kind === "within" && typeof reference === "number" && typeof subject === "number") return Math.abs(reference - subject) <= rule.distance;
  if (rule.kind === "ordinary") return [reference, subject].every((shown) => rule.values.some((value) => canonical(value) === canonical(shown)));
  if (rule.kind === "commonOrder" && isList(reference) && isList(subject)) {
    return canonical(reference.filter((entry) => subject.includes(entry))) === canonical(subject.filter((entry) => reference.includes(entry)));
  }
  return canonical(reference) === canonical(subject);
};

export const compare = (reference: ReadonlyArray<Signal>, subject: ReadonlyArray<Signal>): ReadonlyArray<Row> => {
  const keyOf = ({ layer, name }: Signal) => `${layer} ${name}`;
  const [left, right] = [reference, subject].map((signals) => new Map(signals.map((signal) => [keyOf(signal), signal])));
  if (left === undefined || right === undefined) return [];
  return [...new Map([...left, ...right]).entries()].map(([key, { layer, name, rule, absence, value }]): Row => {
    const [expected, found] = [left, right].map((side) => side.get(key) ?? (absence === "measured" ? { value: null } : undefined));
    if (expected === undefined || found === undefined) return { layer, signal: name, outcome: "missing", from: expected === undefined ? "reference" : "subject", value };
    if (rule.kind === "observed") return { layer, signal: name, outcome: "not compared", reason: rule.reason };
    return holds(rule, expected.value, found.value) ? { layer, signal: name, outcome: "equal" } : { layer, signal: name, outcome: "differs", reference: expected.value, subject: found.value };
  });
};

export const nameOf = (row: Row): ReadonlyArray<string> => {
  if (row.outcome === "missing") return [`${row.layer} ${row.signal} (missing from the ${row.from})`];
  return row.outcome === "differs" ? [`${row.layer} ${row.signal}`] : [];
};

export const differing = (rows: ReadonlyArray<Row>) => rows.flatMap(nameOf).toSorted();

const addressLike = /[0-9A-Fa-f:.]*[0-9A-Fa-f][0-9A-Fa-f:.]*/g;

const hostLike = /(?<![\w.-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?![\w-])/gi;

const isAddress = (text: string) => {
  const bare = text.replace(/^\.+|\.+$/g, "");
  const [host = ""] = bare.split(":");
  return [bare, host].some((candidate) => isIPv4(candidate) && !candidate.endsWith(".0.0.0")) || (isIPv6(bare) && bare.replaceAll(":", "") !== "");
};

const foundIn = (text: string) => [...text.matchAll(addressLike)].map(([match]) => match).filter(isAddress).concat([...text.matchAll(hostLike)].map(([match]) => match));

const marker = (text: string) => `<redacted ${text.length}>`;

const mapStrings = (value: Schema.Json, change: (text: string) => string): Schema.Json => {
  if (typeof value === "string") return change(value);
  if (isList(value)) return value.map((entry) => mapStrings(entry, change));
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, mapStrings(inner, change)]));
  return value;
};

export type Redaction = (signal: string, value: Schema.Json) => Schema.Json;

const withoutAddresses = (value: Schema.Json) => mapStrings(value, (text) => foundIn(text).toSorted((left, right) => right.length - left.length).reduce((held, found) => held.replaceAll(found, marker(found)), text));

const holder = "signals";

const withoutCredentials = (name: string, value: Schema.Json) =>
  Effect.runSync(
    Effect.gen(function* () {
      const comparison = yield* establish([holder], [memoryCustodian(holder, [])]);
      if (comparison._tag === "Unavailable") return yield* Effect.die(new Error("The redaction has no comparison."));
      return yield* redact({ name, value }, comparison, []);
    }),
  );

const Stored = Schema.Struct({ value: Schema.Json });

export const redacted: Redaction = (signal, value) => withoutAddresses(Schema.decodeUnknownSync(Stored)(withoutCredentials(signal.replace(/^.*\bheader /u, ""), value)).value);

export const redactRows = (rows: ReadonlyArray<Row>, redaction: Redaction = redacted) =>
  rows.map((row): Row => {
    if (row.outcome === "missing") return { ...row, value: redaction(row.signal, row.value) };
    return row.outcome === "differs" ? { ...row, reference: redaction(row.signal, row.reference), subject: redaction(row.signal, row.subject) } : row;
  });

export type Browser = { readonly name: string; readonly layer: Layer; readonly executable: string; readonly arguments: ReadonlyArray<string> };

const lines = (values: ReadonlyArray<unknown>) => values.map((value) => `${JSON.stringify(value)}\n`).join("");

export const store = (directory: string, name: string, rows: ReadonlyArray<Row>, browsers: ReadonlyArray<Browser>, redaction: Redaction = redacted) => {
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, `${name}.jsonl`), lines(redactRows(rows, redaction).map((row) => ({ run: name, ...row }))));
  writeFileSync(path.join(directory, `${name}.browsers.jsonl`), lines(browsers));
};

const stringsIn = (value: unknown): ReadonlyArray<string> => {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(stringsIn);
};

export const leaksIn = (directory: string, planted: ReadonlyArray<string> = []) =>
  readdirSync(directory)
    .flatMap((name) => {
      const text = readFileSync(path.join(directory, name), "utf8");
      const values = text
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => {
          if (!name.endsWith(".jsonl")) return line.split(" | ").filter((_, cell) => cell !== 1);
          const { reference, subject, value, arguments: started }: { readonly reference?: unknown; readonly subject?: unknown; readonly value?: unknown; readonly arguments?: unknown } = JSON.parse(line);
          return stringsIn([reference, subject, value, started]);
        });
      return [...values.flatMap(foundIn), ...planted.filter((value) => text.includes(value))].map((leak) => ({ file: name, leak }));
    });
