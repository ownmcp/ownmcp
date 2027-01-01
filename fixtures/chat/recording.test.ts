import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { OfferedStep } from "@ownmcp.dev/bridge-sdk/attempt";
import { BridgeEvent } from "@ownmcp.dev/bridge-sdk/connect";
import { HistoryAnswer } from "@ownmcp.dev/bridge-sdk/history";
import { Schema } from "effect";
import { BridgeCases } from "./case.ts";
import { Happening } from "./happening.ts";
import { answerRule, changeRule, cleaned, eventRule, lackingIn, openedRecording, openRecording, type Recording, type Rule, type Rules, stepRule } from "./recording.ts";

const casesFolder = path.join(import.meta.dir, "..", "conformance");

const suites = readdirSync(casesFolder, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map(({ name }) => Schema.decodeUnknownSync(BridgeCases)(JSON.parse(readFileSync(path.join(casesFolder, name, "cases.json"), "utf8"))));

const allCases = suites.flatMap(({ platform, cases }) => cases.map((bridgeCase) => ({ platform, bridgeCase })));

const library = { name: "@invented/library", version: "1.2.3" };

const rules: Rules = {
  MessageSent: { fields: { type: { codes: ["NONE", "IMAGE", "13"] }, from: "id", to: "id", id: "id", text: "kind", createdTime: "number", contentMetadata: { fields: { FILE_NAME: "kind", FILE_SIZE: "number", MENTION: "kind" } }, chunks: "kind" } },
  Receipt: { fields: { chat: "id", reader: "id", upTo: "id" } },
  SignedIn: { fields: { mid: "id", displayName: "kind", keys: "kind" } },
};

const everyRule: Rules = Object.fromEntries(Object.keys(Happening.cases).map((tag) => [tag, { fields: {} }]));

const clock = () => {
  let now = 1_800_000_000_000;
  return { now: () => now, pass: (milliseconds: number) => void (now += milliseconds) };
};

const open = (now: () => number = clock().now) => openRecording({ platform: "LINE", library, rules: { ...everyRule, ...rules }, now });

const marks = {
  name: "Zyxwv Qwertzuiop",
  text: "Meet me behind the greenhouse",
  phone: "4915123456789",
  id: "u0123456789abcdef0123456789abcdef",
  file: "payslip-of-zyxwv.pdf",
  key: "c2VjcmV0LWtleS1vZi16eXh3dg",
  address: "https://files.example/zyxwv?token=qwertzuiop",
  day: "2027-02-03T04:05:06.000Z",
};

const hashed = (text: string) => ["sha256", "sha1", "md5"].map((name) => new Bun.CryptoHasher(name as "sha256").update(text).digest("hex"));

const formsOf = (text: string) => [text, text.toLowerCase(), Buffer.from(text).toString("base64").replaceAll("=", ""), Buffer.from(text).toString("base64url"), Buffer.from(text).toString("hex"), encodeURIComponent(text), ...hashed(text)];

const marked = [...Object.values(marks), ...Object.values(marks).flatMap((mark) => mark.split(/[^A-Za-z0-9]+/u).filter((part) => part.length > 4))];

const leaksIn = (text: string) => marked.filter((mark) => formsOf(mark).some((form) => text.includes(form)));

const plainMarks = Object.values(marks);

class Kept extends Array<unknown> {
  override map<U>(): Array<U> {
    return [...this] as Array<U>;
  }

  override slice() {
    return this;
  }
}

const raws = (mark: string): ReadonlyArray<unknown> => [
  mark,
  [mark, [mark]],
  { [mark]: mark, id: mark, nested: { [mark]: mark } },
  new TextEncoder().encode(mark),
  Number(mark),
  /^\d+$/u.test(mark) ? BigInt(mark) : Symbol(mark),
  () => mark,
  new Map([[mark, mark]]),
  Kept.of(mark),
  new Proxy({ id: mark }, { ownKeys: () => [mark], getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: mark }), get: () => mark }),
  new Error(mark),
  new Date(marks.day),
];

const filled = (rule: Rule, raw: unknown): unknown => {
  if (typeof rule === "string" || "codes" in rule) return raw;
  return { ...Object.fromEntries(Object.entries(rule.fields).map(([name, part]) => [name, filled(part, raw)])), [marks.name]: raw, _raw: raw };
};

