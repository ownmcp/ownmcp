import { expect, test } from "bun:test";
import { Effect } from "effect";
import { lineOf } from "../src/popup/line.ts";
import { openSurface, type State } from "../src/state.ts";
import { flush, mainFrame, ready, site, type World, withWorld } from "./stand-in.ts";

const opened = (made: World) =>
  Effect.gen(function* () {
    const shown: State[] = [];
    const surface = yield* Effect.promise(() => openSurface(made.browser, (state) => void shown.push(state)));
    yield* flush;
    const line = () => {
      const state = shown.at(-1);
      return state === undefined ? "" : lineOf(state);
    };
    return { surface, line };
  });

test("releases the site of the active tab and says so", () =>
  withWorld((made) =>
    Effect.gen(function* () {
      made.addTab("https://other.test/");
      made.addTab(`${site}/path?query`);
      yield* ready(made);
      const { surface, line } = yield* opened(made);
      expect(line()).toBe(`Desktop app connected. ${site} is not released.`);
      yield* Effect.promise(surface.grant);
      expect([...made.patterns]).toEqual([`${site}/*`]);
      expect(line()).toBe(`Desktop app connected. ${site} is released.`);
    }),
  ));

test("says that the desktop app is away and which side to update", () =>
  withWorld((made) =>
    Effect.gen(function* () {
      made.addTab(`${site}/`);
      const { line } = yield* opened(made);
      expect(line()).toStartWith("Desktop app connection unavailable.");
      const desktop = yield* ready(made);
      desktop.status("ready", ["status"]);
      yield* flush;
      expect(line()).toStartWith("Desktop app connected. Update the OwnMCP desktop app.");
    }),
  ));

test("says under a wide grant that the site still has to be released, and releases it", () =>
  withWorld((made) =>
    Effect.gen(function* () {
      made.patterns.add("https://*/*");
      made.addTab(`${site}/`);
      const { surface, line } = yield* opened(made);
      expect(line()).toEndWith(`Chrome allows all sites, and ${site} still has to be released here.`);
      yield* Effect.promise(surface.grant);
      expect(line()).toEndWith(`${site} is released.`);
    }),
  ));

test("names the place in Chrome when Chrome agrees and still withholds the site", () =>
  withWorld((made) =>
    Effect.gen(function* () {
      made.world.grantsOnRequest = false;
      made.addTab(`${site}/`);
      const { surface, line } = yield* opened(made);
      yield* Effect.promise(surface.grant);
      expect(line()).toContain('"Site access"');
    }),
  ));

test("offers no release on a page without an https address", () =>
  withWorld((made) =>
    Effect.gen(function* () {
      made.addTab("chrome://settings/");
      const { surface, line } = yield* opened(made);
      expect(line()).toEndWith("This page has no site to release.");
      yield* Effect.promise(surface.grant);
      expect(made.world.prompts).toBe(0);
    }),
  ));

test("starts and stops a recording of the active tab, and names what is missing from it", () =>
  withWorld(
    (made) =>
      Effect.gen(function* () {
        const tab = made.addTab(`${site}/`);
        const desktop = yield* ready(made);
        const { surface, line } = yield* opened(made);
        surface.startRecording();
        yield* flush;
        expect(line()).toEndWith(`The recording of ${site} is starting.`);
        desktop.send("recordStart", { kind: "answer", id: 1, outcome: { kind: "started" } });
        yield* flush;
        expect(line()).toEndWith(`Recording ${site}.`);
        expect([...made.attached]).toEqual([tab]);
        made.change(tab, { status: "loading" });
        made.event(tab, "Network.requestWillBeSent", { requestId: "1", loaderId: "l", frameId: mainFrame, documentURL: "https://other.test/", timestamp: 1, wallTime: 1, request: { url: "https://other.test/", method: "GET", headers: {} } });
        yield* flush;
        desktop.send("recordStop", { kind: "answer", id: 2, outcome: { kind: "saved" } });
        yield* flush;
        expect(line()).toEndWith("The recording is saved. 1 unfinished request is missing from it.");

        surface.startRecording();
        yield* flush;
        surface.stopRecording();
        yield* flush;
        expect(line()).toEndWith("No recording started.");
      }),
    (made) => made.patterns.add(`${site}/*`),
  ));
