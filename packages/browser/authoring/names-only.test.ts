import { describe, expect, test } from "bun:test";
import type { RedactedText } from "@ownmcp.dev/core/redact";
import { Effect } from "effect";
import { makeMarks } from "./marks.ts";
import { namesOnly } from "./names-only.ts";
import type { StoredEntry } from "./taught.ts";

const key = (fill: number) => ({ label: "kept", key: new Uint8Array(32).fill(fill) });

const shortened = (entry: StoredEntry, used: ReadonlyArray<string> = [], held = key(1)) => Effect.runPromise(namesOnly({ marks: makeMarks(undefined, undefined, held), isUsed: (name) => used.includes(name) })(entry));

const complete = (text: string) => ({ state: "complete", text: text as RedactedText }) as const;

const written = ({ received }: StoredEntry) => (received !== undefined && "text" in received ? received.text : "");

const people = ["Anna Arendt", "Bela Bartok", "Clara Schumann"];

describe("the names that stay of an old entry", () => {
  test("hold no person of a map, whatever its size, and keep each name that a recipe uses", async () => {
    for (const count of [1, 2, 3]) {
      const byPerson = Object.fromEntries(people.slice(0, count).map((name) => [name, { city: `${name} City` }]));
      const text = written(await shortened({ kind: "request", detail: {}, received: complete(JSON.stringify({ byPerson })) }, ["byPerson", "city"]));
      expect([people.some((name) => text.includes(name)), text.includes('"byPerson"'), text.includes('"city"')]).toEqual([false, true, true]);
    }
  });

  test("hold no value of an address, a header, a form, a cookie or an action", async () => {
    const word = "harbor-lights";
    const entries: ReadonlyArray<StoredEntry> = [
      { kind: "request", detail: { reference: 3, method: "POST", status: 200, address: `https://shop.example/${word}/items?text=${word}#${word}`, headers: { sent: { "x-note": word } }, cookies: [word] }, sent: complete(`text=${word}&page=2`), received: complete(`Hello ${word}`) },
      { kind: "cookie", detail: { by: "reply", change: "set", name: word, value: word, domain: `${word}.example`, path: `/${word}`, httpOnly: true } },
      { kind: "navigate", detail: { address: `https://shop.example/${word}` } },
      { kind: "click", detail: { role: "button", name: word, selector: `#${word}` } },
      { kind: "later version", detail: { [word]: word } },
    ];
    const kept = await Promise.all(entries.map((entry) => shortened(entry)));
    expect(JSON.stringify(kept)).not.toContain(word);
    expect(kept.map(({ kind, detail }) => [kind, Object(detail).reference, Object(detail).method, Object(detail).status, Object(detail).change, Object(detail).role])).toEqual([["request", 3, "POST", 200, undefined, undefined], ["cookie", undefined, undefined, undefined, "set", undefined], ["navigate", undefined, undefined, undefined, undefined, undefined], ["click", undefined, undefined, undefined, undefined, "button"], ["later version", undefined, undefined, undefined, undefined, undefined]]);
  });

  test("show an equal value as equal in the account, as another one under another key, and a short one without a mark", async () => {
    const entry = { kind: "request", detail: {}, received: complete(JSON.stringify({ one: "harbor-lights", two: "harbor-lights", three: "no" })) };
    const marksIn = async (held: ReturnType<typeof key>) => Object.values(JSON.parse(written(await shortened(entry, ["one", "two", "three"], held))));
    const [first, again, other] = [await marksIn(key(1)), await marksIn(key(1)), await marksIn(key(2))];
    expect([first[0] === first[1], String(first[2]).includes("value:k"), again, other[0] === first[0]]).toEqual([true, false, first, false]);
  });

  test("tell the parts of a path apart, short ones too, by another number than a value has", async () => {
    const addresses = ["https://shop.example/api/cart", "https://shop.example/api/user"];
    const entryOf = (address: string): StoredEntry => ({ kind: "navigate", detail: { address: `${address}/harbor-lights?note=harbor-lights` } });
    const shownOf = async (address: string) => String(Object((await shortened(entryOf(address), ["note"])).detail).address);
    const [cart = "", user = ""] = await Promise.all(addresses.map(shownOf));
    const partsIn = (address: string) => [...address.matchAll(/\[path:(\d+)\]/gu)].map(([, number]) => number);
    const [first, second, value] = partsIn(cart);
    expect([partsIn(cart).length, partsIn(user)[0] === first, partsIn(user)[1] === second, cart.includes(`[value:kept:${value}]`), /note=\[value:kept:\d+\]$/u.test(cart)]).toEqual([3, true, false, false, true]);
  });

  test("keep the numbers of a path that has them already", async () => {
    const address = "https://shop.example/[path:1]/[path:2]";
    expect((await shortened({ kind: "navigate", detail: { address } })).detail).toEqual({ address });
  });

  test("take no more room than a body may have", async () => {
    const numbers = JSON.stringify(Array.from({ length: 100_000 }, (_, at) => ({ [`n${at}`]: 1 })));
    const copy = written(await shortened({ kind: "request", detail: {}, received: complete(numbers) }));
    expect([copy.length, copy.startsWith('[{"[value:short]":"[value:short]"}'), copy.endsWith("[cut]")]).toEqual([1_048_576, true, true]);
  });

  test.each([
    ["a text", "cut", '{"note":"harbor-lights","Anna Are'],
    ["an outline", "outline", '{"Anna Arendt":"[value:kept:1]","Bela Bar[cut]'],
    ["the outline of a form", "outline", "Anna=[value:kept:1]&Bela[cut]"],
  ] as const)("say that %s was cut before, and hold no name of it", async (_, state, text) => {
    const once = await shortened({ kind: "request", detail: {}, received: { state, text: text as RedactedText } });
    expect([written(once).endsWith("[cut]"), /Anna|Bela|harbor|note/u.test(written(once))]).toEqual([true, false]);
    expect(await shortened(once)).toEqual(once);
  });

  test("leave an entry as it is when it is shortened again", async () => {
    const once = await shortened({ kind: "request", detail: { address: "https://shop.example/people/harbor-lights?text=quiet-morning" }, received: complete(JSON.stringify({ "Anna Arendt": { note: "harbor-lights" } })) });
    expect(await shortened(once)).toEqual(once);
  });
});
