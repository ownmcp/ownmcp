import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { establish, memoryCustodian } from "@ownmcp.dev/core/redact";
import { BunServices } from "@effect/platform-bun";
import { FixtureSite, layerWith, pictureBodies, pictureSecret } from "@ownmcp.dev/fixture-site";
import { Effect, Exit, Fiber, Layer, ManagedRuntime, Option, Schema, Scope } from "effect";
import { type Area, areasOver, readingOf } from "../authoring/areas.ts";
import { bind, type Bound, worldOf, type World } from "../authoring/binding.ts";
import { snapshotAsked } from "../authoring/drawn.ts";
import { makeMarks } from "../authoring/marks.ts";
import type { Compared } from "../authoring/matching.ts";
import { type Page, pageOf } from "../authoring/page.ts";
import { type MaskedPicture, maskedPicture } from "../authoring/pixels.ts";
import { makeRedacted, readPage, type Shown, structureOf } from "../authoring/snapshot.ts";
import { makeTaught } from "../authoring/taught.ts";
import { type Box, clipOf, type View } from "../authoring/view.ts";
import { locate } from "../locator.ts";
import { legacyLayout } from "../profile.ts";
import { generation } from "../supervisor.ts";
import { data, opened, printSamplesAtTheEnd } from "./chrome.ts";

printSamplesAtTheEnd();

interface Screen {
  readonly scale?: number;
  readonly zoom?: number;
}

const isWindows = process.platform === "win32";

const screens: ReadonlyArray<Screen> = isWindows ? [{}] : [{ scale: 1 }, { scale: 2 }];

const zoomLevel = (zoom: number) => Math.log(zoom) / Math.log(1.2);

const startedOn = ({ scale, zoom }: Screen) =>
  Effect.gen(function* () {
    const directory = yield* data;
    const layout = legacyLayout(directory);
    const given = process.env["OWNMCP_TEST_CHROME"];
    const { executable } = given === undefined ? yield* locate : { executable: given };
    const scaled = path.join(directory, "scaled-chrome");
    if (scale !== undefined) writeFileSync(scaled, `#!/bin/sh\nexec "${executable}" --force-device-scale-factor=${scale} "$@"\n`, { mode: 0o755 });
    if (zoom !== undefined) {
      mkdirSync(path.join(layout.profile, "Default"), { recursive: true });
      writeFileSync(path.join(layout.profile, "Default", "Preferences"), JSON.stringify({ partition: { default_zoom_level: { x: zoomLevel(zoom) } } }));
    }
    return yield* generation({ executable: scale === undefined ? executable : scaled, layout, admission: Effect.void });
  });

const comparing: Effect.Effect<Compared> = Effect.gen(function* () {
  const custodian = memoryCustodian("accounts", [{ value: pictureSecret, identified: true }]);
  const { page, rows } = yield* makeRedacted({ required: ["accounts"], custodians: Effect.succeed([custodian]), marks: makeMarks("s"), taught: makeTaught() });
  return { comparison: yield* establish(["accounts"], [custodian]), page, rows };
});

const Shot = Schema.decodeUnknownEffect(Schema.Struct({ data: Schema.String }));

const written: Shown = { page: (text) => Effect.succeed(text), rows: () => new Map() };

