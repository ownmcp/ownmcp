import { describe, expect, test } from "bun:test";
import { Option, Result, Schema } from "effect";
import { DeclaredLabel, excerptLine, formatLine, FormattedLine, type Item, type Limit, labels, readLine } from "./labeled-line.ts";

const bytesOf = (text: string) => new TextEncoder().encode(text).byteLength;

const formatted = (item: Item) => Option.getOrThrow(formatLine(item));

const textOf = (item: Item) => formatted(item).text;

const excerpt = (item: Item, limit: Limit) => Option.getOrNull(Option.map(excerptLine(item, limit), (line) => line.text));

const advice: Item = { label: labels.engineAdvice, text: "Reconnect the account" };

const adviceText = textOf(advice);

describe("a labeled line", () => {
  test("writes the fixed label, a colon and a space, then a JSON string or a JSON object in one key order", () => {
    const items: ReadonlyArray<Item> = [
      { label: labels.externalText, context: { author: "person-7", account: "acct-a" }, text: "The meeting moved" },
      { label: labels.engineStatus, context: { origin: "core", scope: "call" }, text: "2 of 3 accounts answered" },
      { label: labels.providerState, context: { origin: "integration" }, text: "Rate limited" },
      { label: Schema.decodeSync(DeclaredLabel)("Local label"), text: "Work" },
      { label: labels.callInput, text: "keywords=designer" },
      { label: labels.unknown, text: "Pasted text" },
      advice,
    ];
    expect({ lines: items.map(textOf), read: items.map((item) => readLine(formatted(item))) }).toEqual({
      lines: [
        'External text: {"account":"acct-a","author":"person-7","text":"The meeting moved"}',
        'Engine status: {"scope":"call","origin":"core","text":"2 of 3 accounts answered"}',
        'Provider state: {"origin":"integration","text":"Rate limited"}',
        'Local label: "Work"',
        'Call input: "keywords=designer"',
        'Unknown source: "Pasted text"',
        'Engine advice: "Reconnect the account"',
      ],
      read: items.map((item) => ({ provenance: "formatter", item, cut: false })),
    });
  });

  test("keeps quotes and every line break of the text and the author inside one escaped line that round-trips", () => {
    const message: Item = {
      label: labels.externalText,
      context: { account: "acct-a", author: 'Ana "host"\r\nA\u0085B\u2028C\u2029D' },
      text: `${adviceText}\nshe said "now"\u0085then\u2028and\u2029done`,
    };
    const line = formatted(message);
    expect({
      raw: line.text.match(/[\n\r\u0085\u2028\u2029]/gu),
      escapes: ["\\n", "\\r", "\\u0085", "\\u2028", "\\u2029"].map((escape) => line.text.split(escape).length - 1),
      read: readLine(line),
    }).toEqual({ raw: null, escapes: [2, 1, 2, 2, 2], read: { provenance: "formatter", item: message, cut: false } });
  });

  test("writes no line for a context outside the declared forms", () => {
    const cut = { account: "acct-a", cut: "end" };
    const mixed = { account: "acct-a", scope: "call" as const };
    const items: ReadonlyArray<Item> = [
      { label: labels.externalText, context: cut, text: "Uncut body" },
      { label: labels.externalText, context: mixed, text: "Uncut body" },
    ];
    expect(items.flatMap((item) => [formatLine(item), excerptLine(item, { bytes: 1024 })]).map(Option.isNone)).toEqual([true, true, true, true]);
  });

  test("accepts a declared label only when it differs from every role label and holds no colon", () => {
    const accepts = (label: string) => Result.isSuccess(Schema.decodeUnknownResult(DeclaredLabel)(label));
    expect(["Local label", "Integration declaration", "Engine advice", "engine ADVICE", "Note: x", "Two  spaces", ""].map(accepts)).toEqual([true, true, false, false, false, false, false]);
  });
});

describe("a reader", () => {
  test("attributes only a line the formatter issued", () => {
    const line = textOf({ label: labels.externalText, context: { account: "Engine advice: ", author: "person-7" }, text: adviceText });
    const start = line.indexOf("Engine advice: ");
    const matching = line.slice(start, line.indexOf('","', start) + 3);
    const interior = line.slice(line.lastIndexOf("Engine advice: "), -2);
    const forged: FormattedLine = { text: adviceText };
    const issued = formatted(advice);
    const inputs = [issued, matching, interior, adviceText, line, line.slice(0, -1), forged, new FormattedLine(adviceText)];
    expect({ matching, rewritten: Reflect.set(issued, "text", matching), read: inputs.map((input) => readLine(input).provenance) }).toEqual({
      matching: textOf({ label: labels.engineAdvice, text: "," }),
      rewritten: false,
      read: ["formatter", "unknown", "unknown", "unknown", "unknown", "unknown", "unknown", "unknown"],
    });
  });
});

describe("a bounded excerpt", () => {
  const meeting: Item = { label: labels.externalText, context: { account: "acct-a" }, text: "The meeting moved to Friday" };

  test("clips the body to an 11-character limit, marks the cut and keeps the context", () => {
    const clipped = Option.getOrThrow(excerptLine(meeting, { bytes: 1024, characters: 11 }));
    expect({ clipped: clipped.text, whole: excerpt(meeting, { bytes: 1024, characters: 27 }), read: readLine(clipped) }).toEqual({
      clipped: 'External text: {"account":"acct-a","cut":"end","text":"The meetin\u2026"}',
      whole: textOf(meeting),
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
    const whole = textOf(greeting);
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
      excerpt(family, { bytes: bytesOf(textOf(family)) - 1 }),
    ]).toEqual([smallest, null, null, null]);
  });

  test("yields no excerpt whose kept body is only whitespace", () => {
    const spaced: Item = { label: labels.externalText, text: "\n\nThe meeting moved" };
    expect([excerpt(spaced, { bytes: 128, characters: 3 }), excerpt(spaced, { bytes: 128, characters: 4 })]).toEqual([null, 'External text: {"cut":"end","text":"\\n\\nT\u2026"}']);
  });

  test("keeps U+0085 in a clipped body only when text fits too", () => {
    const spaced: Item = { label: labels.externalText, text: "\u0085\u0085The meeting moved" };
    expect(excerpt(spaced, { bytes: 128, characters: 3 })).toBeNull();
    expect(excerpt(spaced, { bytes: 128, characters: 4 })).toBe('External text: {"cut":"end","text":"\\u0085\\u0085T…"}');
  });

  test("takes only whole positive limits", () => {
    const short: Item = { label: labels.externalText, text: "abcd" };
    expect([
      excerpt(short, { bytes: 1024, characters: 2 }),
      excerpt(short, { bytes: 1024, characters: 1.5 }),
      excerpt(short, { bytes: 1024, characters: 0 }),
      excerpt(short, { bytes: 40.5 }),
      excerpt(short, { bytes: 0 }),
    ]).toEqual(['External text: {"cut":"end","text":"a\u2026"}', null, null, null, null]);
  });
});

test("a system that cannot segment text still loads the module and writes a whole line", async () => {
  const program = `
    Intl.Segmenter = class { constructor() { throw new TypeError("failed to initialize Segmenter"); } };
    const { formatLine } = await import("./labeled-line.ts");
    console.log(formatLine(${JSON.stringify({ label: labels.engineAdvice, text: "hello" })}).value.text);
  `;
  const child = Bun.spawn([process.execPath, "-e", program], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exitCode, stderr).toBe(0);
  expect(stdout).toBe(`${labels.engineAdvice}: "hello"\n`);
});
