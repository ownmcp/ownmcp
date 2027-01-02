import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkLogo } from "../../format/brand.ts";
import type { RecipeDocument } from "../../format/document.ts";
import { type Accepted, type Exposed, folderCheck, type PublicText } from "../../format/draft/exposed.ts";
import type { TaskRecording } from "../../format/draft/recorded.ts";
import type { Json } from "../../format/source.ts";
import { written } from "../test/feed.ts";
import { randomIn } from "./marks.ts";

const full = JSON.parse(readFileSync(new URL("../../../fixtures/site/recipe/recipe.json", import.meta.url), "utf8")) as RecipeDocument;
const [listMessages, tool] = [full.operations["listMessages"], full.tools["list_messages"]];
if (listMessages === undefined || tool === undefined) throw new Error("The test site lists messages.");

const token = written("pQ9xT3vB7", "nI2kLm4R");
const encoded = [...token].map((letter) => `%${letter.charCodeAt(0).toString(16)}`).join("");
const origin = "http://127.0.0.1:8787";
const icon = '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4Zm12.5 3.25a4 4 0 1 0 0 8"/></svg>';
const recording: TaskRecording = {
  id: "one",
  end: "done",
  captures: [
    {
      action: { kind: "click" },
      requests: [{ method: "GET", address: `${origin}/api/conversations/x/messages`, status: 200, headers: { authorization: "Bearer [value:qwrtz:1]" }, sent: { state: "absent" }, received: { state: "complete", text: '{"token":"[value:qwrtz:1]"}' } }],
    },
  ],
};

interface Folder {
  readonly header?: string;
  readonly description?: string;
  readonly aliases?: Readonly<Record<string, string>>;
  readonly cases?: Json;
  readonly image?: string;
}

const casesOf = (cases: Json): Json => ({ format: "ownmcp.cases", version: 1, cases });
const running = (text: string): PublicText => ({ kind: "text", text });
const folderWith = ({ header = "Bearer {token}", description = tool.description, aliases = {}, cases = casesOf([]), image = icon }: Folder) => {
  const recipe = { ...full, pages: {}, presses: {}, operations: { listMessages: { ...listMessages, request: { headers: { authorization: header } } } }, tools: { list_messages: { ...tool, description, aliases } } } as RecipeDocument;
  return { recipe, cases, icon: image, others: {}, standIns: [] };
};
const { texts: known } = folderCheck(folderWith({}), [recording], randomIn);
const checked = (folder: Folder, texts: ReadonlyArray<PublicText> = [], further: ReadonlyArray<TaskRecording> = [], places: ReadonlyArray<Exposed> = []) => folderCheck(folderWith(folder), [recording, ...further], randomIn, { texts: [...known, ...texts], places });
const waiting = (folder: Folder) => checked(folder).texts.map(({ text, marks }) => [text, marks]);

describe("a token that the recording holds only as a mark", () => {
  test("is the only reason why this folder is not clear", () => {
    expect(checked({})).toMatchObject({ isClear: true, blocked: [], unproven: [], texts: [] });
  });

  test.each([
    ["percent-encoded JSON", encodeURIComponent(JSON.stringify({ token }))],
    ["JSON", JSON.stringify({ token })],
    ["percent-encoded braces", `%7B${token}%7D`],
  ])("blocks the folder in a header with %s", (_, header) => {
    expect(checked({ header })).toMatchObject({ isClear: false, unproven: [{ at: "operations.listMessages.request.headers.authorization", value: header }] });
  });

  const open: TaskRecording = { id: "two", end: "done", captures: [{ action: { kind: "click" }, requests: [{ method: "GET", address: `${origin}/api/keys`, status: 200, headers: {}, sent: { state: "absent" }, received: { state: "complete", text: JSON.stringify({ token }) } }] }] };

  test("stays blocked when a recording shows it openly and a person accepted it for its place", () => {
    const description = `Lists messages, such as ${token}.`;
    const { blocked } = checked({ description }, [], [open]);
    expect(blocked).toMatchObject([{ at: "tools.list_messages.description", value: token.toLowerCase() }]);
    expect(checked({ description }, [running(description)], [open], blocked)).toMatchObject({ isClear: false, texts: [], blocked, final: blocked.map((one) => ({ ...one })) });
    const header = `Bearer ${token}`;
    const { unproven } = checked({ header });
    expect(checked({ header }, [{ kind: "constant", text: header }], [], unproven)).toMatchObject({ isClear: false, texts: [], unproven, final: unproven.map((one) => ({ ...one })) });
  });

  test("has a mark in an alias for a field called type and in a reference", () => {
    for (const text of [`#/${token}`, `#/people/${token}`]) expect([waiting({ aliases: { type: text } })[0], waiting({ aliases: { $ref: text } })[0]]).toEqual([[text, [token]], [text, [token]]]);
  });

  test("has a mark in an attribute of the icon that usually holds the drawing", () => {
    for (const name of ["d", "points", "viewBox", "transform"]) expect(waiting({ image: icon.replace("<path", `<g ${name}="${token}"/><g transform="translate(12.5 3) rotate(45)"/><path`) })).toEqual([[`${name}="${token}"/`, [token]]]);
  });

  describe.each([["plain", token], ["percent-encoded", encoded]])("%s", (_, value) => {
    test("blocks the folder in a header", () => {
      expect(checked({ header: `Bearer ${value}` })).toMatchObject({ isClear: false, unproven: [{ file: "recipe.json", at: "operations.listMessages.request.headers.authorization" }] });
    });

    test("blocks the folder in a case", () => {
      expect(checked({ cases: casesOf([{ input: { conversation: value } }]) })).toMatchObject({ isClear: false, unproven: [{ file: "cases.json", at: "cases.0.input.conversation" }] });
    });

    test("has a mark in a description, an alias, the name of a field and the icon, until a person has accepted the text", () => {
      const description = `Lists messages, such as ${value}.`;
      expect(waiting({ description })).toEqual([[description, ["messages", token]]]);
      expect(checked({ description }, [running(description)])).toMatchObject({ isClear: true });
      expect(waiting({ aliases: { thread: value } })).toContainEqual([value, [token]]);
      expect(waiting({ cases: casesOf([{ [value]: true }]) })).toEqual([[value, [token]]]);
      expect(waiting({ image: icon.replace("<path", `<title>${value}</title><path`) })).toEqual([[value, [token]]]);
    });
  });
});

