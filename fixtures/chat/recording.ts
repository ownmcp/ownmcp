import { OfferedStep } from "@ownmcp.dev/bridge-sdk/attempt";
import { ChangeKind, ChatOperation } from "@ownmcp.dev/bridge-sdk/capabilities";
import { BatchSource, BridgeEvent, HealthState } from "@ownmcp.dev/bridge-sdk/connect";
import { HistoryAnswer, More } from "@ownmcp.dev/bridge-sdk/history";
import { ThreadKind } from "@ownmcp.dev/bridge-sdk/identity";
import { Mention } from "@ownmcp.dev/bridge-sdk/message";
import { Posted, PostUpdate, WriteOutcome } from "@ownmcp.dev/bridge-sdk/post";
import { Option, Schema } from "effect";
import type { ChatError } from "effect/chat";
import type { CaseStep } from "./case.ts";
import { Happening } from "./happening.ts";

export const recordingFormat = "ownmcp.recording";

export const recordingVersion = 1;

export const mostItems = 10;

const mostMessages = 50;

const mostUnlisted = 99;

export const mostRows = 200;

const mostTries = 100_000;

const tenthsOfAnHour = 36_000;

interface Codes {
  readonly codes: ReadonlyArray<string>;
}

export interface Fields {
  readonly most?: number;
  readonly fields: Readonly<Record<string, Rule>>;
}

export type Rule = "id" | "kind" | "number" | Codes | Fields;

type Tag = Happening["_tag"];

export type Rules = Readonly<Partial<Record<Tag, Rule>>>;

const codes = (...names: ReadonlyArray<string>): Codes => ({ codes: names });

const fields = (held: Fields["fields"]): Fields => ({ fields: held });

const happened = { occurrence: "id", timestamp: "kind" } as const;

const evidence = codes("event", "lookup", "session");

const content = { text: "kind", mentions: fields({ kind: codes(...Mention.fields.kind.literals), id: "id", start: "number", end: "number", isSelf: "kind" }) } as const;

const attachments = fields({ id: "id", name: "kind", contentType: "kind", size: "number", locator: "kind" });

const person = { id: "id", name: "kind", isBot: "kind", isSelf: "kind" } as const;

const message = fields({
  id: "id",
  thread: "id",
  timestamp: "kind",
  contentState: codes("normal", "expiring", "view_once", "withheld"),
  author: fields(person),
  authorId: "id",
  expiresAt: "kind",
  ...content,
  replyTo: fields({ messageId: "id", authorId: "id", isSelf: "kind" }),
  attachments,
});

export const changeRule = fields({
  _tag: codes(...ChangeKind.literals),
  ...happened,
  message,
  thread: "id",
  messageId: "id",
  authorId: "id",
  userId: "id",
  emoji: "kind",
  content: fields({ ...content, attachments }),
  info: fields({ thread: "id", kind: codes(...ThreadKind.literals), name: "kind", topic: "kind", parent: fields({ kind: codes("space", "thread"), id: "id" }), createdAt: "kind", capabilities: codes(...ChatOperation.literals) }),
  lastMessageAt: "kind",
  keepsStarred: "kind",
  person: fields({ ...person, handle: "kind" }),
  entity: "kind",
  key: "id",
  row: "kind",
  attachments,
});

const coverage = "kind";

export const eventRule = fields({
  _tag: codes("HistoryDone", "SyncGap", "Health", "AliasFound", "PostLinked", "PostUpdated"),
  request: "id",
  more: codes(...More.literals),
  coverage,
  source: codes(...BatchSource.literals),
  thread: "id",
  changeKinds: codes(...ChangeKind.literals),
  range: fields({ from: "kind", to: "kind" }),
  state: codes(...HealthState.literals),
  until: "kind",
  symptom: "kind",
  alias: fields({ kind: codes("thread", "person", "message"), from: "id", to: "id", evidence }),
  posted: fields({ id: "id", thread: "id", timestamp: "kind", authorId: "id", contentState: codes(...Posted.fields.contentState.literals), expiresAt: "kind" }),
  update: fields({ thread: "id", request: "id", messageId: "id", upTo: "kind", state: codes(...PostUpdate.fields.state.literals), recipient: "id", timestamp: "kind" }),
});

