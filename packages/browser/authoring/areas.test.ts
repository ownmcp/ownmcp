import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type Comparison, type Custodian, CustodianUnavailable, establish, memoryCustodian } from "@ownmcp.dev/core/redact";
import { pictureSecret } from "@ownmcp.dev/fixture-site";
import { Effect, Exit, Option } from "effect";
import { longestTurn, noticed } from "../test/turns.ts";
import { type Answers, areasOver, readingOf } from "./areas.ts";
import { documentsOf } from "./drawn.ts";
import { makeMarks } from "./marks.ts";
import type { NoPicture } from "./no-picture.ts";
import type { Page } from "./page.ts";
import { makeRedacted } from "./snapshot.ts";
import { type Box, viewOf } from "./view.ts";

type Written<A> = { -readonly [K in keyof A]: Written<A[K]> };

interface Recorded {
  readonly metrics: { readonly layoutViewport: { readonly clientWidth: number }; readonly cssVisualViewport: { readonly pageY: number } };
  readonly snapshot: {
    readonly documents: ReadonlyArray<{
      readonly nodes: { readonly parentIndex: ReadonlyArray<number>; readonly nodeName: ReadonlyArray<number>; readonly nodeValue: ReadonlyArray<number>; readonly backendNodeId: ReadonlyArray<number>; readonly attributes: ReadonlyArray<ReadonlyArray<number>> };
      readonly layout: { readonly nodeIndex: ReadonlyArray<number>; readonly styles: ReadonlyArray<ReadonlyArray<number>>; readonly bounds: ReadonlyArray<ReadonlyArray<number>>; readonly text: ReadonlyArray<number> };
      readonly textBoxes: { readonly layoutIndex: ReadonlyArray<number>; readonly bounds: ReadonlyArray<ReadonlyArray<number>> };
    }>;
    readonly strings: ReadonlyArray<string>;
  };
}

const recorded = (): Written<Record<"one" | "two" | "moved", Recorded>> =>
  JSON.parse(readFileSync(new URL("./areas.recorded.json", import.meta.url), "utf8").replaceAll("{secret}", pictureSecret).replaceAll("{first}", pictureSecret.slice(0, 8)).replaceAll("{second}", pictureSecret.slice(8)));

const custodian = memoryCustodian("accounts", [{ value: pictureSecret, identified: true }]);

interface Given {
  readonly comparison?: Comparison;
  readonly given?: Custodian;
  readonly page?: Partial<Page>;
  readonly textsAt?: (lines: ReadonlyArray<Box>) => ReadonlyArray<Box>;
}

const watch = {};

const agreeing = ({ metrics, snapshot }: Answers, textsAt: Given["textsAt"] = (lines) => lines): Effect.Effect<Page, NoPicture> =>
  Effect.gen(function* () {
    const [drawn] = yield* documentsOf(snapshot, yield* viewOf(metrics));
    const places = new Map(drawn?.laid.map(({ node, box, text, lines }) => [drawn.identity(node), text === undefined ? [box] : textsAt(lines)]));
    return { watch, drawnAmong: () => Effect.succeed([]), areClear: (texts, isChanged) => Effect.forEach(texts, ({ text }) => Effect.map(isChanged(text), (isOther) => !isOther)), placesOf: (nodes) => Effect.succeed(nodes.map(({ node }) => places.get(node) ?? [])), withoutPseudo: () => Effect.void, withinLines: () => Effect.void };
  });

const read = (answers: Answers, { comparison, given = custodian, page: other, textsAt }: Given = {}) =>
  Effect.gen(function* () {
    const { page } = yield* makeRedacted({ required: ["accounts"], custodians: Effect.succeed([custodian]), marks: makeMarks("s") });
    return yield* readingOf(answers, { comparison: comparison ?? (yield* establish(["accounts"], [given])), page }, { ...(yield* agreeing(answers, textsAt)), ...other });
  });

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const refusal = async (...given: Parameters<typeof read>) => Option.getOrUndefined(Exit.findErrorOption(await run(Effect.exit(read(...given)))));

const failingOn = (isHeld: (text: string) => boolean): Custodian => ({ id: "accounts", find: (text) => (isHeld(text) ? Effect.fail(new CustodianUnavailable({ custodian: "accounts" })) : Effect.succeed([])) });

describe("the areas of a recorded page", () => {
  test("are the split credential, both parts of the name of a button, both fields and the photo", async () => {
    const { areas } = await run(read(recorded().one));
    expect(areas.map(({ reason }) => reason)).toEqual(["text", "text", "text", "text", "field", "password", "picture"]);
  });

  test("stand at the same place on a screen of 1 and of 2", async () => {
    const [one, two] = [(await run(read(recorded().one))).areas, (await run(read(recorded().two))).areas];
    const far = one.flatMap((area, index) => (["x", "y", "width", "height"] as const).filter((side) => !(Math.abs(area[side] - (two[index]?.[side] ?? NaN)) <= 1.5)).map((side) => [index, side, area[side], two[index]?.[side]]));
    expect([one.length === two.length, far]).toEqual([true, []]);
  });

  test("reach past the lines of a text by a tenth of their height", async () => {
    const answers = recorded().one;
    const [area] = (await run(read(answers))).areas;
    const lines = answers.snapshot.documents[0]?.textBoxes.bounds.map(([, , , height = 0]) => height) ?? [];
    expect(lines.some((height) => Math.abs((area?.height ?? 0) - 1.2 * height) < 0.01)).toBe(true);
  });

  test("cover the whole way of the photo when it moves between two readings", async () => {
    const { two, moved } = recorded();
    const way = areasOver(await run(read(two)), await run(read(moved)))?.filter(({ reason }) => reason === "picture").at(-1);
    expect(way).toMatchObject({ x: 10, y: 320, width: 160, height: 40 });
  });

  test("are missing when nobody watched the page from the first reading to the second", async () => {
    const { one } = recorded();
    const [first, second, other] = [await run(read(one)), await run(read(one)), await run(read(one, { page: { watch: {} } }))];
    expect([areasOver(first, second), areasOver(first, other)]).toEqual([first.areas, undefined]);
  });
});

