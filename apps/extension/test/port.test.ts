import { describe, expect, test } from "bun:test";
import { maxFrameBytes, newGeneration, protocolVersion } from "@ownmcp.dev/protocol/companion";
import { Effect } from "effect";
import { allTags, cutForExtension, desktopOn, flush, latest, pass, popup, ready, site, withWorld } from "./stand-in.ts";

const requestInParts = (generation: string, filling: number) => {
  const body = new Uint8Array(maxFrameBytes.toExtension).fill(filling).toBase64();
  const parts = cutForExtension({ version: protocolVersion, direction: "toExtension", generation, tag: "request", kind: "call", id: 1, origin: site, method: "POST", url: "/", headers: {}, cookieHeaders: {}, body, ceiling: 1, timeLimit: 1_000, send: true }, maxFrameBytes.toExtension);
  expect(parts.length).toBeGreaterThan(1);
  return { body, parts };
};

describe("the native port", () => {
  test("sends its status alone until the desktop side is ready", () =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          const desktop = latest(made);
          made.grant("https://other.test");
          desktop.request(1);
          yield* flush;
          expect(desktop.messages().map(({ tag }) => tag)).toEqual(["status"]);
          expect(desktop.tagged("status")[0]?.serves).toEqual(["status", "request"]);

          desktop.status("ready");
          yield* flush;
          expect(desktop.tagged("grantOrigin").map(({ origin, granted }) => ({ origin, granted }))).toEqual([
            { origin: site, granted: true },
            { origin: "https://other.test", granted: true },
          ]);
          expect(made.world.injections).toBe(0);
        }),
      (made) => made.patterns.add(`${site}/*`),
    ));

  test("serves no request while the engine is away, also on an open port", () =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          made.addTab(`${site}/`);
          const [desktop, state] = [latest(made), popup(made).state];
          expect(state()).toMatchObject({ connection: "unavailable" });
          desktop.status("unavailable");
          desktop.request(1);
          yield* flush;
          expect(state()).toMatchObject({ connection: "unavailable" });
          expect(made.world.injections).toBe(0);

          desktop.status("ready");
          yield* flush;
          expect(state()).toMatchObject({ connection: "ready" });
          desktop.status("unavailable");
          desktop.request(2);
          yield* flush;
          expect(state()).toMatchObject({ connection: "unavailable" });
          expect(made.sentToSite()).toBe(0);
          expect(desktop.tagged("request")).toEqual([]);
        }),
      (made) => made.patterns.add(`${site}/*`),
    ));

  test("calls the state unavailable once the port is lost", () =>
    withWorld((made) =>
      Effect.gen(function* () {
        const { state } = popup(made);
        const desktop = yield* ready(made);
        expect(state()).toMatchObject({ connection: "ready" });
        desktop.native.drop();
        yield* flush;
        expect(state()).toMatchObject({ connection: "unavailable" });
      }),
    ));

  test.each([["grantOrigin", 0], ["recordFrame", 1]] as const)("names the desktop app as the side to update when it does not serve %s", (missing, notes) =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          const [desktop, state] = [latest(made), popup(made).state];
          desktop.status("ready", allTags.filter((tag) => tag !== missing));
          yield* flush;
          expect(state()).toMatchObject({ connection: "ready", update: "desktop" });
          expect(desktop.tagged("grantOrigin")).toHaveLength(notes);
        }),
      (made) => made.patterns.add(`${site}/*`),
    ),
  );

  test("names the extension as the side to update for a tag that this build does not know, and keeps the port", () =>
    withWorld((made) =>
      Effect.gen(function* () {
        const [desktop, state] = [latest(made), popup(made).state];
        desktop.status("ready", [...allTags, "tomorrow"]);
        yield* flush;
        expect(state()).toMatchObject({ connection: "ready", update: "extension" });
        desktop.native.receive({ version: protocolVersion, direction: "toExtension", generation: desktop.generation(), tag: "tomorrow", kind: "note" });
        yield* flush;
        expect(desktop.native.isOpen()).toBe(true);
        desktop.status("ready");
        yield* flush;
        expect(state()).toEqual({ connection: "ready", update: null, recording: null });
      }),
    ));

  test.each([[protocolVersion + 1, "extension"], [protocolVersion - 1, "desktop"]] as const)("ends the port on version %i, names the %s and waits 25 s", (version, side) =>
    withWorld((made) =>
      Effect.gen(function* () {
        const { state } = popup(made);
        const desktop = yield* ready(made);
        desktop.native.receive({ version, direction: "toExtension", generation: desktop.generation(), tag: "status", kind: "note", serves: [], engine: "ready" });
        yield* flush;
        expect(state()).toEqual({ connection: "unavailable", update: side, recording: null });
        expect(desktop.native.isOpen()).toBe(false);
        yield* pass("24 seconds");
        expect(made.natives).toHaveLength(1);
        yield* pass("1 second");
        expect(made.natives).toHaveLength(2);
        expect(state()).toEqual({ connection: "unavailable", update: side, recording: null });
        yield* ready(made);
        expect(state()).toEqual({ connection: "ready", update: null, recording: null });
      }),
    ),
  );

  test("puts a request together that arrives in parts", () =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          made.addTab(`${site}/`);
          const desktop = yield* ready(made);
          const { body, parts } = requestInParts(desktop.generation(), 7);
          for (const part of parts) desktop.native.receive(part);
          yield* flush;
          expect(desktop.outcome(1)).toMatchObject({ kind: "reply" });
          expect(made.documents[0]?.asked[0]?.body).toBe(body);
        }),
      (made) => made.patterns.add(`${site}/*`),
    ));

  test("sends nothing for a request without its last part, also after the next port got one in parts", () =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          made.addTab(`${site}/`);
          const lost = yield* ready(made);
          for (const part of requestInParts(lost.generation(), 7).parts.slice(0, -1)) lost.native.receive(part);
          yield* flush;
          lost.native.drop();
          yield* pass("1 minute");
          expect({ ports: made.natives.length, sent: made.sentToSite() }).toEqual({ ports: 2, sent: 0 });

          const desktop = yield* ready(made);
          const { body, parts } = requestInParts(desktop.generation(), 8);
          for (const part of parts) desktop.native.receive(part);
          yield* flush;
          expect(desktop.outcome(1)).toMatchObject({ kind: "reply" });
          expect(made.documents.flatMap(({ asked }) => asked).filter(({ send }) => send).map((asked) => asked.body)).toEqual([body]);
        }),
      (made) => made.patterns.add(`${site}/*`),
    ));

  test("discards a message of another generation", () =>
    withWorld((made) =>
      Effect.gen(function* () {
        const [desktop, state] = [latest(made), popup(made).state];
        desktop.native.receive({ version: protocolVersion, direction: "toExtension", generation: newGeneration(), tag: "status", kind: "note", serves: allTags, engine: "ready" });
        yield* flush;
        expect(state()).toMatchObject({ connection: "unavailable" });
      }),
    ));
});