const wordsIn = (value: unknown): ReadonlyArray<string> => {
  if (Array.isArray(value)) return value.flatMap(wordsIn);
  if (typeof value === "object" && value !== null) return Object.entries(value).flatMap(([name, part]) => [name, ...wordsIn(part)]);
  return [String(value)];
};

const listedIn = (rule: Rule): ReadonlyArray<string> => {
  if (typeof rule === "string") return [];
  return "codes" in rule ? rule.codes : Object.entries(rule.fields).flatMap(([name, part]) => [name, ...listedIn(part)]);
};

const closed = new Set(["null", "empty", "text", "zero", "number", "bytes", "list", "object", "other", "true", "false", "unlisted", "more"]);

const openWords = (rule: Rule, value: unknown) => {
  const listed = new Set(listedIn(rule));
  return wordsIn(value).filter((word) => !closed.has(word) && !listed.has(word) && !/^id [1-9]\d?$/u.test(word) && !/^[1-9]\d?$/u.test(word));
};

const allRules: ReadonlyArray<readonly [string, Rule]> = [["event", eventRule], ["change", changeRule], ["step", stepRule], ["answer", answerRule], ...Object.entries(rules)];

describe("the cleaner", () => {
  test.each(allRules)("keeps no name, number, text, id, file name, key, address or day in any field of %s", (_, rule) => {
    for (const mark of plainMarks) {
      for (const raw of raws(mark)) {
        const seen = cleaned(rule, filled(rule, raw));
        expect(leaksIn(JSON.stringify(seen))).toEqual([]);
        expect(openWords(rule, seen)).toEqual([]);
      }
    }
  });

  test("gives closed words alone for random values", () => {
    let seed = 7;
    const below = (limit: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % limit;
    };
    const word = () => String.fromCodePoint(...Array.from({ length: 1 + below(12) }, () => 33 + below(0x2000)));
    const names = [...new Set(allRules.flatMap(([, rule]) => listedIn(rule)))];
    const value = (depth: number): unknown => {
      const kind = below(depth === 0 ? 5 : 8);
      if (kind === 0) return word();
      if (kind === 1) return below(1_000_000) - 10;
      if (kind === 2) return [null, undefined, true, "", 0, -0, Number.NaN][below(7)];
      if (kind === 3) return BigInt(below(1_000_000));
      if (kind === 4) return names[below(names.length)];
      if (kind === 5) return Array.from({ length: below(14) }, () => value(depth - 1));
      return Object.fromEntries(Array.from({ length: below(8) }, () => [below(3) === 0 ? word() : (names[below(names.length)] ?? ""), value(depth - 1)]));
    };
    for (let round = 0; round < 4000; round += 1) {
      for (const [, rule] of allRules) expect(openWords(rule, cleaned(rule, value(4)))).toEqual([]);
    }
  });

  test("keeps a code at its own field alone", () => {
    const rule: Rule = { fields: { type: { codes: ["IMAGE"] }, text: "kind" } };
    expect(cleaned(rule, { type: "IMAGE", text: "IMAGE" })).toEqual({ type: "IMAGE", text: "text" });
    expect(cleaned(rule, { type: "Anna", text: "" })).toEqual({ type: "unlisted", text: "empty" });
  });

  test.each([
    ["bytes", Buffer.from(marks.name)],
    ["bytes", new Uint16Array(26)],
    ["bytes", new TextEncoder().encode(marks.name).buffer],
    ["object", { ...Buffer.from(marks.name) }],
    ["object", Object(marks.name)],
    ["object", { ...Buffer.from(marks.name), length: 16 }],
  ])("gives %s without a length, also where the rule has fields", (kind, raw) => {
    expect(cleaned({ fields: { A: "kind" } }, raw)).toBe(kind);
  });

  test("counts numbered fields beside a listed one as one", () => {
    expect(cleaned({ fields: { A: "kind" } }, { A: 1, ...Buffer.from(marks.name) })).toEqual({ A: "number", unlisted: 1 });
  });

  test("knows each part of a message that the contract has", () => {
    const mention = (kind: string) => ({ kind, id: "u1", start: 0, end: 3, isSelf: false });
    const given = { _tag: "MessageCreated", message: { mentions: ["user", "role", "channel", "broadcast"].map(mention), replyTo: { messageId: "m1", authorId: "u1", isSelf: true } } };
    expect(cleaned(changeRule, given)).toEqual({
      _tag: "MessageCreated",
      message: { mentions: ["user", "role", "channel", "broadcast"].map((kind) => ({ kind, id: "id 1", start: "zero", end: "number", isSelf: false })), replyTo: { messageId: "id 2", authorId: "id 1", isSelf: true } },
    });
  });

  test("counts no more than 99 unlisted fields", () => {
    expect(cleaned({ fields: {} }, Object.fromEntries(Array.from({ length: 4915 }, (_, index) => [`n${index}`, 1])))).toEqual({ unlisted: 99 });
  });

  test("counts what the list lacks, and keeps ten items of a list", () => {
    const rule: Rule = { fields: { items: "kind" } };
    expect(cleaned(rule, { items: Array.from({ length: 11 }, () => "a"), Anna: 1, Bo: 2 })).toEqual({ items: [...Array.from({ length: 10 }, () => "text"), "more"], unlisted: 2 });
  });

  test("names every field that a case of a platform expects", () => {
    const expected = allCases.flatMap(({ bridgeCase }) =>
      bridgeCase.steps.flatMap((step) => {
        if ("event" in step) return [cleaned(eventRule, step.event)];
        if ("change" in step) return [cleaned(changeRule, step.change)];
        return "step" in step ? [cleaned(stepRule, step.step)] : [];
      }),
    );
    expect(expected.length).toBeGreaterThan(50);
    expect(expected.filter((held) => wordsIn(held).includes("unlisted"))).toEqual([]);
  });
});

