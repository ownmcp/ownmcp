import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { RecipeDocument } from "../document.ts";
import type { Json } from "../source.ts";
import { type Accepted, folderCheck, type PublicText } from "./exposed.ts";
import type { HeldText, RecordedCapture, RecordedHop, TaskRecording } from "./recorded.ts";

const read = (name: string) => JSON.parse(readFileSync(new URL(`../../../fixtures/site/recipe/${name}`, import.meta.url), "utf8")) as Json;
const full = read("recipe.json") as unknown as RecipeDocument;
const casesOf = (cases: Json): Json => ({ format: "ownmcp.cases", version: 1, cases });
const only = <Value>(all: Readonly<Record<string, Value>>, name: string) => Object.fromEntries(Object.entries(all).filter(([one]) => one === name));
const recipe: RecipeDocument = { ...full, operations: only(full.operations, "listMessages"), pages: {}, presses: {}, tools: only(full.tools, "list_messages") };
const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4Z"/></svg>';
const site = "http://127.0.0.1:8787";

const person = "Tamsin Vale";
const message = "See you at the lake on Friday";
const conversation = "2-c4f9a7e1==";

const answered = (address: string, reply: Json): RecordedHop => ({ method: "GET", address, status: 200, headers: {}, sent: { state: "absent" }, received: { state: "complete", text: JSON.stringify(reply) } });
const recorded: TaskRecording = {
  id: "one",
  end: "done",
  captures: [
    {
      at: 1_000,
      action: { kind: "navigate", address: `${site}/inbox/${encodeURIComponent(conversation)}` },
      requests: [answered(`${site}/api/conversations/${encodeURIComponent(conversation)}/messages`, { kind: "message", messages: [{ text: message, author: { name: person, number: 48_151_623 } }], note: "[value:qwrtz:4]", device: "typewriter", nick: "Corin" })],
      messages: [{ at: 2_000, received: { state: "complete", text: JSON.stringify({ typing: "Bramwell Oakes" }) } }],
    },
  ],
};
const invented = casesOf([{ id: "one-1", tool: "list_messages", input: { conversation: "c-1" }, exchanges: [{ request: { method: "GET", url: `${site}/api/conversations/c-1/messages` }, reply: { status: 200, json: { kind: "message", messages: [{ text: "Invented 1", author: { name: "Ines Example", number: 1 } }] } } }] }]);

const standIns = ["c-1", "Invented 1", "Ines Example", "1"];
const noRandom = () => [];

const described = (description: string): RecipeDocument => {
  const tool = recipe.tools["list_messages"];
  if (tool === undefined) throw new Error("The test site lists messages.");
  return { ...recipe, tools: { ...recipe.tools, list_messages: { ...tool, description } } };
};
const readOnce = (of: RecipeDocument, cases: Json): ReadonlyArray<PublicText> => folderCheck({ recipe: of, cases, icon, others: {}, standIns }, [], noRandom).texts.map(({ kind, text }) => ({ kind, text }));
const known = readOnce(recipe, invented);
const running = (text: string): PublicText => ({ kind: "text", text });
const checked = ({ of = recipe, cases = invented, image = icon, texts = [], declared = standIns, others = {} }: { readonly of?: RecipeDocument; readonly cases?: Json; readonly image?: string; readonly texts?: ReadonlyArray<PublicText>; readonly declared?: ReadonlyArray<string>; readonly others?: Readonly<Record<string, string>> } = {}) =>
  folderCheck({ recipe: of, cases, icon: image, others, standIns: declared }, [recorded], noRandom, { texts: [...known, ...texts] });