describe("the notes about released origins", () => {
  test("tell each change once and leave out a pattern with a wildcard host", () =>
    withWorld((made) =>
      Effect.gen(function* () {
        const desktop = yield* ready(made);
        const notes = () => desktop.tagged("grantOrigin").map(({ origin, granted }) => [origin, granted]);
        made.patterns.add("https://*/*");
        made.addedEvent({ origins: ["https://*/*"] });
        yield* flush;
        expect(notes()).toEqual([]);

        made.grant(site);
        yield* flush;
        made.addedEvent({ origins: [`${site}/*`] });
        yield* flush;
        expect(notes()).toEqual([[site, true]]);
        made.revoke(site);
        yield* flush;
        expect(notes()).toEqual([[site, true], [site, false]]);
      }),
    ));

  test("come from the whole list and never from the event", () =>
    withWorld((made) =>
      Effect.gen(function* () {
        const desktop = yield* ready(made);
        const notes = () => desktop.tagged("grantOrigin").map(({ origin, granted }) => [origin, granted]);
        made.grant(site);
        yield* flush;
        made.patterns.clear();
        made.removedEvent({ origins: ["https://*/*"] });
        made.removedEvent({ origins: [`${site}/*`, "https://never.test/*"] });
        yield* flush;
        made.patterns.add(`${site}/*`);
        made.addedEvent({ origins: [`${site}/*`, "https://never.test/*"] });
        yield* flush;
        expect(notes()).toEqual([[site, true], [site, false], [site, true]]);
      }),
    ));

  test("name every released origin at each change to ready, and on a new port", () =>
    withWorld((made) =>
      Effect.gen(function* () {
        const desktop = yield* ready(made);
        made.grant(site);
        made.grant("https://kept.test");
        yield* flush;
        desktop.status("unavailable");
        made.revoke(site);
        made.grant("https://other.test");
        yield* flush;
        expect(desktop.tagged("grantOrigin")).toHaveLength(2);
        desktop.status("ready");
        desktop.status("ready");
        yield* flush;
        expect(desktop.tagged("grantOrigin").slice(2).map(({ origin, granted }) => [origin, granted])).toEqual([["https://kept.test", true], ["https://other.test", true], [site, false]]);

        desktop.native.drop();
        yield* pass("1 second");
        const next = yield* ready(made);
        expect(next.generation()).not.toBe(desktop.generation());
        expect(next.tagged("grantOrigin").map(({ origin }) => origin)).toEqual(["https://kept.test", "https://other.test"]);
      }),
    ));
});