export const stepRule = fields({
  _tag: codes("Display", "Input", "Unlock", "Browser", "OAuth"),
  code: fields({ qr: "kind", text: "kind" }),
  fields: fields({ name: "kind", label: "kind", secret: "kind" }),
  refused: "kind",
  address: "kind",
  scheme: "kind",
  place: "kind",
  open: "kind",
  expiresAt: "kind",
});

export const reasons = ["RateLimited", "Unsupported", "Transport", "PlatformUnavailable", "NoAdapter", "Unauthenticated", "Forbidden", "NotFound", "TooLarge", "InvalidRequest", "InvalidResponse", "Unknown"] as const satisfies ReadonlyArray<ChatError.ChatErrorReason["_tag"]>;

const reason = fields({ _tag: codes(...reasons), retry: codes("retry", "uncertain", "denied"), retryAfter: "kind", detail: "kind", subject: "kind", capability: "kind" });

export const answerRule = fields({ _tag: codes("Page", "Pending", "Submitted", "Rejected", "Unknown"), request: "id", rows: { ...message, most: mostMessages }, reached: "kind", more: codes(...More.literals), coverage, reason, reference: "kind" });

const told = { TokenEnds: { answer: codes(...Happening.cases.TokenEnds.fields.answer.literals) } } as const;

const ruleOf = (rules: Rules, tag: Tag): Rule => {
  const rule = rules[tag] ?? "kind";
  return tag === "TokenEnds" ? fields({ ...(typeof rule === "object" && "fields" in rule ? rule.fields : {}), ...told.TokenEnds }) : rule;
};

const kinds: ReadonlySet<unknown> = new Set(["null", "empty", "text", "zero", "number", "bytes", "list", "object", "other"]);

const isBytes = (value: unknown) => ArrayBuffer.isView(value) || value instanceof ArrayBuffer;

const kindOf = (value: unknown): string | boolean => {
  if (value === null) return "null";
  if (isBytes(value)) return "bytes";
  switch (typeof value) {
    case "boolean":
      return value;
    case "string":
      return value === "" ? "empty" : "text";
    case "number":
    case "bigint":
      return Number(value) === 0 ? "zero" : "number";
    case "object":
      return Array.isArray(value) ? "list" : "object";
    default:
      return "other";
  }
};

const numberOf = (value: unknown) => (typeof value === "string" && /^\d+$/u.test(value) ? kindOf(BigInt(value)) : kindOf(value));

const isPlain = (value: unknown): value is string | number | bigint => typeof value === "string" || typeof value === "number" || typeof value === "bigint";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value) && !isBytes(value);

const idIn = (value: unknown) => (isRecord(value) && Object.hasOwn(value, "id") ? value["id"] : value);

type IdOf = (id: string) => string;

const numbering = (known = new Map<string, number>()): IdOf => {
  return (id) => {
    const place = known.get(id) ?? known.size + 1;
    known.set(id, place);
    return `id ${place}`;
  };
};

const itemOf = (rule: Rule, value: unknown, idOf: IdOf): Schema.Json => {
  if (Array.isArray(value)) return "list";
  if (rule === "kind") return kindOf(value);
  if (rule === "number") return numberOf(value);
  if (rule === "id") {
    const id = idIn(value);
    return isPlain(id) && id !== "" ? idOf(String(id)) : kindOf(id);
  }
  if ("codes" in rule) return isPlain(value) ? (rule.codes.find((code) => code === String(value)) ?? "unlisted") : kindOf(value);
  if (!isRecord(value)) return kindOf(value);
  const known = Object.entries(rule.fields).flatMap(([name, held]) => (Object.hasOwn(value, name) && value[name] !== undefined ? [[name, cleaned(held, value[name], idOf)] as const] : []));
  const others = Object.keys(value).filter((name) => !Object.hasOwn(rule.fields, name));
  const named = others.filter((name) => !/^\d+$/u.test(name));
  const isIndexed = named.length < others.length;
  if (isIndexed && known.length === 0) return "object";
  const unlisted = named.length + (isIndexed ? 1 : 0);
  return Object.fromEntries([...known, ...(unlisted === 0 ? [] : [["unlisted", Math.min(unlisted, mostUnlisted)] as const])]);
};