describe("a page without areas", () => {
  test.each([
    ["the custodian is missing", { comparison: { _tag: "Unavailable", custodian: "accounts" } as const }],
    ["the custodian stops answering", { given: failingOn((text) => text !== "") }],
  ])("says that %s", async (_, given) => {
    expect(await refusal(recorded().one, given)).toMatchObject({ _tag: "NoPicture", reason: "comparison" });
  });

  test.each<[string, NonNullable<Given["textsAt"]>]>([
    ["elsewhere", (lines) => lines.map((line) => ({ ...line, x: line.x + 300 }))],
    ["nowhere", () => []],
  ])("says place when the page draws its texts %s", async (_, textsAt) => {
    expect(await refusal(recorded().one, { textsAt })).toMatchObject({ _tag: "NoPicture", reason: "place" });
  });

  test.each<[string, Partial<Page>]>([
    ["failed", { placesOf: () => Effect.die(new Error("The page is gone.")) }],
  ])("says %s when the page answers otherwise", async (reason, page) => {
    expect(await refusal(recorded().one, { page })).toMatchObject({ _tag: "NoPicture", reason });
  });

  test.each<[string, (answers: Written<Recorded>) => unknown]>([
    ["no documents", ({ snapshot }) => (snapshot.documents = [])],
    ["a text without its box", ({ snapshot }) => snapshot.documents[0]?.textBoxes.bounds.pop()],
    ["an element without its box", ({ snapshot }) => snapshot.documents[0]?.layout.bounds.splice(0, 1, [])],
    ["a page without a width", ({ metrics }) => (metrics.layoutViewport.clientWidth = 0)],
  ])("fails for an answer with %s", async (_, spoil) => {
    const answers = recorded().one;
    spoil(answers);
    expect(await refusal(answers)).toMatchObject({ _tag: "NoPicture", reason: "failed" });
  });
});

const lengthened = (answers: Written<Recorded>, texts: number) => {
  const { documents, strings } = answers.snapshot;
  const [document] = documents;
  if (document === undefined) return answers;
  const { nodes, layout, textBoxes } = document;
  const model = textBoxes.layoutIndex[0] ?? 0;
  const [node, [x = 0, y = 0, width = 0, height = 0]] = [layout.nodeIndex[model] ?? 0, layout.bounds[model] ?? []];
  for (let index = 0; index < texts; index += 1) {
    const text = strings.push(`line ${index} of a long page`) - 1;
    layout.nodeIndex.push(nodes.parentIndex.push(nodes.parentIndex[node] ?? 0) - 1);
    nodes.nodeName.push(nodes.nodeName[node] ?? 0);
    nodes.nodeValue.push(text);
    nodes.backendNodeId.push(100_000 + index);
    nodes.attributes.push([]);
    layout.styles.push([]);
    layout.text.push(text);
    const box = [x, y + 30 * index, width, height];
    textBoxes.layoutIndex.push(layout.bounds.push(box) - 1);
    textBoxes.bounds.push(box);
  }
  return answers;
};

test("a page with 30,000 texts holds the thread for less than the 100 ms that a person notices", async () => {
  const answers = lengthened(recorded().one, 30_000);
  await run(read(answers));
  expect(await longestTurn(() => run(read(answers)))).toBeLessThan(noticed);
});

test("a page with 4,000 equal credentials holds the thread for less than that too", async () => {
  const answers = recorded().one;
  const [document] = answers.snapshot.documents;
  if (document === undefined) throw new Error("The recorded page has no document.");
  const model = document.textBoxes.layoutIndex[0] ?? 0;
  const from = document.layout.nodeIndex[model] ?? 0;
  const text = answers.snapshot.strings.push(pictureSecret) - 1;
  const count = 4_000;
  const at = (index: number): Array<number> => [20, 100 + 30 * index, 200, 20];
  for (let index = 0; index < count; index += 1) {
    const { nodes, layout, textBoxes } = document;
    layout.nodeIndex.push(nodes.parentIndex.push(nodes.parentIndex[from] ?? 0) - 1);
    nodes.nodeName.push(nodes.nodeName[from] ?? 0);
    nodes.nodeValue.push(text);
    nodes.backendNodeId.push(100_000 + index);
    nodes.attributes.push([]);
    layout.styles.push([]);
    layout.text.push(text);
    textBoxes.layoutIndex.push(layout.bounds.push(at(index)) - 1);
    textBoxes.bounds.push(at(index));
  }
  await run(read(answers));
  expect(await longestTurn(() => run(read(answers)))).toBeLessThan(noticed);
});