const looking = (screen: Screen) =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const browser = yield* startedOn(screen);
    const page = yield* opened(browser, site.origin);
    const compared = yield* comparing;
    const call = (method: string, params: object = {}) => browser.call(method, params, page.sessionId);
    const inPage = <A, E>(use: (bound: Bound) => Effect.Effect<A, E>) => Effect.scoped(Effect.flatMap(bind({ generation: browser, current: Effect.succeed(Option.some(browser)), target: page.targetId, origin: site.origin }), use));
    const named = (world: World, shown: Shown) => Effect.map(Effect.flatMap(readPage(world), (read) => structureOf(read, shown)), (structure) => structure?.elements.map(({ name = "" }) => name) ?? []);
    const readOn = (asked: Page) =>
      Effect.gen(function* () {
        const metrics = yield* call("Page.getLayoutMetrics");
        const snapshot = yield* call("DOMSnapshot.captureSnapshot", snapshotAsked);
        return yield* readingOf({ metrics, snapshot }, compared, asked);
      });
    const watching = <A, E>(use: (read: ReturnType<typeof readOn>) => Effect.Effect<A, E>) => inPage((bound) => Effect.scoped(Effect.flatMap(pageOf(bound), (asked) => use(readOn(asked)))));
    return {
      call,
      version: browser.call("Browser.getVersion", {}),
      page,
      show: (name: string) =>
        Effect.gen(function* () {
          yield* page.evaluate(`location.href = ${JSON.stringify(`/picture/${name}`)}`);
          yield* page.until(`location.pathname === ${JSON.stringify(`/picture/${name}`)} && document.readyState === "complete"`);
        }),
      hidden: inPage((bound) =>
        Effect.gen(function* () {
          const world = yield* worldOf(bound);
          const [names, copies] = [yield* named(world, written), yield* named(world, compared)];
          return names.filter((name, index) => name !== copies[index]);
        }),
      ),
      read: watching((read) => read),
      watching,
      shoot: (view: View) => Effect.map(Effect.flatMap(call("Page.captureScreenshot", { format: "png", clip: clipOf(view) }), Shot), (shot) => shot.data),
    };
  });

type Looking = Effect.Success<ReturnType<typeof looking>>;

const hookWithin = 60_000;

const sharedChrome = (screen: Screen) => {
  const runtime = ManagedRuntime.make(Layer.mergeAll(BunServices.layer, layerWith({})));
  const scope = Scope.makeUnsafe();
  let shared: Looking | undefined;
  beforeAll(async () => {
    shared = await runtime.runPromise(Scope.provide(looking(screen), scope));
  }, hookWithin);
  afterAll(async () => {
    await runtime.runPromise(Scope.close(scope, Exit.void));
    await runtime.dispose();
  }, hookWithin);
  return <A, E>(use: (shared: Looking) => Effect.Effect<A, E>) => (shared === undefined ? Promise.reject(new Error("Chrome did not start.")) : runtime.runPromise(use(shared)));
};

const strong = 60;

type Pixel = readonly [red: number, green: number, blue: number];

const pixelsOf = ({ png, width, height }: MaskedPicture) => {
  const body = Buffer.from(png);
  const [channels, length] = [body[25] === 6 ? 4 : 3, body.readUInt32BE(33)];
  const rows = inflateSync(body.subarray(41, 41 + length));
  const pixel = (x: number, y: number): Pixel => {
    const from = y * (width * channels + 1) + 1 + x * channels;
    return [rows[from] ?? 0, rows[from + 1] ?? 0, rows[from + 2] ?? 0];
  };
  let [red, green, blue] = [0, 0, 0];
  const at = { left: width, top: height, right: 0, bottom: 0 };
  for (let row = 0; row < height; row += 1)
    for (let column = 0, from = row * (width * channels + 1) + 1; column < width; column += 1, from += channels) {
      const [one, two, three] = [rows[from] ?? 0, rows[from + 1] ?? 0, rows[from + 2] ?? 0];
      if (one - Math.max(two, three) > strong) {
        red += 1;
        [at.left, at.top, at.right, at.bottom] = [Math.min(at.left, column), Math.min(at.top, row), Math.max(at.right, column), Math.max(at.bottom, row)];
      } else if (two - Math.max(one, three) > strong) green += 1;
      else if (three - Math.max(one, two) > strong) blue += 1;
    }
  return { pixel, red, green, blue, at };
};

interface Seen {
  readonly verdict: string;
  readonly hides: boolean;
}