const mostOf = (rule: Rule) => (typeof rule === "object" && "fields" in rule ? (rule.most ?? mostItems) : mostItems);

export const cleaned = (rule: Rule, value: unknown, idOf: IdOf = numbering()): Schema.Json => {
  if (!Array.isArray(value)) return itemOf(rule, value, idOf);
  const most = mostOf(rule);
  return [...Array.from({ length: Math.min(value.length, most) }, (_, index) => itemOf(rule, value[index], idOf)), ...(value.length > most ? ["more"] : [])];
};

const At = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: tenthsOfAnHour }));

const Library = Schema.Struct({ name: Schema.NonEmptyString, version: Schema.NonEmptyString });

export type Library = typeof Library.Type;

const Service = Schema.Literals(Object.keys(Happening.cases) as ReadonlyArray<Tag>);

const Row = Schema.Union([
  Schema.Struct({ at: At, service: Service, saw: Schema.Json }),
  Schema.Struct({ at: At, event: Schema.Json }),
  Schema.Struct({ at: At, change: Schema.Json, source: BatchSource, request: Schema.optionalKey(Schema.Json), repeatable: Schema.optionalKey(Schema.Literal(true)) }),
  Schema.Struct({ at: At, step: Schema.Json }),
  Schema.Struct({ at: At, answer: Schema.Json }),
  Schema.Struct({ at: At, cut: Schema.Literal(true) }),
]);

type Row = typeof Row.Type;

type Seen = Row extends infer One ? (One extends Row ? Omit<One, "at"> : never) : never;

export const Recording = Schema.Struct({
  format: Schema.Literal(recordingFormat),
  version: Schema.Literal(recordingVersion),
  platform: Schema.NonEmptyString,
  library: Library,
  cases: Schema.Record(Schema.String, Schema.NonEmptyArray(Row)),
}).annotate({ identifier: "Recording" });

export type Recording = typeof Recording.Type;

const textOf = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const changeSeen = (held: { readonly change: unknown; readonly source: BatchSource; readonly request?: string | undefined; readonly isRepeatable: boolean }, idOf: IdOf): Seen => ({
  change: cleaned(changeRule, held.change, idOf),
  source: held.source,
  ...(held.request === undefined ? {} : { request: cleaned("id", held.request, idOf) }),
  ...(held.isRepeatable ? { repeatable: true as const } : {}),
});

const encoded = <A, I>(schema: Schema.Codec<A, I>, value: A): I => Option.getOrThrow(Schema.encodeOption(schema)(value));

const eventSeen = (event: BridgeEvent, idOf: IdOf): ReadonlyArray<Seen> => {
  const held = encoded(BridgeEvent, event);
  if (held._tag !== "Batch") return [{ event: cleaned(eventRule, held, idOf) }];
  return held.changes.map((change) => changeSeen({ change, source: held.source, request: held.request, isRepeatable: held.checkpoint !== undefined }, idOf));
};

const Answer = Schema.Union([HistoryAnswer, WriteOutcome]);

const isNoted = (note: () => void) => {
  try {
    note();
    return true;
  } catch {
    return false;
  }
};