describe("the reconnect loop", () => {
  const gaps = (starts: ReadonlyArray<number>) => starts.slice(1).map((start, index) => (start - (starts[index] ?? 0)) / 1_000);

  test("leaves less than 30 s between two attempts for an hour without a host", () =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          for (let second = 0; second < 3_600; second += 1) yield* Effect.andThen(pass("1 second"), Effect.void);
          expect(gaps(made.startedAt).slice(0, 7)).toEqual([1, 2, 4, 8, 16, 25, 25]);
          expect(Math.max(...gaps(made.startedAt))).toBeLessThan(30);
          expect(made.startedAt.length).toBeGreaterThan(140);
        }),
      ({ world }) => void (world.hostIsThere = false),
    ));

  test("starts a host that ends after each status at most 7 times in the first minute", () =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          for (let second = 0; second < 60; second += 1) yield* pass("1 second");
          expect(gaps(made.startedAt)).toEqual([1, 2, 4, 8, 16, 25]);
        }),
      ({ world }) =>
        void (world.onNative = (native) => {
          desktopOn(native).status("ready");
          native.drop();
        }),
    ));

  test.each([["until its end", () => undefined], ["and then lost its engine", (desktop: ReturnType<typeof latest>) => desktop.status("unavailable")]] as const)("counts anew after a port that was ready for 25 s %s", (_, before) =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          yield* pass("1 second");
          yield* pass("2 seconds");
          expect(made.natives).toHaveLength(3);
          made.world.hostIsThere = true;
          yield* pass("4 seconds");
          const desktop = yield* ready(made);
          yield* pass("25 seconds");
          before(desktop);
          yield* flush;
          desktop.native.drop();
          yield* pass("1 second");
          expect(made.natives).toHaveLength(5);
          yield* flush;
          latest(made).native.drop();
          yield* pass("1 second");
          expect(made.natives).toHaveLength(5);
          yield* pass("1 second");
          expect(made.natives).toHaveLength(6);
        }),
      ({ world }) => void (world.hostIsThere = false),
    ));
});

describe("an update of the extension", () => {
  test("serves on and reloads 5 s after the last answer", () =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          made.world.answer = () => undefined;
          made.addTab(`${site}/`);
          const desktop = yield* ready(made);
          desktop.request(1);
          yield* flush;
          made.updateArrives();
          desktop.request(2);
          yield* flush;
          expect(made.world.reloads).toBe(0);
          expect(made.sentToSite()).toBe(2);

          made.documents[0]?.receive({ kind: "redirected" });
          yield* flush;
          expect(desktop.outcome(1)).toEqual({ kind: "redirected" });
          expect(made.world.reloads).toBe(0);
          made.documents[1]?.receive({ kind: "redirected" });
          yield* flush;
          expect(desktop.outcome(2)).toEqual({ kind: "redirected" });
          yield* pass("4 seconds");
          desktop.request(3, { send: false });
          yield* flush;
          yield* pass("4 seconds");
          expect(made.world.reloads).toBe(0);
          made.documents[2]?.receive({ kind: "ready" });
          yield* pass("4 seconds");
          expect(made.world.reloads).toBe(0);
          yield* pass("1 second");
          expect(made.world.reloads).toBe(1);
        }),
      (made) => made.patterns.add(`${site}/*`),
    ));

  test("reloads after 5 s when nothing runs", () =>
    withWorld((made) =>
      Effect.gen(function* () {
        made.updateArrives();
        yield* pass("5 seconds");
        expect(made.world.reloads).toBe(1);
      }),
    ));
});