const seenOf = ({ show, hidden, read, shoot }: Looking, name: string) =>
  Effect.gen(function* () {
    yield* show(name);
    const hides = (yield* hidden).length > 0;
    return yield* Effect.gen(function* () {
      const reading = yield* read;
      const shot = yield* shoot(reading.view);
      const [before, after] = [pixelsOf(yield* maskedPicture(shot, reading.view, [])), pixelsOf(yield* maskedPicture(shot, reading.view, reading.areas))];
      const drawn = Math.max(before.red, before.blue);
      const verdict = drawn === 0 ? "nothing was drawn" : after.green === 0 ? "the control is hidden" : after.red > 0 ? `${after.red} of ${before.red} pixels open at ${JSON.stringify(after.at)}, areas ${JSON.stringify(reading.areas)}${hides ? " of a text that the structure hides" : ""}` : after.blue > 0 ? "kept" : "masked";
      return { verdict, hides } satisfies Seen;
    }).pipe(Effect.catchTag("NoPicture", ({ reason }) => Effect.succeed<Seen>({ verdict: `no picture: ${reason}`, hides })));
  });

const answersWhile = <A, E, B, F>(work: Effect.Effect<A, E>, other: Effect.Effect<B, F>) =>
  Effect.gen(function* () {
    const working = yield* Effect.forkChild(work);
    let answers = 0;
    while (working.pollUnsafe() === undefined) {
      yield* other;
      answers += 1;
    }
    yield* Fiber.join(working);
    return answers;
  });

const boxOn = ({ page }: Looking, selector: string) =>
  Effect.flatMap(
    page.evaluate(`(({ x, y, width, height }) => ({ x: x - visualViewport.offsetLeft, y: y - visualViewport.offsetTop, width, height }))(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`),
    Schema.decodeUnknownEffect(Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number })),
  );

const coloursIn = (picture: MaskedPicture, view: View, { x, y, width, height }: Box) => {
  const [scale, { pixel }, colours] = [picture.width / view.width, pixelsOf(picture), new Set<string>()];
  for (let row = Math.ceil(y * scale); row < (y + height) * scale - 1; row += 1) for (let column = Math.ceil(x * scale); column < (x + width) * scale - 1; column += 1) colours.add(pixel(column, row).join(" "));
  return [...colours];
};

const plain = "128 128 128";

const grown = ({ x, y, width, height }: Box, by: number): Box => ({ x: x - by, y: y - by, width: width + 2 * by, height: height + 2 * by });

const placed = (looked: Looking, name: string, prepare: Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* () {
    yield* looked.show(name);
    yield* prepare;
    const box = yield* boxOn(looked, "b");
    const reading = yield* looked.read;
    const shot = yield* looked.shoot(reading.view);
    const picture = yield* maskedPicture(shot, reading.view, reading.areas);
    const isInside = box.x > 0 && box.y > 0 && box.x + box.width < reading.view.width && box.y + box.height < reading.view.height;
    return { isInside, isDrawn: pixelsOf(yield* maskedPicture(shot, reading.view, [])).red > 0, colours: coloursIn(picture, reading.view, grown(box, 1.5)), open: pixelsOf(picture).red };
  });

const covered = { isInside: true, isDrawn: true, colours: [plain], open: 0 };

const hiddenTexts = new Set([
  "attributeBesideLabel",
  "closedBesideLabel",
  "firstLetterBesideLabel",
  "frameInNamedSection",
  "hiddenBesideLabel",
  "inertBesideLabel",
  "spokenBesideHidden",
  "nameFromAbove",
  "labelDrawnByContent",
  "labelInRow",
  "plain",
  "upperCase",
  "halfAbove",
  "newKey",
  "buttonName",
  "linkName",
  "blockName",
  "headingName",
  "captionName",
  "legendName",
  "labelName",
  "termName",
  "labelledName",
  "comment",
  "commentInText",
  "wordBreakInText",
  "beforeName",
  "afterName",
  "firstLetter",
  "before",
  "columnsInOneText",
  "splitByLineBreak",
  "svgCut",
  "svgAxis",
  "svgGroupScaled",
  "svgTextLength",
  "svgZoomed",
  "svgPartly",
  "svgStroke",
  "labelledHidden",
  "labelNotDrawn",
  "alternativeName",
  "titledName",
  "contentName",
  "chosenName",
  "roleName",
  "alternativeText",
  "svgText",
]);