export const openRecording = ({ platform, library: { name, version }, rules, now }: { readonly platform: string; readonly library: Library; readonly rules: Rules; readonly now: () => number }) => {
  const cases = new Map<string, Array<Row>>();
  return {
    begin: (id: string) => {
      const known = new Map<string, number>();
      const [idOf, from, rows] = [numbering(known), now(), [] as Array<Row>];
      cases.set(id, rows);
      const note = (seenIn: () => ReadonlyArray<Seen>) => {
        const before = known.size;
        const isDone = isNoted(() => {
          const at = Math.min(tenthsOfAnHour, Math.max(rows.at(-1)?.at ?? 0, Math.round((now() - from) / 100)));
          for (const seen of seenIn()) {
            if (rows.length > mostRows) return;
            rows.push(rows.length === mostRows ? { at, cut: true } : { at, ...seen });
          }
        });
        if (isDone) return;
        for (const id of [...known.keys()].slice(before)) known.delete(id);
        throw new Error("The recording cannot hold a value that the library or the bridge gave.");
      };
      return {
        service: (service: Tag, seen: unknown) => note(() => [{ service, saw: cleaned(ruleOf(rules, service), seen, idOf) }]),
        event: (event: BridgeEvent) => note(() => eventSeen(event, idOf)),
        step: (step: OfferedStep) => note(() => [{ step: cleaned(stepRule, encoded(OfferedStep, step), idOf) }]),
        answer: (answer: typeof Answer.Type) => note(() => [{ answer: cleaned(answerRule, encoded(Answer, answer), idOf) }]),
      };
    },
    text: () => textOf({ format: recordingFormat, version: recordingVersion, platform, library: { name, version }, cases: Object.fromEntries([...cases].filter(([, rows]) => rows.length > 0)) }),
  };
};

const placeOf = (id: unknown) => (typeof id === "string" ? Number(/^id ([1-9]\d{0,5})$/u.exec(id)?.[1] ?? 0) : 0);

type Visit = (place: number) => boolean;

const fitsItem = (rule: Rule, value: Schema.Json, visit: Visit): boolean => {
  if (isRecord(value)) {
    if (typeof rule === "string" || "codes" in rule) return false;
    return Object.entries(value).every(([name, held]) => {
      if (name === "unlisted") return typeof held === "number" && Number.isInteger(held) && held >= 1 && held <= mostUnlisted;
      const part = Object.hasOwn(rule.fields, name) ? rule.fields[name] : undefined;
      return part !== undefined && fits(part, held, visit);
    });
  }
  if (typeof value === "boolean" || (typeof value === "string" && kinds.has(value))) return true;
  if (rule === "id") return placeOf(value) > 0 && visit(placeOf(value));
  return typeof rule === "object" && "codes" in rule && typeof value === "string" && (value === "unlisted" || rule.codes.includes(value));
};

const fits = (rule: Rule, value: Schema.Json, visit: Visit): boolean => {
  if (!Array.isArray(value)) return fitsItem(rule, value, visit);
  const most = mostOf(rule);
  const held = value.length === most + 1 && value.at(-1) === "more" ? value.slice(0, most) : value;
  return held.length <= most && held.every((item) => !Array.isArray(item) && fitsItem(rule, item, visit));
};

const partsOf = (row: Row, rules: Rules): ReadonlyArray<readonly [Rule, Schema.Json]> => {
  if ("cut" in row) return [];
  if ("service" in row) return [[ruleOf(rules, row.service), row.saw]];
  if ("event" in row) return [[eventRule, row.event]];
  if ("step" in row) return [[stepRule, row.step]];
  if ("answer" in row) return [[answerRule, row.answer]];
  return [[changeRule, row.change], ...(row.request === undefined ? [] : [["id", row.request] as const])];
};

const rowProblems = (rows: ReadonlyArray<Row>, rules: Rules): ReadonlyArray<string> => {
  let reached = 0;
  const visit: Visit = (place) => {
    if (place > reached + 1) return false;
    reached = Math.max(reached, place);
    return true;
  };
  return rows.flatMap((row, index) => [
    ...(partsOf(row, rules).every(([rule, value]) => fits(rule, value, visit)) ? [] : [`row ${index + 1} holds a word outside of the closed list`]),
    ...(row.at >= (rows[index - 1]?.at ?? 0) ? [] : [`row ${index + 1} is earlier than the row before it`]),
    ...("cut" in row === (index === mostRows) ? [] : [`a recording has ${mostRows} rows for a case, and is cut after them`]),
  ]);
};

const decode = Schema.decodeUnknownOption(Recording, { onExcessProperty: "error" });

const parsed = Option.liftThrowable((text: string): unknown => JSON.parse(text));

