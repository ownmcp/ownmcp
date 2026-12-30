import { expect, test } from "bun:test";
import { Effect } from "effect";
import { lineOf } from "../src/popup/line.ts";
import { openSurface, type State } from "../src/state.ts";
import { flush, ready, site, type World, withWorld } from "./stand-in.ts";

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