const refusals = {
  tightFont: "place",
  tightFontBefore: "place",
  tightFontInLine: "place",
  tightFontDrawn: "place",
  tightLetters: "place",
  tightWords: "place",
  tightFontAroundSlot: "place",
  emphasis: "place",
  columns: "place",
  columnsScrolled: "place",
  columnsBefore: "place",
  columnsFar: "place",
  columnsFarOnLongPage: "place",
  iconName: "place",
  farShadow: "shadow",
  farReflection: "reflection",
  farFirstLineShadow: "shadow",
  farShadowInRoot: "shadow",
  farShadowOfSlot: "shadow",
  filterAroundInnerFrame: "filter",
  filterAroundObject: "filter",
  imageClippedFar: "place",
  selectClippedFar: "place",
  selectToStart: "place",
  listToStart: "place",
  textAreaClippedFar: "place",
  wideSelect: "place",
  lowSelect: "place",
  openList: "place",
  tightSelect: "place",
  tightNamedSelect: "place",
  imageBroken: "place",
  imageBrokenOnOpenPage: "place",
  imageStretched: "place",
  drawingFiltered: "filter",
  drawingFilteredOnFilteredPage: "filter",
  selectReversed: "place",
  imageCropped: "place",
  imageMoved: "place",
  imagePart: "place",
  imageCroppedSmall: "place",
  canvasCropped: "place",
  borderOutside: "place",
  longNames: "size",
  detailsFilter: "filter",
  detailsReflection: "reflection",
  detailsPicture: "reflection",
  shadow: "shadow",
  stroke: "stroke",
  filter: "filter",
  reflection: "reflection",
  filterInShadow: "filter",
  filterAroundFrame: "filter",
  filterAroundFrameAbove: "filter",
  filteredField: "filter",
  reflectedPicture: "reflection",
  backdrop: "backdrop",
  firstLineShadow: "shadow",
  selectionShadow: "shadow",
  targetTextShadow: "shadow",
  highlightShadow: "shadow",
  slotShadow: "shadow",
  spellingShadow: "shadow",
  firstLineFromAbove: "shadow",
  lyingPage: "shadow",
  initialLetter: "initial-letter",
  shadowFromAbove: "shadow",
  filterFromAbove: "filter",
  useFromAbove: "use",
  useOfSymbol: "use",
  useOfHidden: "use",
  useOfName: "use",
  patternOfText: "use",
  clipOfText: "use",
  maskOfText: "use",
  markerOfText: "use",
  useWithPrefix: "use",
  useOfTitled: "use",
  useOfLink: "use",
  useOfDefinition: "use",
  use: "use",
} satisfies Record<keyof typeof pictureBodies.refused, string>;