export interface Opened {
  readonly recording?: Recording;
  readonly problems: ReadonlyArray<string>;
}

export const openedRecording = (text: string, { platform, library, rules, cases }: { readonly platform: string; readonly library: Library; readonly rules: Rules; readonly cases: ReadonlySet<string> }): Opened => {
  const value = Option.getOrUndefined(parsed(text));
  const recording = Option.getOrUndefined(decode(value));
  if (recording === undefined) return { problems: ["the file has another form than a recording"] };
  const problems = [
    ...(textOf(value) === text ? [] : ["the file has another text than the recorder writes"]),
    ...(recording.platform === platform ? [] : ["the file is of another platform"]),
    ...(recording.library.name === library.name && recording.library.version === library.version ? [] : ["the file is of another library version"]),
    ...Object.entries(recording.cases).flatMap(([name, rows]) => (cases.has(name) ? rowProblems(rows, rules).map((problem) => `${name}: ${problem}`) : ["a case has a name that the platform does not have"])),
  ];
  return { recording, problems };
};

type Renaming = ReadonlyMap<string, string>;

const renamed = (expected: string, seen: string, known: Renaming): Renaming | undefined => {
  const held = known.get(expected);
  if (held !== undefined) return held === seen ? known : undefined;
  return [...known.values()].includes(seen) ? undefined : new Map([...known, [expected, seen]]);
};

const numbers: ReadonlySet<unknown> = new Set(["zero", "number"]);

const given: ReadonlySet<unknown> = new Set(["text", "object"]);

const open: ReadonlySet<string> = new Set([".at", ".repeatable", "change.occurrence", "change.authorId", "change.timestamp", "change.emoji", "event.symptom", "event.coverage", "message.authorId", "rows.authorId", "author.name", "author.isBot", "info.createdAt", "attachments.id", "attachments.locator", "info.capabilities", "step.place", "fields.label", "answer.more", "answer.coverage", "answer.reference", "reason.retryAfter", "reason.detail"]);

const mayHoldMore: ReadonlySet<string> = new Set(["rows", "changeKinds", "capabilities"]);

const listMatched = (expected: ReadonlyArray<Schema.Json>, seen: ReadonlyArray<Schema.Json>, known: Renaming, within: string): Renaming | undefined => {
  const [first, ...others] = expected;
  if (first === undefined) return known;
  for (const [index, item] of seen.entries()) {
    const found = matched(first, item, known, within);
    const all = found === undefined ? undefined : listMatched(others, seen.slice(index + 1), found, within);
    if (all !== undefined) return all;
  }
  return undefined;
};

const recordMatched = (expected: Readonly<Record<string, unknown>>, seen: Readonly<Record<string, unknown>>, known: Renaming, within: string): Renaming | undefined => {
  if (Object.keys(seen).some((name) => !Object.hasOwn(expected, name) && !open.has(`${within}.${name}`))) return undefined;
  return Object.entries(expected).reduce<Renaming | undefined>((held, [name, part]) => (held === undefined ? undefined : matched(part as Schema.Json, seen[name] as Schema.Json | undefined, held, name)), known);
};

const matched = (expected: Schema.Json, seen: Schema.Json | undefined, known: Renaming, within = ""): Renaming | undefined => {
  if (Array.isArray(expected)) return Array.isArray(seen) && (expected.length === seen.length || (expected.length > 0 && mayHoldMore.has(within))) ? listMatched(expected, seen, known, within) : undefined;
  if (isRecord(expected)) return isRecord(seen) ? recordMatched(expected, seen, known, within) : undefined;
  if (placeOf(expected) > 0) return placeOf(seen) > 0 ? renamed(String(expected), String(seen), known) : undefined;
  const isHeld = expected === seen || (numbers.has(expected) && numbers.has(seen)) || (expected === true && given.has(seen));
  return isHeld ? known : undefined;
};

const withoutFileIds = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutFileIds);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([name, part]) => [name, name === "attachments" && Array.isArray(part) ? part.map((file) => (isRecord(file) ? Object.fromEntries(Object.entries(file).filter(([key]) => key !== "id")) : file)) : withoutFileIds(part)]));
};