describe("the texts of a public folder", () => {
  test("wait for a person, each once and by its kind, without the words and numbers of the format", () => {
    const { isClear, texts } = folderCheck({ recipe, cases: invented, icon, others: {}, standIns }, [recorded], noRandom);
    const of = (kind: PublicText["kind"]) => texts.filter((one) => one.kind === kind).map(({ text }) => text);
    expect(isClear).toBe(false);
    expect(of("text")).toContain("Lists one page of the messages of a conversation.");
    expect(of("constant")).toEqual(expect.arrayContaining(["/api/conversations/{conversation}/messages", site, "one-1"]));
    expect(of("key")).toEqual(expect.arrayContaining(["conversation", "list_messages", "listMessages", "number"]));
    expect([...new Set(texts.map(({ kind, text }) => JSON.stringify([kind, text])))]).toHaveLength(texts.length);
    const ours = ["operations", "properties", "required", "string", "GET", "ownmcp.recipe", "500", "{conversation}", "#/$defs/Message", "Ines Example"];
    expect(texts.filter(({ text }) => ours.includes(text))).toEqual([]);
    expect(texts.find(({ kind, text }) => kind === "key" && text === "listMessages")?.places).toEqual([{ file: "recipe.json", at: "operations.listMessages" }, { file: "recipe.json", at: "tools.list_messages.task.list" }]);
    expect(checked()).toMatchObject({ isClear: true, texts: [], blocked: [], unproven: [], final: [] });
  });

  test("leave out a reference to a key of the recipe, and nothing else that looks like one", () => {
    const { listMessages } = recipe.operations;
    if (listMessages === undefined) throw new Error("The test site lists messages.");
    const schema = { type: "object", $defs: { Line: { type: "string" } }, properties: { line: { $ref: "#/$defs/Line" }, sent: { const: 1907 } } };
    const query = [{ name: "of", value: "{conversation}" }, { name: "by", value: "number" }, { name: "as", value: "{tamsin}" }];
    const of = { ...recipe, operations: { listMessages: { ...listMessages, request: { ...listMessages.request, query }, output: { schema } } } } as RecipeDocument;
    const texts = checked({ of }).texts.map(({ kind, text }) => `${kind} ${text}`);
    expect(texts.toSorted()).toEqual(["constant 1907", "constant as", "constant by", "constant number", "constant of", "constant {tamsin}", "key Line", "key line", "key sent"]);
  });

  test("come in the order in which a person reads them: with a mark, then by kind, and last those of the cases alone", () => {
    const { texts } = folderCheck({ recipe: described("Shows what Tamsin sent."), cases: invented, icon, others: {}, standIns }, [recorded], noRandom);
    const turns = texts.map(({ kind, places, marks }) => (marks.length > 0 ? "mark" : places.every(({ file }) => file === "cases.json") ? "case" : kind));
    expect(turns.filter((turn, index) => turn !== turns[index - 1])).toEqual(["mark", "text", "constant", "key", "case"]);
    expect(texts.filter(({ marks }) => marks.length > 0).map(({ text }) => text)).toContain("Shows what Tamsin sent.");
  });

  test("leave a name open as a key that a person accepted inside a description", () => {
    const { listMessages } = recipe.operations;
    const description = "Max 50 per call.";
    const named = { ...described(description), operations: { listMessages: { ...listMessages, output: { schema: { type: "object", properties: { Max: { type: "boolean" } }, required: ["Max"] } } } } } as RecipeDocument;
    const cases = casesOf([{ id: "one-1", exchanges: [{ reply: { json: { Max: true } } }] }]);
    const places = [{ file: "recipe.json", at: "operations.listMessages.output.schema.properties.Max" }, { file: "recipe.json", at: "operations.listMessages.output.schema.required.0" }, { file: "cases.json", at: "cases.0.exchanges.0.reply.json.Max" }];
    expect(checked({ of: named, cases, texts: [running(description)] })).toMatchObject({ isClear: false, texts: [{ kind: "key", text: "Max", places }] });
    expect(checked({ of: named, cases, texts: [running(description), running("Max"), { kind: "constant", text: "Max" }] }).isClear).toBe(false);
    expect(checked({ of: named, cases, texts: [running(description), { kind: "key", text: "Max" }] }).isClear).toBe(true);
  });

  test("are accepted as a whole, and only a new text waits in the next version", () => {
    const [first, second] = ["Lists the messages that Tamsin sent.", "Lists the messages that Tamsin sent today."];
    const moved = { ...described(first), tools: { list_lines: described(first).tools["list_messages"] } } as RecipeDocument;
    expect(checked({ of: described(first), texts: [running(first)] })).toMatchObject({ isClear: true, acceptedTexts: expect.arrayContaining([expect.objectContaining(running(first))]) });
    expect(checked({ of: described(second), texts: [running(first)] })).toMatchObject({ isClear: false, texts: [running(second)] });
    expect(checked({ of: moved, cases: casesOf([]), texts: [running(first)] }).texts).toMatchObject([{ kind: "key", text: "list_lines" }]);
  });

  test.each([
    ["a mail address", "Writes to odalys@example.org."],
    ["an encoded mail address", "/people/odalys%40example.org"],
    ["a number of 7 digits", "Calls 4915117."],
    ["a phone number with gaps", "Calls +49 170 123-4567."],
    ["a phone number without its country", "Calls 0170 123 456."],
    ["a handle with its server", "Writes to @odalys@example.social."],
  ])("stay open with %s, which nobody can accept", (_, text) => {
    const { isClear, texts, final } = checked({ of: described(text), texts: [running(text)] });
    expect({ isClear, texts: texts.map((one) => one.text), final }).toEqual({ isClear: false, texts: [text], final: [{ file: "recipe.json", at: "tools.list_messages.description", value: text }] });
  });

  test("may have a date and an id with many digits", () => {
    const text = "Lists the messages since 2026-12-30 or 01.02.2026, such as messages.0d48949225027bb.";
    expect(checked({ of: described(text) })).toMatchObject({ texts: [{ marks: ["messages"] }], final: [] });
    expect(checked({ of: described(text), texts: [running(text)] })).toMatchObject({ isClear: true, final: [] });
  });

  test.each([
    ["a price", "1000-2500", ["1000-2500"]],
    ["a size", "501-1000", ["501-1000"]],
    ["a version", "1.13.27345", ["1.13.27345"]],
    ["a latitude", "50.776351", ["50.776351"]],
    ["a latitude near the equator", "0.776351", ["0.776351"]],
    ["the space around an element", "margin:0 0 100 100", ["0 0 100 100"]],
    ["the version of a package", "web@4.5.6", []],
  ])("may have %s, which has its mark", (_, value, marks) => {
    const text = `Reads ${value} alone.`;
    expect(checked({ of: described(text) })).toMatchObject({ texts: [{ ...running(text), marks }], numbers: [], final: [] });
    expect(checked({ of: described(text), texts: [running(text)] }).isClear).toBe(true);
  });

  test("have a mark with its place at letters that nobody sees", () => {
    const marksOf = (text: string) => checked({ of: described(text) }).texts.map(({ marks }) => marks);
    expect(marksOf("Reads lines\u{E0041}\u{E0042}.")).toEqual([["U+E0041 and 1 more at 12"]]);
    expect(marksOf("Reads T\u200Bamsin.")).toEqual([["Tamsin", "U+200B at 8"]]);
    expect(marksOf("Reads lines \u{1F469}\u{1F3FD}\u200D\u{1F4BB}\u2764\uFE0F.")).toEqual([[]]);
  });

  test("have an emoji alone among them", () => {
    const { listMessages } = recipe.operations;
    const schema = { type: "object", properties: { "\u{1F98A}": { const: "\u{1F43B}" } } };
    const of = { ...recipe, operations: { listMessages: { ...listMessages, output: { schema } } } } as RecipeDocument;
    expect(checked({ of }).texts).toMatchObject([{ kind: "constant", text: "\u{1F43B}" }, { kind: "key", text: "\u{1F98A}" }]);
    expect(checked({ cases: casesOf([{ input: { number: "\u{1F43B}" } }]) }).unproven).toEqual([{ file: "cases.json", at: "cases.0.input.number", value: "\u{1F43B}" }]);
  });

  test("have each paragraph of the README among them, which is compared too", () => {
    const readme = "# Lakeside\n\nReads the lines\nof one conversation.\n\nThanks to Tamsin Vale.\n";
    const { isClear, texts, blocked } = checked({ others: { "README.md": readme } });
    expect({ isClear, blocked }).toEqual({ isClear: false, blocked: [{ file: "README.md", at: "2", value: "tamsin vale" }] });
    expect(texts.map(({ text, places }) => [text, places])).toEqual([
      ["Thanks to Tamsin Vale.", [{ file: "README.md", at: "2" }]],
      ["# Lakeside", [{ file: "README.md", at: "0" }]],
      ["Reads the lines\nof one conversation.", [{ file: "README.md", at: "1" }]],
    ]);
    expect(checked({ others: { "README.md": "# Lakeside" }, texts: [running("# Lakeside")] }).isClear).toBe(true);
  });

  test("stay open beside a file that nobody compares", () => {
    expect(checked({ others: { "notes.txt": "Reads lines." } })).toMatchObject({ isClear: false, texts: [], unknownFiles: ["notes.txt"] });
  });

  test("have a mark at each value that a recording shows or that looks random", () => {
    const description = "Shows the lines that Tamsin sent by typewriter with qwrtz7.";
    const { texts } = folderCheck({ recipe: described(description), cases: invented, icon, others: {}, standIns }, [recorded], (text) => text.match(/qwrtz7/gu) ?? [], { texts: known });
    expect(texts).toMatchObject([{ ...running(description), marks: ["typewriter", "Tamsin", "qwrtz7"] }]);
  });

  test("of an icon wait, and its drawing passes", () => {
    const drawing = '<g id="tamsin" fill="none" transform="translate(2 3)"><circle cx="1" cy="2" r=".5"/><title>Lake</title><!-- by Corin --></g><path';
    const { texts } = checked({ image: icon.replace("<path", drawing) });
    expect(texts.map(({ kind, text }) => [kind, text])).toEqual([["text", "!-- by Corin --"], ["text", 'id="tamsin"'], ["text", "Lake"]]);
  });

  type Step = string | number;
  interface Place {
    readonly at: ReadonlyArray<Step>;
    readonly isKey: boolean;
  }
  const wide = {
    ...full,
    notFound: [{ location: "/lost" }],
    auth: { ...full.auth, derived: { csrf: { cookie: "csrf", transform: "raw" } }, checkpoint: [{ text: "Check" }, { selector: "#check" }, { location: "/check" }], errors: [{ status: 401, error: "SignedOut" }] },
    tools: { ...full.tools, whoami: { ...full.tools["whoami"], group: "Reading", aliases: { thread: "conversation" }, addresses: { id: "127.0.0.1/people/{id}" }, inputDependent: ["id"] } },
  } as unknown as Json;
  const placesIn = (value: Json, at: ReadonlyArray<Step> = []): ReadonlyArray<Place> => {
    if (Array.isArray(value)) return (value as ReadonlyArray<Json>).flatMap((item, index) => placesIn(item, [...at, index]));
    if (typeof value !== "object" || value === null) return [{ at, isKey: false }];
    return Object.entries(value).flatMap(([name, item]) => [{ at: [...at, name], isKey: true }, ...placesIn(item, [...at, name])]);
  };
  const changed = (value: Json, { at: [step, ...rest], isKey }: Place, text: string): Json => {
    const inner = (item: Json) => (rest.length > 0 ? changed(item, { at: rest, isKey }, text) : isKey ? item : text);
    if (Array.isArray(value)) return (value as ReadonlyArray<Json>).map((item, index) => (index === step ? inner(item) : item));
    return Object.fromEntries(Object.entries(value as Readonly<Record<string, Json>>).map(([name, item]) => (name === step ? [rest.length === 0 && isKey ? text : name, inner(item)] : [name, item])));
  };
  const shapeOf = ({ at, isKey }: Place) =>
    `${isKey ? "key " : ""}${at.map((step) => (typeof step === "number" ? "*" : step)).join(".")}`.replace(/^(key )?(operations|pages|presses|tools|entities|views)\.[^.]+(?=\.)/u, "$1$2.*").replaceAll(/(properties|\$defs|slots|headers)\.[^.]+(?=\.)/gu, "$1.*");

  test("keep the folder open at each place of a recipe until somebody accepts the changed text", () => {
    const shapesOf = (document: Json) => new Map(placesIn(document).map((place) => [shapeOf(place), place]));
    const all = shapesOf(wide).size;
    const small = ["operations", "tools"].reduce<Json>((document, part) => {
      const names = Object.keys((document as Readonly<Record<string, Readonly<Record<string, Json>>>>)[part] ?? {});
      return names.reduce<Json>((kept, name) => {
        const { [part]: entries, ...rest } = kept as Readonly<Record<string, Readonly<Record<string, Json>>>>;
        const without = { ...rest, [part]: Object.fromEntries(Object.entries(entries ?? {}).filter(([one]) => one !== name)) };
        return shapesOf(without).size === all ? without : kept;
      }, document);
    }, wide);
    const places = [...shapesOf(small).values()];
    const text = "Lakeside";
    const check = (document: Json, accepted: Accepted = {}) => folderCheck({ recipe: document as unknown as RecipeDocument, cases: casesOf([]), icon, others: {}, standIns: [] }, [], noRandom, accepted);
    const passed = places.filter((place) => check(changed(small, place, text)).texts.every((one) => one.text !== text));
    expect(passed.map(shapeOf)).toEqual([]);
    for (const place of places.filter((_, index) => index % 12 === 0)) {
      const document = changed(small, place, text);
      const { texts, unproven } = check(document);
      const { isClear } = check(document, { texts: texts.filter((one) => one.text !== text), places: unproven });
      expect({ place: shapeOf(place), before: isClear, after: check(document, { texts, places: unproven }).isClear }).toEqual({ place: shapeOf(place), before: false, after: true });
    }
    expect(places.length).toBeGreaterThan(300);
  }, 60_000);
});