for (const screen of screens)
  describe(`a picture on a screen of ${screen.scale ?? "its own scale"}`, () => {
    const onChrome = sharedChrome(screen);

    const seenAs = (name: string) => onChrome((looked) => seenOf(looked, name));

    test("shows the control and one plain colour in place of the credential, with 2 pixels around it", async () => {
      const seen = await onChrome((looked) =>
        Effect.gen(function* () {
          yield* looked.show("plain");
          const reading = yield* looked.read;
          const [credential, control] = [yield* boxOn(looked, "b"), yield* boxOn(looked, "#control")];
          const picture = yield* maskedPicture(yield* looked.shoot(reading.view), reading.view, reading.areas);
          return { reasons: reading.areas.map(({ reason }) => reason), credential: coloursIn(picture, reading.view, grown(credential, 1.5)), control: coloursIn(picture, reading.view, grown(control, -1)) };
        }),
      );
      expect(seen).toEqual({ reasons: ["text"], credential: [plain], control: ["0 170 0"] });
    });

    test("covers the credential on a scrolled page", async () => {
      expect(await onChrome((looked) => placed(looked, "scrolled", looked.page.evaluate("scrollTo(40, 150)")))).toEqual(covered);
    });

    test.each(Object.keys(pictureBodies.text))("masks the text %s", async (name) => {
      expect(await seenAs(name)).toEqual({ verdict: "masked", hides: hiddenTexts.has(name) });
    });

    test("masks the hidden text below the marks of a first line, a picture that is not missing because Chrome reports no marks there", async () => {
      expect(await seenAs("emphasisInLine")).toEqual({ verdict: "masked", hides: true });
    });

    test.each(Object.keys({ ...pictureBodies.field, ...pictureBodies.picture }))("masks the field, label or picture %s", async (name) => {
      expect(await seenAs(name)).toMatchObject({ verdict: "masked" });
    });

    test.each(Object.keys(pictureBodies.kept))("leaves %s as it is", async (name) => {
      expect(await seenAs(name)).toMatchObject({ verdict: "kept" });
    });

    test.each(Object.entries(refusals))("is missing for %s, because of its %s", async (name, reason) => {
      expect(await seenAs(name)).toMatchObject({ verdict: `no picture: ${reason}` });
    });

    test("leaves only one line without gaps, at most 2 pixels high, open below a text that is underlined far below", async () => {
      const seen = await onChrome((looked) =>
        Effect.gen(function* () {
          yield* looked.show("underlined");
          const reading = yield* looked.read;
          const picture = yield* maskedPicture(yield* looked.shoot(reading.view), reading.view, reading.areas);
          const { red, at } = pixelsOf(picture);
          const high = at.bottom - at.top + 1;
          return { gaps: (at.right - at.left + 1) * high - red, isLow: red > 0 && high <= 2 * (picture.width / reading.view.width) };
        }),
      );
      expect(seen).toEqual({ gaps: 0, isLow: true });
    });

    test.each(Object.keys(pictureBodies.ordinary))("masks no word of %s, as the structure", async (name) => {
      const seen = await onChrome(({ hidden, read, show }) =>
        Effect.gen(function* () {
          yield* show(name);
          return { hidden: yield* hidden, areas: (yield* read).areas };
        }),
      );
      expect(seen).toEqual({ hidden: [], areas: [] });
    });

    test.each(Object.keys(pictureBodies.lists))("is missing while the list %s is open", async (name) => {
      const reasons = await onChrome(({ call, page, read, show }) =>
        Effect.gen(function* () {
          yield* show(name);
          const reason = Effect.match(read, { onFailure: (failure) => (failure._tag === "NoPicture" ? failure.reason : failure._tag), onSuccess: () => "a reading" });
          const before = yield* reason;
          yield* call("Runtime.evaluate", { expression: `document.querySelector("select").showPicker()`, userGesture: true });
          yield* page.until(`document.querySelector("select").matches(":open")`);
          return [before, yield* reason];
        }),
      );
      expect(reasons).toEqual(["a reading", "place"]);
    });

    test("covers the credential after a pinch", async () => {
      const seen = await onChrome(({ call, page, ...looked }) =>
        placed(
          { call, page, ...looked },
          "scrolled",
          Effect.gen(function* () {
            yield* call("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
            yield* page.until("visualViewport.scale === 2");
            yield* page.evaluate(`document.querySelector("b").scrollIntoView({ block: "center", inline: "center" })`);
            yield* page.until("visualViewport.offsetTop > 0");
          }),
        ),
      );
      expect(seen).toEqual(covered);
    });
  });

describe.each([{ zoom: 1.5 }, ...(isWindows ? [] : [{ scale: 2, zoom: 1.5 }, { scale: 1.25 }])])("a page at %o", (screen) => {
  const onChrome = sharedChrome(screen);

  test.each(["scrolled", "deep"])("covers the credential on the page %s", async (name) => {
    expect(await onChrome((looked) => placed(looked, name, looked.page.evaluate(`document.querySelector("b").scrollIntoView({ block: "center" })`)))).toEqual(covered);
  });
});

describe("a page with 5,000 lines and 20 names around 2,000 words", () => {
  const onChrome = sharedChrome({});

  test("is read while other calls are answered", async () => {
    const answers = await onChrome(({ read, show, version }) => Effect.andThen(show("large"), answersWhile(read, version)));
    expect(answers).toBeGreaterThan(5);
  });
});

describe("two readings of a page", () => {
  const onChrome = sharedChrome({});

  test("differ when a match, its place or the masked elements change", async () => {
    const verdicts = await onChrome(({ page, show, watching }) =>
      Effect.andThen(
        show("moving"),
        watching((read) =>
          Effect.gen(function* () {
            const found: Record<string, string> = {};
            let before = yield* read;
            for (const change of ["nothing()", "ticks()", "slides(230)", "shows()", "replaces()", "swaps()", "shifts()", "hides()", "arrives()", "scrolls()"]) {
              yield* page.evaluate(`void change.${change}`);
              const after = yield* read;
              found[change] = areasOver(before, after) === undefined ? "differ" : "are equal";
              before = after;
            }
            return found;
          }),
        ),
      ),
    );
    expect(verdicts).toEqual({ "nothing()": "are equal", "ticks()": "are equal", "slides(230)": "are equal", "shows()": "differ", "replaces()": "differ", "swaps()": "differ", "shifts()": "differ", "hides()": "differ", "arrives()": "differ", "scrolls()": "differ" });
  });

  test.each(["closedDetails", "skippedText"])("are equal on the page %s, whose closed part stays as it was", async (name) => {
    const areas = await onChrome(({ show, watching }) => Effect.andThen(show(name), watching((read) => Effect.map(Effect.all([read, read]), ([before, after]) => areasOver(before, after)))));
    expect(areas).toEqual([]);
  });

  test("end without a picture when a highlight with a shadow begins between them", async () => {
    const reasons = await onChrome(({ page, read, show }) =>
      Effect.gen(function* () {
        yield* show("moving");
        const reason = Effect.match(read, { onFailure: (failure) => (failure._tag === "NoPicture" ? failure.reason : failure._tag), onSuccess: () => "a reading" });
        const before = yield* reason;
        yield* page.evaluate("void change.highlights()");
        return [before, yield* reason];
      }),
    );
    expect(reasons).toEqual(["a reading", "shadow"]);
  });

  test.each([
    ["still shows the credential that left it", ["page", "part", "partInRoot", "waiting"]],
    ["showed the credential elsewhere between them", ["elsewhere", "elsewhereWithoutFrames"]],
  ])("end without a picture when the page %s", async (_, ways) => {
    const reasons = await onChrome(({ page, show, watching }) =>
      Effect.forEach(ways, (way) =>
        Effect.andThen(
          show("fading"),
          watching((read) =>
            Effect.gen(function* () {
              const reason = Effect.match(read, { onFailure: (failure) => (failure._tag === "NoPicture" ? failure.reason : failure._tag), onSuccess: () => "a reading" });
              const before = yield* reason;
              yield* page.evaluate(`fade.${way}().then(() => true)`);
              return [way, before, yield* reason];
            }),
          ),
        ),
      ),
    );
    expect(reasons).toEqual(ways.map((way) => [way, "a reading", "transition"]));
  });

  test("mask a picture that moves on its whole way", async () => {
    const left = await onChrome(({ page, shoot, show, watching }) =>
      Effect.andThen(
        show("moving"),
        watching((read) =>
          Effect.gen(function* () {
            const first = yield* read;
            yield* page.evaluate("void change.slides(120)");
            const shot = yield* shoot(first.view);
            yield* page.evaluate("void change.slides(230)");
            const second = yield* read;
            const red = (areas: ReadonlyArray<Area>) => Effect.map(maskedPicture(shot, first.view, areas), (picture) => pixelsOf(picture).red);
            return { isOpenInBoth: (yield* red([...first.areas, ...second.areas])) > 0, open: yield* red(areasOver(first, second) ?? []) };
          }),
        ),
      ),
    );
    expect(left).toEqual({ isOpenInBoth: true, open: 0 });
  });
});