const eventOf = Schema.decodeUnknownSync(BridgeEvent);

const address = (id: string) => ({ platform: "line", account: "line", id });

const message = (id: string, thread: string, author: string) => ({
  _tag: "MessageCreated",
  message: { id, thread: address(thread), timestamp: marks.day, contentState: "normal", author: { id: author, name: marks.name, isSelf: false }, text: marks.text, mentions: [], attachments: [{ id: marks.file, name: marks.file, locator: marks.address }] },
});

const receipt = eventOf({ _tag: "PostUpdated", update: { thread: address(marks.phone), messageId: marks.id, upTo: true, state: "read", recipient: marks.phone, timestamp: marks.day } });

const sitting = () => {
  const { now, pass } = clock();
  const recorder = open(now);
  const held = recorder.begin("receipt-for-all-before");
  pass(1234);
  held.service("Receipt", { chat: marks.phone, reader: marks.phone, upTo: marks.id, [marks.name]: marks.text });
  pass(70);
  held.event(receipt);
  return { recorder, held, pass };
};

describe("the recorder", () => {
  test("writes what the library gave and what the bridge made of it, without what they say", () => {
    const { recorder, held, pass } = sitting();
    pass(100);
    held.event(eventOf({ _tag: "Batch", source: "live", checkpoint: { scope: marks.key, epoch: marks.key, after: null, value: marks.key }, changes: [message(marks.id, marks.phone, marks.name)] }));
    held.event(eventOf({ _tag: "PostLinked", request: marks.id, posted: { id: marks.id, thread: address(marks.phone), timestamp: marks.day, authorId: marks.phone, contentState: "expiring", expiresAt: marks.day } }));
    held.step(OfferedStep.cases.Display.make({ place: { device: "other_device", destination: marks.name, action: marks.name, outcome: marks.name }, code: { qr: marks.address, text: marks.phone }, open: marks.address }));
    held.answer(Schema.decodeUnknownSync(HistoryAnswer)({ _tag: "Page", rows: [], reached: marks.id, more: "no" }));
    expect(leaksIn(recorder.text())).toEqual([]);
    expect(JSON.parse(recorder.text())).toEqual({
      format: "ownmcp.recording",
      version: 1,
      platform: "LINE",
      library,
      cases: {
        "receipt-for-all-before": [
          { at: 12, service: "Receipt", saw: { chat: "id 1", reader: "id 1", upTo: "id 2", unlisted: 1 } },
          { at: 13, event: { _tag: "PostUpdated", update: { thread: "id 1", messageId: "id 2", upTo: true, state: "read", recipient: "id 1", timestamp: "text" } } },
          {
            at: 14,
            change: { _tag: "MessageCreated", message: { id: "id 2", thread: "id 1", timestamp: "text", contentState: "normal", author: { id: "id 3", name: "text", isSelf: false }, text: "text", mentions: [], attachments: [{ id: "id 4", name: "text", locator: "text" }] } },
            source: "live",
            repeatable: true,
          },
          { at: 14, event: { _tag: "PostLinked", request: "id 2", posted: { id: "id 2", thread: "id 1", timestamp: "text", authorId: "id 1", contentState: "expiring", expiresAt: "text" } } },
          { at: 14, step: { _tag: "Display", place: "object", code: { qr: "text", text: "text" }, open: "text" } },
          { at: 14, answer: { _tag: "Page", rows: [], reached: "text", more: "no" } },
        ],
      },
    });
  });

  test.each<[string, (held: ReturnType<ReturnType<typeof open>["begin"]>) => void]>([
    ["an event outside of the contract", (held) => held.event({ _tag: "Health", state: marks.name } as unknown as BridgeEvent)],
    [
      "a field that throws",
      (held) =>
        held.service("Receipt", {
          get chat() {
            throw new Error(marks.name);
          },
        }),
    ],
  ])("names no value in the error for %s", (_, note) => {
    const recorder = open();
    const thrown = (() => {
      try {
        note(recorder.begin("one"));
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    expect(thrown).toEqual(new Error("The recording cannot hold a value that the library or the bridge gave."));
    expect((thrown as Error).cause).toBeUndefined();
  });

  test("goes on after a value that it could not hold, without a gap in the ids", () => {
    const recorder = open();
    const held = recorder.begin("receipt-for-all-before");
    const broken = {
      chat: "lost",
      get reader() {
        throw new Error(marks.name);
      },
    };
    expect(() => held.service("Receipt", broken)).toThrow();
    held.service("Receipt", { chat: "u1" });
    expect(JSON.parse(recorder.text()).cases["receipt-for-all-before"]).toEqual([{ at: 0, service: "Receipt", saw: { chat: "id 1" } }]);
    expect(openedRecording(recorder.text(), known).problems).toEqual([]);
  });

  test("writes the name and the version of the library alone, and leaves out a case without a row", () => {
    const recorder = openRecording({ platform: "LINE", library: { ...library, source: marks.address } as typeof library, rules, now: () => 0 });
    recorder.begin("receipt-for-all-before").service("Receipt", {});
    recorder.begin("another");
    expect(JSON.parse(recorder.text())).toMatchObject({ library, cases: { "receipt-for-all-before": [{ at: 0 }] } });
    expect(openedRecording(recorder.text(), known).problems).toEqual([]);
  });

  test("starts a case again without the rows of the first time", () => {
    const recorder = open();
    recorder.begin("one").service("Receipt", { chat: marks.id });
    recorder.begin("one").service("MessageSent", { type: "IMAGE" });
    expect(JSON.parse(recorder.text()).cases).toEqual({ one: [{ at: 0, service: "MessageSent", saw: { type: "IMAGE" } }] });
  });

  test("shows no time of the clock, if it goes back or a case takes longer than an hour", () => {
    const { now, pass } = clock();
    const recorder = open(now);
    const held = recorder.begin("receipt-for-all-before");
    for (const milliseconds of [2000, -5000, 86_400_000]) {
      pass(milliseconds);
      held.service("Receipt", {});
    }
    expect(JSON.parse(recorder.text()).cases["receipt-for-all-before"].map(({ at }: { readonly at: number }) => at)).toEqual([20, 20, 36_000]);
    expect(openedRecording(recorder.text(), known).problems).toEqual([]);
  });

  test("keeps 200 rows of a case, and says that it was cut", () => {
    const recorder = open();
    const held = recorder.begin("receipt-for-all-before");
    for (let index = 0; index < 300; index += 1) held.service("Receipt", {});
    const rows = JSON.parse(recorder.text()).cases["receipt-for-all-before"];
    expect([rows.length, rows.at(-1)]).toEqual([201, { at: 0, cut: true }]);
    expect(openedRecording(recorder.text(), known).problems).toEqual([]);
    expect(openedRecording(recorder.text().replace('"cut": true', '"service": "Receipt",\n        "saw": {}'), known).problems).toEqual(["receipt-for-all-before: a recording has 200 rows for a case, and is cut after them"]);
  });
});

const known = { platform: "LINE", library, rules, cases: new Set(["receipt-for-all-before"]) };

const changed = (change: (held: string) => string) => openedRecording(change(sitting().recorder.text()), known).problems;

const word = (row: number) => [`receipt-for-all-before: row ${row} holds a word outside of the closed list`];

describe("the check of a recording", () => {
  test("takes what the recorder writes", () => {
    expect(openedRecording(sitting().recorder.text(), known).problems).toEqual([]);
  });

  test.each<[string, string, string, ReadonlyArray<string>]>([
    ["a raw value", '"timestamp": "text"', `"timestamp": "${marks.day}"`, word(2)],
    ["a name in place of a code", '"state": "read"', `"state": "${marks.name}"`, word(2)],
    ["a name as a field name", '"unlisted": 1', '"Anna": "text"', word(1)],
    ["a hash in place of an id", '"upTo": "id 2"', `"upTo": "${hashed(marks.id)[0]}"`, word(1)],
    ["an id out of its turn", '"upTo": "id 2"', '"upTo": "id 4915"', word(1)],
    ["a phone number as a count", '"unlisted": 1', '"unlisted": 4915123456789', word(1)],
    ["a number", '"timestamp": "text"', '"timestamp": 1801627506', word(2)],
    ["a code at another field", '"timestamp": "text"', '"timestamp": "read"', word(2)],
    ["a row before the one above it", '"at": 13', '"at": 3', ["receipt-for-all-before: row 2 is earlier than the row before it"]],
    ["a case of its own", '"receipt-for-all-before"', `"${marks.name}"`, ["a case has a name that the platform does not have"]],
    ["another platform", '"platform": "LINE"', `"platform": "${marks.name}"`, ["the file is of another platform"]],
    ["another library", '"name": "@invented/library"', `"name": "${marks.name}"`, ["the file is of another library version"]],
    ["another version", '"version": "1.2.3"', '"version": "4915123456789"', ["the file is of another library version"]],
    ["a day", '"version": 1,', `"version": 1, "day": "${marks.day}",`, ["the file has another form than a recording"]],
    ["a value behind a second one of the same name", '"upTo": "id 2"', `"upTo": "${marks.name}", "upTo": "id 2"`, ["the file has another text than the recorder writes"]],
    ["a text after its end", '\n}\n', `\n}\n${" ".repeat(3)}`, ["the file has another text than the recorder writes"]],
  ])("refuses %s, and repeats nothing of it", (_, from, to, problems) => {
    expect(sitting().recorder.text()).toContain(from);
    expect(changed((text) => text.replace(from, to))).toEqual([...problems]);
  });
});

type Rows = Recording["cases"][string];

const rowsFor = ({ steps }: (typeof allCases)[number]["bridgeCase"], idOf: (id: string) => string): ReadonlyArray<Rows[number]> =>
  steps.flatMap((step, at): ReadonlyArray<Rows[number]> => {
    if ("service" in step) return [{ at, service: step.service._tag, saw: step.service._tag === "TokenEnds" ? { answer: step.service.answer } : {} }];
    if ("event" in step) return [{ at, event: cleaned(eventRule, step.event, idOf) }];
    if ("step" in step) return [{ at, step: cleaned(stepRule, step.step, idOf) }];
    if ("change" in step) return [{ at, change: cleaned(changeRule, step.change, idOf), source: step.source, ...(step.request === undefined ? {} : { request: idOf(step.request) }), ...(step.repeatable === undefined ? {} : { repeatable: true as const }) }];
    return "answer" in step && typeof step.answer === "object" && step.answer !== null && "_tag" in step.answer ? [{ at, answer: cleaned(answerRule, step.answer, idOf) }] : [];
  });

const numberedFrom = (first: number) => {
  const held: Array<string> = [];
  return (id: string) => {
    if (!held.includes(id)) held.push(id);
    return `id ${held.indexOf(id) + first}`;
  };
};

const oneOf = (platform: string, id: string) => {
  const found = allCases.find((held) => held.platform === platform && held.bridgeCase.id === id);
  if (found === undefined) throw new Error(`${platform} has no case ${id}`);
  return found.bridgeCase;
};

describe("the steps of a case in a recording", () => {
  test("are found for each case of each platform, among other rows and under other ids", () => {
    const other: Rows[number] = { at: 0, event: { _tag: "Health", state: "ready" } };
    expect(allCases.flatMap(({ bridgeCase }) => lackingIn(rowsFor(bridgeCase, numberedFrom(5)).flatMap((row) => [other, row]), bridgeCase))).toEqual([]);
  });

  test("are missed for each case as soon as one row is gone", () => {
    for (const { platform, bridgeCase } of allCases) {
      const rows = rowsFor(bridgeCase, numberedFrom(1));
      for (const index of rows.keys()) expect(`${platform} ${bridgeCase.id} ${index}: ${lackingIn(rows.toSpliced(index, 1), bridgeCase).length > 0}`).toBe(`${platform} ${bridgeCase.id} ${index}: true`);
    }
  });

  test("have the ids of the case, each for one id of the recording", () => {
    const bridgeCase = oneOf("LINE", "receipt-for-all-before");
    const recorded = (recipient: string, messageId = "id 2") => [{ at: 0, service: "Receipt" as const, saw: {} }, { at: 0, event: { _tag: "PostUpdated", update: { thread: "id 1", messageId, upTo: true, state: "read", recipient, timestamp: "text" } } }];
    expect(lackingIn(recorded("id 1"), bridgeCase)).toEqual([]);
    expect(lackingIn(recorded("id 3"), bridgeCase)).toEqual(["the recording has no row for step 2"]);
    expect(lackingIn(recorded("id 1", "id 1"), bridgeCase)).toEqual(["the recording has no row for step 2"]);
  });

  test("are found in a page of messages that the recorder wrote", () => {
    const bridgeCase = oneOf("LINE", "no-key-for-old-messages");
    const recorder = open();
    const held = recorder.begin(bridgeCase.id);
    held.service("HistoryHeld", [{ text: marks.text }]);
    const shown = message(marks.id, marks.phone, marks.phone).message;
    const withheld = (id: string) => ({ id, thread: shown.thread, timestamp: marks.day, contentState: "withheld" });
    const page = (...rows: ReadonlyArray<object>) => Schema.decodeUnknownSync(HistoryAnswer)({ _tag: "Page", rows, reached: marks.id, more: "no" });
    held.answer(page({ ...shown, attachments: [] }, withheld("m2")));
    const opened = () => openedRecording(recorder.text(), { ...known, rules: { ...everyRule, ...rules }, cases: new Set([bridgeCase.id]) });
    const lacks = () => lackingIn(opened().recording?.cases[bridgeCase.id] ?? [], bridgeCase);
    expect(lacks()).toEqual(["the recording has no row for step 3"]);
    const newer = Array.from({ length: 30 }, (_, index) => ({ ...shown, id: `n${index}`, attachments: [] }));
    held.answer(page(...newer, withheld("m2"), withheld("m3"), withheld("m4")));
    expect(lacks()).toEqual([]);
    expect(opened().problems).toEqual([]);
    expect(leaksIn(recorder.text())).toEqual([]);
  });

  test("take a message that the program saw only after the connection was back", () => {
    const bridgeCase = oneOf("LINE", "repeated-after-an-absence");
    const rows = rowsFor(bridgeCase, numberedFrom(1));
    const late = rows.findLastIndex((row) => "service" in row && row.service === "MessageSent");
    const back = rows.findIndex((row) => "service" in row && row.service === "ConnectionBack");
    const moved = rows.toSpliced(late, 1).toSpliced(back, 0, ...rows.slice(late, late + 1));
    expect(lackingIn(moved, bridgeCase)).toEqual([]);
    expect(lackingIn(rows.filter((row) => !("service" in row && row.service === "ConnectionLost")), bridgeCase)).toEqual(["the recording does not show each ConnectionLost of the service"]);
  });

  const given = (platform: string, id: string, note: (held: ReturnType<ReturnType<typeof open>["begin"]>) => void) => {
    const bridgeCase = oneOf(platform, id);
    const recorder = open();
    note(recorder.begin(id));
    const { problems, recording } = openedRecording(recorder.text(), { ...known, rules: everyRule, cases: new Set([id]) });
    expect(problems).toEqual([]);
    return lackingIn(recording?.cases[id] ?? [], bridgeCase);
  };

  const sent = (id: string, chat: string, isOwn: boolean, parts: object = {}) => {
    const { attachments: _, ...shown } = message(id, chat, isOwn ? "me" : chat).message;
    return { _tag: "MessageCreated", message: { ...shown, attachments: [], author: { id: isOwn ? "me" : chat, name: marks.name, isSelf: isOwn }, ...parts } };
  };

  const batch = (source: string, ...changes: ReadonlyArray<object>) => eventOf({ _tag: "Batch", source, changes });

  const pushed = (others: ReadonlyArray<object>) => (held: ReturnType<ReturnType<typeof open>["begin"]>) => {
    held.service("HistoryPushed", {});
    held.event(batch("history", ...others, sent("3", "bo", false), sent("2", "bo", true)));
    held.service("HistoryPushed", {});
    held.event(batch("history", sent("1", "bo", false)));
    held.service("HistoryEnded", {});
    held.event(eventOf({ _tag: "HistoryDone", more: "unknown" }));
  };

  const foreign = (count: number, isOwnToo: boolean) => Array.from({ length: count }, (_, index) => sent(`s${index}`, `shop${index % 5}`, isOwnToo && index % 2 === 1));

  test("are found behind 190 messages of other chats, and not behind a cut", () => {
    expect(given("WhatsApp", "history-in-pushed-parts", pushed(foreign(190, false)))).toEqual([]);
    expect(given("WhatsApp", "history-in-pushed-parts", pushed(foreign(250, false)))).toEqual(["the recording does not show each HistoryPushed of the service", "the recording does not show each HistoryEnded of the service", "the recording has no row for step 3", "the recording is cut after 200 rows"]);
  });

  test("say so if too many rows look alike", () => {
    const rows = Array.from({ length: 200 }, (_, at): Rows[number] => ({ at, change: cleaned(changeRule, sent(`s${at}`, "bo", at % 2 === 1), (id) => `id ${id === "bo" ? 1 : id === "me" ? 2 : Number(id.slice(1)) + 3}`), source: "history" }));
    expect(lackingIn(rows, { steps: oneOf("WhatsApp", "history-in-pushed-parts").steps.filter((step) => !("service" in step)) })).toEqual(["the recording has too many similar rows to find step 4"]);
  });

  test("leave the id of a file to the bridge", () => {
    const file = { id: "m1", name: marks.file, contentType: "text/plain", size: 19, locator: marks.address };
    expect(given("WhatsApp", "file-from-a-named-host", (held) => {
      held.service("FileHeld", {});
      held.service("MessageSent", {});
      held.event(batch("live", sent("m1", "bo", false, { attachments: [file] })));
    })).toEqual([]);
  });

  test.each([
    ["with a field that the case does not have", { lastMessageAt: marks.day, keepsStarred: true }, ["the recording has no row for step 2"]],
    ["with a field that each bridge may add", { occurrence: "o1" }, []],
  ])("are compared whole: a chat that was emptied %s", (_, parts, lacks) => {
    expect(given("WhatsApp", "chat-emptied-without-a-last-message", (held) => {
      held.service("ChatEmptied", {});
      held.event(batch("live", { _tag: "ThreadCleared", thread: address("bo"), timestamp: marks.day, ...parts }));
    })).toEqual([...lacks]);
  });

  test("take two ids of one person at any place of the recording", () => {
    const alias = (kind: string, from: string, to: string) => eventOf({ _tag: "AliasFound", alias: { kind, from, to, evidence: "session" } });
    expect(given("WhatsApp", "own-chat-under-both-ids", (held) => {
      held.service("SameAs", {});
      held.event(alias("person", "hidden", "phone"));
      held.service("SameAs", {});
      held.event(alias("thread", "phone", "hidden"));
      held.service("MessageSent", {});
      held.event(batch("live", sent("m1", "phone", false, { author: { id: "phone", isSelf: true } })));
    })).toEqual([]);
  });

  test.each<[string, (row: Rows[number]) => Rows[number]]>([
    ["another source", (row) => ("change" in row && row.source === "repair" ? { ...row, source: "live" } : row)],
    ["no checkpoint", (row) => ("change" in row ? { at: row.at, change: row.change, source: row.source } : row)],
  ])("are missed with %s", (_, change) => {
    const bridgeCase = oneOf("LINE", "repeated-after-an-absence");
    expect(lackingIn(rowsFor(bridgeCase, numberedFrom(1)).map(change), bridgeCase)).toHaveLength(1);
  });

  test("need an object of the library for each step of the service", () => {
    const bridgeCase = oneOf("LINE", "second-session-replaces");
    const rows = rowsFor(bridgeCase, numberedFrom(1)).map((row) => ("service" in row ? { ...row, saw: "null" } : row));
    expect(lackingIn(rows, bridgeCase)).toEqual(["the recording does not show each SessionEnded of the service"]);
  });

  test("show what became of a renewal, and how many there were", () => {
    const lost = (...answers: ReadonlyArray<object | undefined>) => given("LINE", "token-renewal-without-an-answer", (held) => answers.forEach((answer) => held.service("TokenEnds", answer)));
    expect(lost({ answer: "lost" })).toEqual([]);
    for (const answer of [undefined, {}, { answer: "given" }, { answer: marks.name }]) expect(lost(answer)).toEqual(["the recording does not show each TokenEnds with the answer lost of the service"]);
    for (const second of [{ answer: "given" }, {}, undefined]) expect(lost({ answer: "lost" }, second)).toEqual(["the recording has more renewals than the case"]);
  });

  const reacted = (tag: string, occurrence: string, emoji?: string) => ({ _tag: tag, occurrence, thread: address("bo"), messageId: "m1", userId: "bo", timestamp: marks.day, ...(emoji === undefined ? {} : { emoji }) });

  const reactions = (isTakenBack: boolean) => (held: ReturnType<ReturnType<typeof open>["begin"]>) => {
    const added = (occurrence: string) => {
      held.service("Reacted", {});
      held.event(batch("live", reacted("ReactionRemoved", `replaced ${occurrence}`), reacted("ReactionAdded", occurrence, "x")));
    };
    added("o1");
    held.service("Reacted", {});
    if (isTakenBack) held.event(batch("live", reacted("ReactionRemoved", "o2")));
    added("o3");
  };

  test("find the end of a reaction that reaches the program together with the next one", () => {
    const [removal, addition] = [reacted("ReactionRemoved", "o2"), reacted("ReactionAdded", "o3", "x")];
    expect(given("WhatsApp", "reaction-taken-back-and-repeated", (held) => {
      for (let count = 0; count < 3; count += 1) held.service("Reacted", {});
      held.event(batch("live", reacted("ReactionRemoved", "r1"), reacted("ReactionAdded", "o1", "x")));
      held.event(batch("live", removal, reacted("ReactionRemoved", "r3"), addition));
    })).toEqual([]);
  });

  test.each([
    ["one file and no mention", 1, 0, []],
    ["two files", 2, 0, ["the recording has no row for step 3"]],
    ["one file and a mention", 1, 1, ["the recording has no row for step 3"]],
  ])("hold the files and the mentions of the case alone: a message with %s", (_, files, mentions, lacks) => {
    const parts = { attachments: Array.from({ length: files }, (_each, at) => ({ id: `m${at}`, name: marks.file, contentType: "text/plain", size: 19 })), mentions: Array.from({ length: mentions }, () => ({ kind: "user", id: "bo", start: 0, end: 2, isSelf: false })) };
    expect(given("WhatsApp", "file-from-a-named-host", (held) => {
      held.service("FileHeld", {});
      held.service("MessageSent", {});
      held.event(batch("live", sent("m1", "bo", false, parts)));
    })).toEqual([...lacks]);
  });

  test("hold the same reason for a write that was refused", () => {
    const refusedFor = (tag: string, detail?: string) => ({ _tag: "Rejected", request: "w1", reason: { _tag: tag, ...(detail === undefined ? {} : { detail }) } });
    const lacks = (tag: string) => lackingIn([{ at: 0, answer: cleaned(answerRule, refusedFor(tag, marks.text)) }], { steps: [{ answer: refusedFor("NotFound") }] });
    expect([lacks("NotFound"), lacks("RateLimited")]).toEqual([[], ["the recording has no row for step 1"]]);
  });

  test("leave out the end of a reaction that a new one replaces", () => {
    expect(given("WhatsApp", "reaction-taken-back-and-repeated", reactions(true))).toEqual([]);
    expect(given("WhatsApp", "reaction-taken-back-and-repeated", reactions(false))).toEqual(["the recording has no row for step 4"]);
  });

  test("leave the day on which a group was made to the service", () => {
    expect(given("WhatsApp", "group-inside-a-community", (held) => {
      held.service("ChatSeen", {});
      held.event(batch("live", { _tag: "ThreadUpdated", info: { thread: address("g2"), kind: "channel", name: marks.name, topic: marks.text, createdAt: marks.day, parent: { kind: "space", id: "g1" } } }));
      held.service("MessageSent", {});
      held.event(batch("live", sent("m1", "bo", false, { thread: address("g2") })));
    })).toEqual([]);
  });

  test("take an answer before or after the events, and two answers in their order", () => {
    const bridgeCase = oneOf("WhatsApp", "receipts-per-recipient");
    const rows = rowsFor(bridgeCase, numberedFrom(1));
    const isAnswer = (row: Rows[number]) => "answer" in row;
    expect(lackingIn([...rows.filter((row) => !isAnswer(row)), ...rows.filter(isAnswer)], bridgeCase)).toEqual([]);
    const pages = oneOf("X", "keys-only-with-the-pin");
    const held = rowsFor(pages, numberedFrom(1));
    expect(lackingIn([...held.filter((row) => !isAnswer(row)), ...held.filter(isAnswer).toReversed()], pages)).not.toEqual([]);
  });
});