describe("the comparison of a public folder with its recordings", () => {
  test.each([
    ["a name", person],
    ["a name in capitals", person.toUpperCase()],
    ["a name in small letters", person.toLowerCase()],
    ["an encoded name", encodeURIComponent(person)],
    ["a name encoded twice", encodeURIComponent(encodeURIComponent(person))],
    ["a name with a plus", "q=Tamsin+Vale"],
    ["a message", message],
    ["an encoded message", encodeURIComponent(message)],
    ["a conversation", conversation],
    ["an encoded conversation", encodeURIComponent(conversation)],
    ["a number", "48151623"],
    ["a name from a live message", "Bramwell Oakes"],
  ])("is blocked by %s, in a description, a case and the icon", (_, value) => {
    const places = [
      checked({ of: described(`Reads the messages, such as ${value}!`) }),
      checked({ cases: casesOf([{ input: { conversation: value } }]), declared: [...standIns, value] }),
      checked({ image: icon.replace("<path", `<title>Shows ${value}!</title><path`) }),
    ];
    expect(places.map(({ blocked }) => [...new Set(blocked.map(({ file }) => file))])).toEqual(value === person.toLowerCase() ? [[], ["cases.json"], []] : [["recipe.json"], ["cases.json"], ["icon.svg"]]);
  });

  test("is blocked by a number in a case and by a part of a recorded message, although both are declared", () => {
    expect(checked({ cases: casesOf([{ input: { number: 48_151_623, text: "at the lake" } }]), declared: ["48151623", "at the lake"] }).blocked).toEqual([
      { file: "cases.json", at: "cases.0.input.number", value: "48151623" },
      { file: "cases.json", at: "cases.0.input.text", value: "at the lake" },
    ]);
  });

  test("passes a short word of a case that a recorded message has too, and blocks a short name", () => {
    const of = (text: string) => checked({ cases: casesOf([{ input: { text } }]), declared: [text], texts: [{ kind: "key", text: "text" }] });
    expect(["at", "on"].map((text) => of(text).blocked)).toEqual([[], []]);
    const recordings = [{ ...recorded, captures: [{ action: { kind: "click" }, requests: [answered(`${site}/api/people`, { name: "Lea" })] }] }] as const;
    expect(folderCheck({ recipe, cases: casesOf([{ input: { text: "Lea" } }]), icon, others: {}, standIns: ["Lea"] }, recordings, noRandom).blocked).toEqual([{ file: "cases.json", at: "cases.0.input.text", value: "Lea" }]);
  });

  test("finds texts of a case that share a word, each at its own place in the message", () => {
    const captures = [{ action: { kind: "click" }, requests: [answered(`${site}/api/note`, { text: "Friday is fine, we meet on Friday" })] }] as const;
    const cases = casesOf([{ input: { first: "Friday", second: "on Friday", third: "on time" } }]);
    expect(folderCheck({ recipe, cases, icon, others: {}, standIns: ["Friday", "on Friday", "on time"] }, [{ ...recorded, captures }], noRandom).blocked.map((one) => one.value)).toEqual(["friday", "on friday"]);
  });

  const at = "tools.list_messages.description";
  const stranger = "Odalys Brandt";
  const remark = "we meet at noon";
  const holding = (received: HeldText, address = `${site}/feed`): ReadonlyArray<TaskRecording> => [{ id: "two", end: "done", captures: [{ action: { kind: "click" }, requests: [{ method: "GET", address, status: 200, headers: {}, sent: { state: "absent" }, received }] }] }];
  const complete = (text: string): HeldText => ({ state: "complete", text });
  const shown: TaskRecording = { id: "shown", end: "done", captures: [{ action: { kind: "click" }, requests: [answered(`${site}/api/conversations/x/messages`, {})] }] };
  const against = (recordings: ReadonlyArray<TaskRecording>, of: RecipeDocument, cases: Json = invented, accepted: Accepted = {}) => folderCheck({ recipe: of, cases, icon, others: {}, standIns }, [shown, ...recordings], noRandom, { texts: [...known, ...Object.values(of.tools).map(({ description }) => running(description))], ...accepted });
  const marksIn = (recordings: ReadonlyArray<TaskRecording>, description: string) => against(recordings, described(description), invented, { texts: known }).texts.flatMap(({ marks }) => marks);

  test.each([
    ["the text of a page", holding(complete(`<main class="feed"><h1>\n  ${remark}\n</h1></main>`))],
    ["the text of a page with coded letters", holding(complete("<p>we meet&#32;at noon</p>"))],
    ["an attribute of a page", holding(complete(`<img class="photo" alt='${remark}'>`))],
    ["a link of a page", holding(complete("<a href='/people/we%20meet%20at%20noon?from=feed'>Profile</a>"))],
    ["the data inside a page", holding(complete(`<script>window.card = {"author":"${remark}"};</script>`))],
    ["a reply as a text inside the data of a page", holding(complete(`<script>window.state = JSON.parse(${JSON.stringify(JSON.stringify({ author: remark }))});</script>`))],
    ["the coded data inside a page", holding(complete(`<code>{&quot;author&quot;:&quot;${remark}&quot;}</code>`))],
    ["an event of a stream", holding(complete(`event: note\ndata: {"from":"${remark}"}\n\n`))],
    ["a plain event of a stream", holding(complete(`event: note\ndata: ${remark}\n\n`))],
    ["a reply that was cut", holding({ state: "cut", text: `{"authors":[{"name":"${remark}"},{"na` })],
    ["a text beside a masked value", holding(complete(JSON.stringify({ text: `${remark} [value:qwrtz:4]` })))],
    ["a page inside a reply", holding(complete(JSON.stringify({ html: `<p class="by">${remark}</p>` })))],
    ["a reply inside a reply", holding(complete(JSON.stringify({ state: JSON.stringify({ author: { name: remark } }) })))],
    ["a list inside a reply", holding(complete(JSON.stringify({ state: JSON.stringify([remark]) })))],
    ["a link inside a reply", holding(complete(JSON.stringify({ link: "https://example.org/people/we%20meet%20at%20noon?from=feed" })))],
    ["a path inside a reply", holding(complete(JSON.stringify({ link: "/people/we%20meet%20at%20noon/" })))],
    ["the address of a socket", holding(complete("{}"), `wss://127.0.0.1:8787/live?as=we%20meet%20at%20noon`)],
    ["a route after the hash", holding(complete("{}"), `${site}/app#/people/we%20meet%20at%20noon`)],
    ["a value after the hash", holding(complete("{}"), `${site}/app#person=we+meet+at+noon`)],
    ["the name of an empty field", holding(complete(JSON.stringify({ online: { [remark]: {} } })))],
    ["the name of a field", holding(complete(JSON.stringify({ members: { [remark]: { since: 2026 } } })))],
    ["the name of a query field", holding(complete("{}"), `${site}/feed?we+meet+at+noon=1`)],
    ["the data of a page in escaped letters", holding(complete(`<script>var d = '\\x7b\\x22author\\x22:\\x22${remark}\\x22\\x7d';</script>`))],
    ["a text of a page that stands for itself", holding(complete(`<creator><![CDATA[${remark}]]></creator>`))],
    ["the data in a comment of a page", holding(complete(`<code><!--{"author":"${remark}"}--></code>`))],
  ])("is blocked by a text from %s", (_, recordings) => {
    const places = [against(recordings, described(`Reads the lines of ${remark}.`)), against(recordings, recipe, casesOf([{ input: { person: remark } }]))];
    expect(places.map(({ isClear, blocked }) => ({ isClear, files: [...new Set(blocked.map(({ file }) => file))] }))).toEqual([{ isClear: false, files: ["recipe.json"] }, { isClear: false, files: ["cases.json"] }]);
  });

  test.each([
    ["a number", "Call 4915117 after six", "4915117"],
    ["a name", `yesterday ${stranger} asked for the keys`, stranger],
    ["a phone number with gaps", "Call +49 170 123-4567 after six", "491701234567"],
    ["a mail address", "Write to odalys@example.org today", "odalys@example.org"],
  ])("is blocked by %s from the middle of a message", (_, text, value) => {
    expect(against(holding(complete(JSON.stringify({ text }))), described(`Reads ${value}.`)).blocked).toEqual([{ file: "recipe.json", at, value: value.toLowerCase() }]);
  });

  test("is blocked by a mail address in angle brackets and by a number in a comment", () => {
    expect(against(holding(complete("From: Tamsin Vale <odalys@example.org>\nHello")), described("Reads odalys@example.org.")).blocked).toMatchObject([{ value: "odalys@example.org" }]);
    expect(against(holding(complete('<code><!--{"plainId":48151623}--></code>')), described("Reads 48151623.")).blocked).toMatchObject([{ value: "48151623" }]);
  });

  test("marks an id from the middle of a message and four words in a row from a message", () => {
    const recordings = holding(complete(JSON.stringify({ note: "ask odalys-b-48a1f2 first", text: "we meet at the old mill after work" })));
    expect(marksIn(recordings, "Opens odalys-b-48a1f2.")).toEqual(["odalys-b-48a1f2"]);
    expect(marksIn(recordings, "Such as: at the old mill.")).toEqual(["at the old mill"]);
  });

  test("is blocked by a full name that starts a sentence, and passes the name of the recipe", () => {
    expect(against(noted({ name: stranger }), described(`${stranger} sent it.`)).blocked).toEqual([{ file: "recipe.json", at, value: stranger.toLowerCase() }]);
    expect(against(noted({ title: recipe.name }), recipe).blocked).toEqual([]);
  });

  test("is blocked by an encoded name beside a percent sign", () => {
    expect(against(holding(complete(JSON.stringify({ name: stranger }))), described("Fills 100% and links to /people/Odalys%20Brandt.")).blocked).toEqual([{ file: "recipe.json", at, value: stranger.toLowerCase() }]);
  });

  test("is blocked by a name whose letters a page writes as words", () => {
    expect(against(holding(complete("<p>J&uuml;rgen Stra&szlig;er</p>")), described("Reads the lines of Jürgen Straßer.")).blocked).toEqual([{ file: "recipe.json", at, value: "jürgen straßer" }]);
  });

  test.each([
    ["a reply", '{"author":1749265830175926417}'],
    ["an event of a stream", 'event: note\ndata: {"author":1749265830175926417}\n\n'],
    ["a reply inside a reply", JSON.stringify({ state: '{"author":1749265830175926417}' })],
  ])("is blocked by a number of 19 digits from %s", (_, text) => {
    expect(against(holding(complete(text)), described("Reads 1749265830175926417.")).blocked).toEqual([{ file: "recipe.json", at, value: "1749265830175926417" }]);
  });

  test("is blocked by a text from the JSON inside a field of a form", () => {
    const sent = { state: "complete", text: new URLSearchParams({ variables: JSON.stringify({ to: remark }) }).toString() } as const;
    const form = { method: "POST", address: `${site}/feed`, status: 200, headers: { "content-type": "application/x-www-form-urlencoded" }, sent, received: { state: "absent" } } as const;
    const recordings: ReadonlyArray<TaskRecording> = [{ id: "form", end: "done", captures: [{ action: { kind: "click" }, requests: [form] }] }];
    expect(against(recordings, described(`Writes to ${remark}.`)).blocked).toEqual([{ file: "recipe.json", at, value: remark }]);
  });

  const noted = (fields: Json) => holding(complete(JSON.stringify(fields)));

  test.each(["odalys-brandt", "山田太郎"])("is blocked by %s, which the recording has as the name of a field", (value) => {
    expect(against(noted({ online: { [value]: true } }), described(`Reads ${value}.`)).blocked).toEqual([{ file: "recipe.json", at, value }]);
  });

  test("is blocked by a phone number that has other gaps in the recording", () => {
    const places = [against(noted({ phone: "+49 170 123-4567" }), described("Calls 49 (170) 1234567.")), against(noted({ phone: "491701234567" }), recipe, casesOf([{ input: { phone: "+49 170 1234567" } }]))];
    expect(places.map(({ blocked }) => blocked.map(({ file }) => file)[0])).toEqual(["recipe.json", "cases.json"]);
  });

  test("is blocked by a name in coded letters in a description, and by a name inside a text without spaces", () => {
    expect(against(noted({ name: stranger }), described("Reads <b>Odalys</b>&#32;<b>Brandt</b>.")).isClear).toBe(false);
    expect(against(noted({ name: "山田太郎" }), described("例えば山田太郎さんのメッセージを読む。")).blocked).toMatchObject([{ value: "山田太郎" }]);
  });

  test.each([
    ["a short name", { name: "Lea" }, "Reads what Lea wrote.", "Lea"],
    ["the short part of a name", { name: "Lea Brandt" }, "Reads what Lea wrote.", "Lea"],
    ["a short name without spaces", { name: "王小明" }, "读取王小明的消息。", "王小明"],
    ["a part of a name in capitals", { name: stranger }, "Reads what ODALYS wrote.", "Odalys"],
    ["a first name that starts a sentence", { nick: "Corin" }, "Reads a thread. Corin sent it.", "corin"],
    ["a short label", { button: "new message" }, "Opens a new message.", "new message"],
    ["a handle", { handle: "@odalysb" }, "Reads the lines of odalysb.", "odalysb"],
    ["a handle between direction marks", { name: "\u2068odalysb\u2069" }, "Reads the lines of odalysb.", "odalysb"],
  ])("marks %s", (_, fields, description, value) => {
    expect(marksIn(noted(fields), description)).toEqual([value]);
    expect(against(noted(fields), described(description)).blocked).toEqual([]);
  });

  test("marks a handle from an address", () => {
    expect(marksIn(holding(complete("{}"), `${site}/@odalysb`), "Reads the lines of odalysb.")).toEqual(["odalysb"]);
  });

  test("is blocked by the label of a limit, and passes a time that an entity may have", () => {
    const limits = { ...recipe.limits, routes: { ...recipe.limits.routes, api: { perMinute: 30, label: `Lines of ${stranger}` } } };
    const entities = { ...recipe.entities, message: { ...recipe.entities?.["message"], maxAge: 2_592_000 } };
    const { blocked, final } = against(noted({ name: stranger, expires: 2_592_000 }), { ...recipe, limits, entities } as RecipeDocument);
    expect({ blocked, final }).toEqual({ blocked: [{ file: "recipe.json", at: "limits.routes.api.label", value: stranger.toLowerCase() }], final: [] });
  });

  test.each([
    ["coded letters", "<title>&#79;dalys &#x42;randt</title>"],
    ["a name in two parts", "<text><tspan>Odalys</tspan><tspan>Brandt</tspan></text>"],
  ])("is blocked by %s in the icon", (_, drawing) => {
    const { blocked } = folderCheck({ recipe, cases: invented, others: {}, standIns, icon: icon.replace("<path", `${drawing}<path`) }, holding(complete(JSON.stringify({ name: stranger }))), noRandom);
    expect(blocked).toEqual([{ file: "icon.svg", at: "", value: stranger.toLowerCase() }]);
  });

  test("passes a value of a case that the recipe has as a constant, and names it nowhere twice", () => {
    const recordings = noted({ status: "typewriter" });
    const { listMessages } = recipe.operations;
    const asking = { ...recipe, operations: { listMessages: { ...listMessages, request: { query: [{ name: "of", value: "typewriter" }] } } } } as RecipeDocument;
    const cases = casesOf([{ input: { conversation: "typewriter" } }]);
    expect(against(recordings, asking, cases)).toMatchObject({ blocked: [], unproven: [{ file: "recipe.json", value: "typewriter" }] });
    expect(against(recordings, recipe, cases).blocked).toEqual([{ file: "cases.json", at: "cases.0.input.conversation", value: "typewriter" }]);
  });

  test("waits until a person has accepted each text that a recording lacks, one by one", () => {
    const address = `${site}/graphql`;
    const reply = (state: "overLimit" | "invalid"): ReadonlyArray<TaskRecording> => holding({ state }, address);
    const recordings = [...reply("overLimit"), ...reply("invalid").map((one) => ({ ...one, id: "later" }))];
    const [first, second] = against(recordings, recipe).uncompared;
    if (first === undefined || second === undefined) throw new Error("Two replies lack their text.");
    expect([first, second]).toEqual([
      { recording: "two", request: 0, part: "received", address, state: "overLimit" },
      { recording: "later", request: 0, part: "received", address, state: "invalid" },
    ]);
    const after = (gaps: NonNullable<Accepted["gaps"]>) => against(recordings, recipe, invented, { texts: known, gaps });
    expect(after([])).toMatchObject({ isClear: false, uncompared: [first, second] });
    expect(after([first])).toMatchObject({ isClear: false, uncompared: [second], acceptedGaps: [first] });
    expect(after([first, second])).toMatchObject({ isClear: true, uncompared: [], acceptedGaps: [first, second] });
  });

  test("waits at a live message without text and at a socket whose messages nobody recorded", () => {
    const socket = { kind: "WebSocket", address: "wss://127.0.0.1:8787/live", status: 101 } as const;
    const live = (messages?: NonNullable<RecordedCapture["messages"]>): ReadonlyArray<TaskRecording> => [{ id: "three", end: "done", captures: [{ action: { kind: "click" }, requests: [socket], ...(messages === undefined ? {} : { messages }) }] }];
    expect(against(live([{ at: 1, received: { state: "unsupported" } }, { at: 2, received: { state: "unsupported" } }]), recipe)).toMatchObject({ isClear: false, uncompared: [{ recording: "three", request: null, part: "messages", address: null, state: "unsupported" }] });
    expect(against(live(), recipe)).toMatchObject({ isClear: false, uncompared: [{ recording: "three", request: 0, part: "messages", address: socket.address, state: "unavailable" }] });
    expect(against(live([]), recipe)).toMatchObject({ isClear: true, uncompared: [] });
  });

  const label = "Easy Apply";
  const withPlaces = (of: RecipeDocument, places: NonNullable<Accepted["places"]>, recordings = noted({ button: label }), texts: ReadonlyArray<PublicText> = readOnce(of, invented)) => against(recordings, of, invented, { texts, places });

  test("is clear at a blocked value that a person accepted for its place, and there alone", () => {
    const place = { file: "recipe.json", at, value: "easy apply" } as const;
    const pressing = described(`Presses ${label}.`);
    expect(withPlaces(pressing, [], undefined, [...known, running(`Presses ${label}.`), running(label)])).toMatchObject({ isClear: false, texts: [], blocked: [place] });
    expect(withPlaces(pressing, [place])).toMatchObject({ isClear: true, blocked: [], accepted: expect.arrayContaining([place]) });
    expect(withPlaces(pressing, [place], undefined, known)).toMatchObject({ isClear: false, blocked: [] });
    for (const other of [{ ...place, at: "tools.list_messages.title" }, { ...place, value: "easy" }, { ...place, file: "cases.json" as const }]) expect(withPlaces(pressing, [other])).toMatchObject({ isClear: false, blocked: [place] });
  });

  test("is clear at a constant without proof that a person accepted for its place", () => {
    const { listMessages } = recipe.operations;
    if (listMessages === undefined) throw new Error("The test site lists messages.");
    const sorted = { ...recipe, operations: { listMessages: { ...listMessages, request: { query: [{ name: "sort", value: "{sort}" }], slots: { sort: { from: "input", field: "sort", map: { new: "RECENT" } } } } } } } as RecipeDocument;
    const place = { file: "recipe.json", at: "operations.listMessages.request.slots.sort.map.new", value: "RECENT" } as const;
    expect(withPlaces(sorted, [])).toMatchObject({ isClear: false, unproven: [place], final: [] });
    expect(withPlaces(sorted, [place])).toMatchObject({ isClear: true, unproven: [] });
  });

  const app = "936619743392459";
  const asking = (request: Json, more: Json = {}) => ({ ...recipe, operations: { listMessages: { ...recipe.operations["listMessages"], request, ...(more as object) } } }) as RecipeDocument;
  const sent = (hop: Partial<RecordedHop>): ReadonlyArray<TaskRecording> => [{ id: "sent", end: "done", captures: [{ action: { kind: "click" }, requests: [{ ...answered(`${site}/api/conversations/x/messages`, {}), ...hop }] }] }];
  const inHeader = asking({ headers: { "x-app-id": app } });
  const inAddress = (query: string) => sent({ address: `${site}/api/conversations/x/messages?${query}` });
  const posting = { method: "POST", effect: "write" };
  const slots = { by: { from: "input", field: "by", map: { new: app } } };
  const acceptedWith = (of: RecipeDocument, recordings: ReadonlyArray<TaskRecording>, asNumber: boolean, cases: Json = invented, others: Readonly<Record<string, string>> = {}) => {
    const compare = (accepted: Accepted) => folderCheck({ recipe: of, cases, icon, others, standIns }, [shown, ...recordings], noRandom, accepted);
    const first = compare({});
    return { first, after: compare({ texts: [...first.texts, ...first.numbers], places: [...first.blocked, ...first.unproven], ...(asNumber ? { numbers: first.numbers } : {}) }) };
  };

  test.each([
    ["a header", inHeader, sent({ headers: { "X-App-Id": app } })],
    ["a header with capitals", asking({ headers: { "X-App-Id": app } }), sent({ headers: { "x-app-id": app } })],
    ["an address that somebody opened", asking({ query: [{ name: "app", value: app }] }), [{ id: "opened", end: "done", captures: [{ action: { kind: "navigate", address: `${site}/api/conversations/x/messages?app=${app}` }, requests: [] }] }] as ReadonlyArray<TaskRecording>],
    ["the proof of a press", { ...recipe, presses: { send: { origin: site, path: "/send", proof: { path: "/sent", query: [{ name: "app", value: app }], shows: { select: "b" } } } } } as unknown as RecipeDocument, [...sent({ address: `${site}/sent?app=${app}` }), ...sent({ address: `${site}/send` })]],
    ["the query", asking({ query: [{ name: "app", value: app }] }), inAddress(`app=${app}`)],
    ["a part of a structured value", asking({ query: [{ name: "by", tuple: { app } }] }), inAddress(`by=(app:${app})`)],
    ["a text beside a slot", asking({ query: [{ name: "by", value: `{"app":"${app}","of":"{conversation}"}` }] }), inAddress(`by=${encodeURIComponent(`{"app":"${app}","of":"x"}`)}`)],
    ["a body", asking({ body: { kind: "json", value: { by: [{ app }] } } }, posting), sent({ method: "POST", sent: complete(JSON.stringify({ by: [{ app }] })) })],
    ["a form", asking({ body: { kind: "form", fields: { app } } }, posting), sent({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, sent: complete(`app=${app}`) })],
    ["the map of a slot", asking({ query: [{ name: "by", value: "{by}" }], slots }), inAddress(`by=${app}`)],
  ])("is clear at a long number in %s that a recording shows there, once a person accepted it on its own", (_, of, recordings) => {
    const { first, after } = acceptedWith(of, recordings, false);
    expect(first).toMatchObject({ isClear: false, unproven: [], final: [], numbers: [{ kind: "constant", question: "Is this a number of the website or of a person?" }] });
    expect(first.numbers[0]?.marks[0]).toBe("long number");
    expect(first.texts.filter(({ text }) => text.includes(app))).toEqual([]);
    expect(after).toMatchObject({ isClear: false, texts: [], numbers: first.numbers });
    expect(acceptedWith(of, recordings, true).after).toMatchObject({ isClear: true, numbers: [] });
  });

  const header = sent({ headers: { "x-app-id": app } });
  const { description = "" } = recipe.tools["list_messages"] ?? {};
  test.each([
    ["another header", inHeader, sent({ headers: { "x-other": app } })],
    ["another request", inHeader, sent({ address: `${site}/api/conversations/x/people`, headers: { "x-app-id": app } })],
    ["a longer address", inHeader, sent({ address: `${site}/api/conversations/x/messages/older`, headers: { "x-app-id": app } })],
    ["another website", inHeader, sent({ address: "https://other.example/api/conversations/x/messages", headers: { "x-app-id": app } })],
    ["another method", inHeader, sent({ method: "POST", headers: { "x-app-id": app } })],
    ["no request", inHeader, []],
    ["another field of the query for a map", asking({ query: [{ name: "by", value: "{by}" }], slots }), inAddress(`to=${app}`)],
  ])("stays open at a long number that a recording shows in %s", (_, of, recordings) => {
    expect(acceptedWith(of, recordings, true)).toMatchObject({ first: { numbers: [] }, after: { isClear: false, final: expect.arrayContaining([expect.objectContaining({ file: "recipe.json", value: app })]) } });
  });

  test.each([
    ["a description", { ...inHeader, tools: described(`${description} ${app}`).tools }, invented, {}],
    ["a key", { ...inHeader, operations: { listMessages: { ...inHeader.operations["listMessages"], output: { schema: { type: "object", properties: { [app]: { type: "string" } } } } } } } as RecipeDocument, invented, {}],
    ["a constant of a reply", { ...inHeader, operations: { listMessages: { ...inHeader.operations["listMessages"], output: { schema: { type: "object", properties: { app: { const: app } } } } } } } as RecipeDocument, invented, {}],
    ["a key of a case", inHeader, casesOf([{ input: { [app]: true } }]), {}],
    ["the id of a case", inHeader, casesOf([{ id: app, input: {} }]), {}],
    ["the README", inHeader, invented, { "README.md": `Uses ${app}.` }],
  ])("stays open at a long number in %s, also when a recorded request has it", (_, of, cases, others) => {
    const { after } = acceptedWith(of, header, true, cases, others);
    expect(after.isClear).toBe(false);
    expect(after.final.some(({ value }) => value.includes(app))).toBe(true);
  });

  test("is clear at a size that a recording shows, and names its two spellings once", () => {
    const sized = described("Reads 501-1000 alone.");
    const { first, after } = acceptedWith(sized, noted({ size: "501-1000" }), false);
    expect(first.blocked).toEqual([{ file: "recipe.json", at, value: "501-1000" }]);
    expect(after).toMatchObject({ isClear: true, final: [] });
  });

  test.each([
    ["a mail address", "odalys@example.org"],
    ["a number of 7 digits", "4915117"],
    ["a phone number with gaps", "+49 170 123-4567"],
  ])("stays blocked by %s that a person accepted for its place", (_, value) => {
    const recordings = noted({ value });
    const { blocked } = withPlaces(described(`Reads ${value}.`), [], recordings);
    const after = withPlaces(described(`Reads ${value}.`), blocked, recordings);
    expect(after.isClear).toBe(false);
    expect(after.final).toContainEqual({ file: "recipe.json", at, value: value.toLowerCase() });
  });

  test("passes the drawing of an icon that a recorded page has too", () => {
    const page = holding(complete(`<button>${icon}</button><script>x("http://www.w3.org/2000/svg","0 0 24 24","M4 4h16v16H4Z")</script>`));
    expect(against(page, recipe)).toMatchObject({ isClear: true, blocked: [] });
  });

  test.each([
    ["a name with a small word", noted({ text: "yesterday Anna von Berg asked" }), "Anna von Berg"],
    ["a name with an initial", noted({ text: "yesterday John F. Carver asked" }), "John F. Carver"],
    ["an apostrophe that a page writes as a word", holding(complete("<p>Sinead O&rsquo;Brien</p>")), "Sinead O'Brien"],
    ["wide letters", noted({ name: "\uFF2F\uFF44\uFF41\uFF4C\uFF59\uFF53 \uFF22\uFF52\uFF41\uFF4E\uFF44\uFF54" }), stranger],
    ["a word that a page may break", holding(complete("<p>Garten&shy;haus&shy;schl&uuml;ssel</p>")), "Gartenhausschlüssel"],
  ])("is blocked by %s", (_, recordings, value) => {
    expect(against(recordings, described(`Reads ${value}.`)).blocked).toEqual([{ file: "recipe.json", at, value: value.toLowerCase() }]);
  });

  test.each([
    ["a name among other words in capitals", "SEPA TRANSFER TAMSIN VALE RENT JANUARY", person],
    ["a name after a title in capitals", "MR TAMSIN VALE", person],
    ["a name with the last word first", "Vale, Tamsin", person],
    ["a name after a greeting", "Hi Tamsin Vale, are you there", person],
    ["another hyphen", "Anna\u2011Lena Brandt", "Anna-Lena Brandt"],
    ["another apostrophe", "Sinead O\u2019Brien", "Sinead O'Brien"],
    ["a plain apostrophe", "Sinead O'Brien", "Sinead O\u2019Brien"],
  ])("is blocked by %s", (_, text, name) => {
    expect(against(noted({ text }), described(`Reads what ${name} wrote.`)).blocked).toEqual([{ file: "recipe.json", at, value: name.toLowerCase().replace("\u2019", "'") }]);
  });

  test.each(["", "\\", "\\u00", "\\\\"])("is blocked by a text from the JSON inside a cut text that ends with %p", (end) => {
    const text = `{"state":${JSON.stringify(JSON.stringify([{ by: remark }, { text: "later" }])).slice(0, -12)}${end}`;
    expect(against(holding({ state: "cut", text }), described(`Reads the lines of ${remark}.`)).blocked).toEqual([{ file: "recipe.json", at, value: remark }]);
  });

  test("reads a long form in little time", () => {
    const sent = { state: "complete", text: `q=${encodeURIComponent('{"a":1},').repeat(14_000)}` } as const;
    const form: TaskRecording = { id: "form", end: "done", captures: [{ action: { kind: "click" }, requests: [{ ...answered(`${site}/log`, {}), method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, sent }] }] };
    const from = performance.now();
    against([form], recipe);
    expect(performance.now() - from).toBeLessThan(5_000);
  });

  test("compares a page of one long line with many cases in little time", () => {
    const entries = Array.from({ length: 6_000 }, (_, index) => ({ url: `${site}/api/conversations/2-${index}x/messages`, text: `line ${index}` }));
    const page = holding(complete(`<script>window.state=${JSON.stringify(entries)}</script>`));
    const declared = Array.from({ length: 300 }, (_, index) => `standin${index}`);
    const cases = casesOf(declared.map((name) => ({ input: { conversation: name }, exchanges: [{ request: { url: `${site}/api/conversations/${name}/messages` } }] })));
    const from = performance.now();
    folderCheck({ recipe, cases, icon, others: {}, standIns: declared }, page, noRandom);
    expect(performance.now() - from).toBeLessThan(5_000);
  });
});