const expectedRow = (step: CaseStep, idOf: IdOf): Seen | undefined => {
  if ("event" in step) return { event: cleaned(eventRule, step.event, idOf) };
  if ("step" in step) return { step: cleaned(stepRule, step.step, idOf) };
  if ("change" in step) return changeSeen({ change: withoutFileIds(step.change), source: step.source, request: step.request, isRepeatable: step.repeatable === true }, idOf);
  return "answer" in step && isRecord(step.answer) && Object.hasOwn(step.answer, "_tag") ? { answer: cleaned(answerRule, withoutFileIds(step.answer), idOf) } : undefined;
};

const isAlias = (row: Seen) => "event" in row && isRecord(row.event) && row.event["_tag"] === "AliasFound";

const ofReaction = (row: Row | undefined, tag: string) => {
  if (row === undefined || !("change" in row) || !isRecord(row.change) || row.change["_tag"] !== tag) return undefined;
  const { thread, messageId, userId } = row.change;
  return JSON.stringify([thread, messageId, userId]);
};

const isReplaced = (row: Row, next: Row | undefined) => {
  const removed = ofReaction(row, "ReactionRemoved");
  return removed !== undefined && removed === ofReaction(next, "ReactionAdded");
};

const nameOf = (tag: Tag, held: unknown) => (tag === "TokenEnds" && isRecord(held) ? `${tag} with the answer ${String(held["answer"])}` : tag);

const serviceLacks = (rows: ReadonlyArray<Row>, services: ReadonlyArray<Happening>): ReadonlyArray<string> => {
  const shown = rows.flatMap((row) => ("service" in row && (Array.isArray(row.saw) || isRecord(row.saw)) ? [row] : []));
  const seen = shown.map(({ service, saw }) => nameOf(service, saw));
  const wanted = services.map((service) => nameOf(service._tag, service));
  const renewals = services.filter(({ _tag }) => _tag === "TokenEnds").length;
  return [
    ...[...new Set(wanted)].filter((name) => seen.filter((held) => held === name).length < wanted.filter((held) => held === name).length).map((name) => `the recording does not show each ${name} of the service`),
    ...(renewals > 0 && rows.filter((row) => "service" in row && row.service === "TokenEnds").length > renewals ? ["the recording has more renewals than the case"] : []),
  ];
};

export const lackingIn = (rows: ReadonlyArray<Row>, { steps }: { readonly steps: ReadonlyArray<CaseStep> }): ReadonlyArray<string> => {
  const services = steps.flatMap((step) => ("service" in step ? [step.service] : []));
  const idOf = numbering();
  const wanted = steps.flatMap((step, index) => {
    const row = expectedRow(step, idOf);
    return row === undefined ? [] : [{ row, step: index + 1 }];
  });
  const seen = rows.filter((row, index) => !isReplaced(row, rows[index + 1]));
  let [tries, furthest] = [0, 0];
  const isFound = (place: number, from: { readonly event: number; readonly answer: number }, known: Renaming): boolean => {
    furthest = Math.max(furthest, place);
    const next = wanted[place];
    if (next === undefined) return true;
    const order = "answer" in next.row ? "answer" : "event";
    const isAnywhere = isAlias(next.row);
    return seen.some((row, index) => {
      if (tries > mostTries || (!isAnywhere && index < from[order])) return false;
      tries += 1;
      const found = matched(next.row as Schema.Json, row as Schema.Json, known);
      return found !== undefined && isFound(place + 1, isAnywhere ? from : { ...from, [order]: index + 1 }, found);
    });
  };
  const isComplete = isFound(0, { event: 0, answer: 0 }, new Map());
  const why = tries > mostTries ? "has too many similar rows to find" : "has no row for";
  return [
    ...serviceLacks(rows, services),
    ...(isComplete ? [] : [`the recording ${why} step ${wanted[furthest]?.step}`]),
    ...(!isComplete && rows.some((row) => "cut" in row) ? [`the recording is cut after ${mostRows} rows`] : []),
  ];
};