describe("a recording of a whole website", () => {
  const logo = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4Z"/></svg>';
  const data = { viewer: { firstName: "Tamsin", lastName: "Vale", ttl: 3600 }, labels: { notFound: "Nothing here", send_message: "Send message" } };
  const page = `<!doctype html>
<html lang="en">
<head><title>Inbox | Lakeside</title><meta name="csrf-token" content="[value:qwrtz:1]"><link rel="icon" href="/icon.svg"></head>
<body>
<nav><a href="/inbox"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><path d="M4 4h16v16H4Z"/></svg><span>Inbox</span></a><a href="/people/tamsin-vale-48151623">Tamsin Vale</a></nav>
<h1>Good morning, Tamsin</h1><button aria-label="New message">New message</button>
<script>window.state = ${JSON.stringify(data)};</script>
<script>fetch("/api/seen", { "headers": { "Content-Type": "application/json", "X-CSRF-Token": "[value:qwrtz:1]" } });</script>
<code>${JSON.stringify(data).replaceAll('"', "&quot;")}</code>
</body>
</html>`;
  const reply = { messages: [{ id: 7, sentAt: "2026-12-30T08:15:00Z", author: { name: "Odalys Brandt", avatar: "/media/a1b2c3d4e5f6a7b8.png" }, text: "See you at the lake on Friday" }], next: null };
  const headers = { "x-csrf-token": "[value:qwrtz:1]", "content-type": "application/json" };
  const visit: TaskRecording = {
    id: "visit",
    end: "done",
    captures: [
      {
        action: { kind: "navigate", address: `${origin}/inbox` },
        requests: [
          { method: "GET", address: `${origin}/inbox`, status: 200, headers: {}, sent: { state: "absent" }, received: { state: "complete", text: page } },
          { method: "GET", address: `${origin}/api/conversations/x/messages`, status: 200, headers, sent: { state: "absent" }, received: { state: "complete", text: JSON.stringify(reply) } },
        ],
      },
    ],
  };
  const folder = (description: string): RecipeDocument => ({
    ...full,
    pages: {},
    presses: {},
    operations: { listMessages: { ...listMessages, request: { headers: { "x-csrf-token": "{csrf}", "content-type": "application/json" }, slots: { csrf: { from: "auth", value: "csrf" } } } } },
    tools: { list_messages: { ...tool, description } },
  });
  const compared = (description: string, accepted: Accepted = {}) => folderCheck({ recipe: folder(description), cases: casesOf([]), icon: logo, others: {}, standIns: [] }, [visit], randomIn, accepted);

  test("leaves a person a list of texts, and the folder is clear once they accepted it", () => {
    const description = "Lists the messages of one conversation.";
    const { isClear, blocked, unproven, texts, uncompared, final } = compared(description);
    expect(checkLogo(new TextEncoder().encode(logo))).toEqual([]);
    expect({ isClear, unproven, uncompared, final }).toEqual({ isClear: false, unproven: [], uncompared: [], final: [] });
    expect([...new Set(blocked.map(({ value }) => value))].toSorted()).toEqual(["content-type", "x-csrf-token"]);
    expect(texts.filter(({ marks }) => marks.length > 0).map(({ text }) => text)).toEqual(expect.arrayContaining([origin, "/api/conversations/{conversation}/messages", "application/json"]));
    expect(texts.length).toBeLessThan(100);
    expect(compared(description, { texts, places: blocked })).toMatchObject({ isClear: true, final: [] });
  });

  test.each(["Tamsin Vale", "Odalys Brandt", "48151623", "See you at the lake on Friday"])("is blocked by %s from the page or the reply", (value) => {
    expect(compared(`Lists messages, such as ${value}.`).blocked).toContainEqual({ file: "recipe.json", at: "tools.list_messages.description", value: value.toLowerCase() });
  });
});
