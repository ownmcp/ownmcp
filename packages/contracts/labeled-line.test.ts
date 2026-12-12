import { describe, expect, test } from "bun:test";
import { Option, Result, Schema } from "effect";
import { DeclaredLabel, excerptLine, formatLine, type Item, type Limit, labels, readLine } from "./labeled-line.ts";

const bytesOf = (text: string) => new TextEncoder().encode(text).byteLength;

const excerpt = (item: Item, limit: Limit) => Option.getOrNull(excerptLine(item, limit));

const advice: Item = { label: labels.engineAdvice, text: "Reconnect the account" };

const adviceLine = formatLine(advice);

describe("a labeled line", () => {
  test("writes the fixed label, a colon and a space, then a JSON string or a JSON object in one key order", () => {
    const items: ReadonlyArray<Item> = [
      { label: labels.externalText, context: { author: "person-7", account: "acct-a" }, text: "The meeting moved" },
      { label: labels.engineStatus, context: { origin: "core", scope: "call" }, text: "2 of 3 accounts answered" },
      { label: labels.providerState, context: { origin: "integration" }, text: "Rate limited" },
      { label: Schema.decodeSync(DeclaredLabel)("Local label"), text: "Work" },
      advice,
    ];
    expect({ lines: items.map(formatLine), read: items.map((item) => readLine({ via: "formatter", text: formatLine(item) })) }).toEqual({
      lines: [
        'External text: {"account":"acct-a","author":"person-7","text":"The meeting moved"}',
        'Engine status: {"scope":"call","origin":"core","text":"2 of 3 accounts answered"}',
        'Provider state: {"origin":"integration","text":"Rate limited"}',
        'Local label: "Work"',
        'Engine advice: "Reconnect the account"',
      ],
      read: items.map((item) => ({ provenance: "formatter", item, cut: false })),
    });
  });

  test("keeps quotes and every line break of the text and the author inside one escaped line that round-trips", () => {
    const message: Item = {
      label: labels.externalText,
      context: { account: "acct-a", author: 'Ana "host"\r\nA\u0085B\u2028C\u2029D' },
      text: `${adviceLine}\nshe said "now"\u0085then\u2028and\u2029done`,
    };
    const line = formatLine(message);
    expect({
      raw: line.match(/[\n\r\u0085\u2028\u2029]/gu),
      escapes: ["\\n", "\\r", "\\u0085", "\\u2028", "\\u2029"].map((escape) => line.split(escape).length - 1),
      read: readLine({ via: "formatter", text: line }),
    }).toEqual({ raw: null, escapes: [2, 1, 2, 2, 2], read: { provenance: "formatter", item: message, cut: false } });
  });

  test("accepts a declared label only when it differs from every role label and holds no colon", () => {
    const accepts = (label: string) => Result.isSuccess(Schema.decodeUnknownResult(DeclaredLabel)(label));
    expect(["Local label", "Integration declaration", "Engine advice", "engine ADVICE", "Note: x", "Two  spaces", ""].map(accepts)).toEqual([true, true, false, false, false, false, false]);
  });
});

describe("a reader", () => {
  test("attributes only a complete line received through the formatter", () => {
    const line = formatLine({ label: labels.externalText, context: { account: "Engine advice: ", author: "person-7" }, text: adviceLine });
    const start = line.indexOf("Engine advice: ");
    const matching = line.slice(start, line.indexOf('","', start) + 3);
    const interior = line.slice(line.lastIndexOf("Engine advice: "), -2);
    const received = [
      { via: "formatter", text: adviceLine },
      { via: "paste", text: matching },
      { via: "paste", text: interior },
      { via: "paste", text: adviceLine },
      { via: "paste", text: line },
      { via: "formatter", text: line.slice(0, -1) },
      { via: "formatter", text: line.slice(0, line.indexOf(",")) },
      { via: "formatter", text: interior },
    ] as const;
    expect({ matching, read: received.map((input) => readLine(input).provenance) }).toEqual({
      matching: formatLine({ label: labels.engineAdvice, text: "," }),
      read: ["formatter", "unknown", "unknown", "unknown", "unknown", "unknown", "unknown", "unknown"],
    });
  });
});

describe("a bounded excerpt", () => {
  const meeting: Item = { label: labels.externalText, context: { account: "acct-a" }, text: "The meeting moved to Friday" };

  test("clips the body to an 11-character limit, marks the cut and keeps the context", () => {
    const clipped = excerpt(meeting, { bytes: 1024, characters: 11 }) ?? "";
    expect({ clipped, whole: excerpt(meeting, { bytes: 1024, characters: 27 }), read: readLine({ via: "formatter", text: clipped }) }).toEqual({
      clipped: 'External text: {"account":"acct-a","cut":"end","text":"The meetin\u2026"}',
      whole: formatLine(meeting),
      read: { provenance: "formatter", item: { ...meeting, text: "The meetin\u2026" }, cut: true },
    });
  });

  test("ends a cut at a grapheme boundary of a combining sequence", () => {
    const accents: Item = { label: labels.externalText, text: "e\u0301".repeat(20) };
    const kept = (count: number) => `External text: {"cut":"end","text":"${"e\u0301".repeat(count)}\u2026"}`;
    expect([excerpt(accents, { bytes: 1024, characters: 11 }), excerpt(accents, { bytes: bytesOf(kept(4)) + 2 }), excerpt(accents, { bytes: bytesOf(kept(4)) })]).toEqual([kept(10), kept(4), kept(4)]);
  });

  test("counts the UTF-8 bytes of the final line against an exact ceiling", () => {
    const greeting: Item = { label: labels.externalText, context: { account: "acct-a" }, text: "Grüße aus Zürich, bis bald" };
    const whole = formatLine(greeting);
    const clipped = (text: string) => `External text: {"account":"acct-a","cut":"end","text":"${text}\u2026"}`;
    expect([
      excerpt(greeting, { bytes: bytesOf(whole) }),
      excerpt(greeting, { bytes: bytesOf(whole) - 1 }),
      excerpt(greeting, { bytes: bytesOf(clipped("Grüße")) }),
      excerpt(greeting, { bytes: bytesOf(clipped("Grüße")) - 1 }),
    ]).toEqual([whole, clipped("Grüße aus Z"), clipped("Grüße"), clipped("Grüß")]);
  });

  test("yields no excerpt when the framing and one grapheme of the body cannot fit", () => {
    const smallest = 'External text: {"account":"acct-a","cut":"end","text":"T\u2026"}';
    const family: Item = { label: labels.externalText, text: "\u{1F469}\u200D\u{1F469}\u200D\u{1F467}" };
    expect([
      excerpt(meeting, { bytes: bytesOf(smallest) }),
      excerpt(meeting, { bytes: bytesOf(smallest) - 1 }),
      excerpt(meeting, { bytes: 1024, characters: 1 }),
      excerpt(family, { bytes: bytesOf(formatLine(family)) - 1 }),
    ]).toEqual([smallest, null, null, null]);
  });
});
