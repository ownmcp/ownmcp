import { landsOn, type Page, type PageRead } from "@ownmcp.dev/format/page";
import { OriginDenied, type PageVisit as Visit, ReplyLost, type SessionUnavailable } from "@ownmcp.dev/core/executor";
import { Clock, Data, Duration, Effect, Option, Schema, type Scope } from "effect";
import type { Session } from "../cdp.ts";
import type { Generation } from "../supervisor.ts";
import type { Refusal } from "./activity.ts";
import { barOf, extract, look, seeing, spotOf } from "./document.ts";
import { answerWithin, asked as askedIn, drawn as drawnIn, mouse as mouseIn, navigated, openedTab, type OpenTab, type PageFailure, type PageTab, type Point } from "./tab.ts";

export { inTurn } from "./guard.ts";
export { type PageFailure, PageNotDrawn, type PageTab } from "./tab.ts";

export type PageVisit = Pick<Visit, "operation" | "url" | "page" | "limit" | "pager"> & { readonly notAfter?: number };

export type PageFound =
  | { readonly kind: "read"; readonly page: PageRead }
  | { readonly kind: "absent" | "changed" | "elsewhere"; readonly landing: string }
  | ({ readonly kind: "status" } & Refusal);

class Ended extends Data.TaggedError("Ended")<{ readonly found: PageFound }> {}

export type PageReader = {
  readonly targetId: string;
  readonly visit: (visit: PageVisit) => Effect.Effect<PageFound, PageFailure>;
};

const quietFor = 1_000;

const quietWithin = 15_000;

const between = Duration.millis(200);

const staleRounds = 3;

const mostScreens = 20;

const numbersOnTheWay = 4;

const numbered = "button, a, [role=button]";

const longestId = 200;

const looksBeforePress = 3;

const Standing = Schema.Struct({ landing: Schema.String, asks: Schema.Boolean });

const Way = Schema.Struct({ x: Schema.Number, y: Schema.Number, height: Schema.Number, top: Schema.Number, atEnd: Schema.Boolean });

const Looked = Schema.Struct({
  loaded: Schema.Boolean,
  text: Schema.Number,
  entries: Schema.Number,
  passed: Schema.Number,
  empty: Schema.Number,
  first: Schema.Number,
  shown: Schema.Number,
  isAstray: Schema.Boolean,
  way: Way,
});

const Bar = Schema.Struct({ last: Schema.Number, isOpen: Schema.Boolean, shown: Schema.Array(Schema.Number) });

const Spotted = Schema.Union([Schema.Struct({ kind: Schema.Literal("at"), x: Schema.Number, y: Schema.Number }), Schema.Struct({ kind: Schema.Literals(["none", "hidden", "covered", "several"]) })]);

const Link = Schema.Struct({ kind: Schema.String, name: Schema.String, id: Schema.optionalKey(Schema.String), url: Schema.optionalKey(Schema.String) });

const Extracted = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["absent", "changed"]) }),
  Schema.Struct({
    kind: Schema.Literal("read"),
    fields: Schema.Record(Schema.String, Schema.String),
    regions: Schema.Record(Schema.String, Schema.Struct({ text: Schema.String, links: Schema.Array(Link), cut: Schema.optionalKey(Schema.Literal(true)) })),
  }),
]);

const escaped = (text: string) => text.replaceAll(/[$()*+.?[\\\]^{|}]/gu, "\\$&");

const idsIn = (session: Session, requests: ReadonlyArray<string>, prefixes: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const pattern = new RegExp(`(?:${prefixes.map(escaped).join("|")})\\d+`, "gu");
    const ids = new Set<string>();
    for (const requestId of requests) {
      const reply = yield* Effect.option(session.send("Network.getResponseBody", { requestId }, answerWithin));
      if (Option.isNone(reply)) continue;
      const { body, base64Encoded } = reply.value;
      for (const [id] of (base64Encoded ? Buffer.from(body, "base64").toString("utf8") : body).matchAll(pattern)) if (id.length <= longestId) ids.add(id);
    }
    return [...ids];
  });

const signOf = ({ absent }: Page, url: string, pathname: string) => (absent ?? []).some((sign) => "landing" in sign && landsOn({ landing: [sign.landing] }, url, pathname));

const visited = (tab: OpenTab, { operation, url, page, limit = 0, pager, notAfter = Infinity }: PageVisit) =>
  Effect.gen(function* () {
    const lost = new ReplyLost({ operation });
    const { forMs = quietFor, withinMs = quietWithin } = page.quiet ?? {};
    const { session, activity } = tab;
    const refused = yield* navigated(tab, { operation, url }, Duration.millis(withinMs));
    if (refused !== undefined) return { kind: "status", ...refused } satisfies PageFound;

    const drawn = drawnIn(tab, operation, notAfter);

    const ask = <I, O, A>(run: (input: I) => O, input: I, found: Schema.Codec<A, unknown>) =>
      Effect.map(askedIn(tab, seeing(page, run, input), Schema.Struct({ standing: Standing, found })), (seen) => (seen === undefined ? undefined : { ...seen.answer, loaderId: seen.loaderId }));

    let awaitsPress = page.press !== undefined;

    const onCourse = ({ landing, asks }: typeof Standing.Type) => {
      const ends = (kind: "absent" | "changed" | "elsewhere") => Effect.fail(new Ended({ found: { kind, landing } }));
      const { pathname } = new URL(landing);
      if (signOf(page, url, pathname)) return ends("absent");
      if (!landsOn(page, url, pathname) && !(awaitsPress && landsOn({}, url, pathname))) return ends("elsewhere");
      return asks ? ends("changed") : Effect.void;
    };

    const settledAfter = Effect.fnUntraced(function* (before?: number) {
      const started = yield* Clock.currentTimeMillis;
      let seen: (typeof Looked.Type & typeof Standing.Type & { readonly loaderId: string }) | undefined;
      let since = started;
      for (;;) {
        const answer = yield* ask(look, { page }, Looked);
        const now = yield* Clock.currentTimeMillis;
        const current = answer?.loaderId;
        const found = answer === undefined || current === undefined ? undefined : { ...answer.found, ...answer.standing, loaderId: current };
        const still = found !== undefined && found.loaded && current !== undefined && !activity.busy(current, page.needed) && found.shown !== before && seen?.text === found.text && seen.shown === found.shown && seen.landing === found.landing;
        if (!still) since = now;
        seen = found;
        const refusal = current === undefined ? undefined : activity.refusal(current);
        if (refusal !== undefined) return yield* new Ended({ found: { kind: "status", ...refusal } });
        const quiet = still && now - since >= forMs;
        if (quiet || now - started >= withinMs || now >= notAfter) {
          if (found === undefined) return yield* lost;
          yield* onCourse(found);
          return { quiet, ...found };
        }
        yield* Effect.sleep(between);
      }
    });

    const mouse = (type: Parameters<typeof mouseIn>[1], point: Point) => Effect.mapError(mouseIn(tab, type, point), () => lost);

    const asked = <I, O, A>(run: (input: I) => O, input: I, found: Schema.Codec<A, unknown>) =>
      Effect.gen(function* () {
        const seen = yield* ask(run, input, found);
        if (seen === undefined) return yield* lost;
        yield* onCourse(seen.standing);
        return seen.found;
      });

    const spotAt = (wanted: Parameters<typeof spotOf>[0]) => asked(spotOf, wanted, Spotted);

    const pressed = (wanted: { readonly within?: string; readonly button: string; readonly text?: string }) =>
      Effect.gen(function* () {
        let spot = yield* spotAt(wanted);
        if (spot.kind === "none" || spot.kind === "hidden") return spot.kind;
        for (let look = 0; look < looksBeforePress && spot.kind === "at"; look += 1) {
          yield* mouse("mouseMoved", spot);
          const again = yield* spotAt(wanted);
          if (again.kind === "at" && again.x === spot.x && again.y === spot.y) {
            yield* mouse("mousePressed", again);
            yield* mouse("mouseReleased", again);
            return "pressed";
          }
          spot = again;
        }
        return "changed";
      });

    let state = yield* settledAfter();
    yield* drawn;
    let unsettled = !state.quiet;

    if (page.press !== undefined) {
      const done = yield* pressed({ button: page.press });
      if (done === "changed") return { kind: "changed", landing: state.landing } satisfies PageFound;
      if (done === "pressed") {
        const before = state;
        state = yield* settledAfter();
        awaitsPress = state.loaderId === before.loaderId && state.landing === before.landing && state.text === before.text && state.shown === before.shown;
        yield* onCourse(state);
        unsettled = !state.quiet || awaitsPress;
      } else unsettled = true;
    }

    if (pager !== undefined && pager.number !== 1) {
      const changed = { kind: "changed", landing: state.landing } satisfies PageFound;
      let reached = 1;
      for (let step = 0; reached !== pager.number; step += 1) {
        const bar = yield* asked(barOf, { within: pager.within, button: numbered }, Bar);
        if (bar.last === reached && !bar.isOpen) return { kind: "absent", landing: state.landing } satisfies PageFound;
        const next = Math.max(...bar.shown.filter((number) => number <= pager.number));
        if (next <= reached || (next !== pager.number && step >= numbersOnTheWay)) return changed;
        if ((yield* pressed({ within: pager.within, button: numbered, text: String(next) })) !== "pressed") return changed;
        const { shown }: { readonly shown: number } = state;
        state = yield* settledAfter(shown);
        if (state.shown === shown) return changed;
        unsettled ||= !state.quiet;
        reached = next;
      }
    }

    const inTime = Effect.map(Clock.currentTimeMillis, (now) => now < notAfter);

    const atTop = Effect.gen(function* () {
      if (state.way.top === 0) return;
      yield* asked(look, { page, to: 0 }, Looked);
      state = yield* settledAfter();
      unsettled ||= !state.quiet;
    });

    const walked = Effect.fnUntraced(function* (isDone: (seen: typeof Looked.Type) => boolean, screens: number) {
      let seen = yield* asked(look, { page }, Looked);
      for (let turns = 1; ; turns += 1) {
        const { way } = seen;
        yield* Effect.ignore(session.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: way.x, y: way.y, deltaX: 0, deltaY: way.height }, answerWithin));
        yield* Effect.sleep(between);
        seen = yield* asked(look, { page }, Looked);
        if (seen.way.top === way.top && !way.atEnd) {
          yield* asked(look, { page, to: way.top + way.height }, Looked);
          yield* Effect.sleep(between);
          seen = yield* asked(look, { page }, Looked);
          if (seen.way.top === way.top) return undefined;
        }
        if (isDone(seen) || seen.way.atEnd || turns >= screens || !(yield* inTime)) return turns;
      }
    });

    const { entries } = page;
    let kept: number | undefined;
    const looks: Array<typeof Looked.Type> = [];
    if (entries !== undefined || page.scroll !== undefined) {
      yield* atTop;
      looks.push(state);
      const wanted = entries === undefined ? 0 : limit > 0 ? Math.min(limit, entries.most) : entries.perLoad;
      const isEnough = ({ passed, way }: typeof Looked.Type) => entries !== undefined && passed >= wanted && (limit > 0 || way.atEnd);
      const rounds = entries === undefined ? 1 : staleRounds;
      const mostPresses = entries === undefined ? 0 : Math.ceil(entries.most / entries.perLoad);
      let isWhole = false;
      for (let [stale, presses, left] = [0, 0, entries === undefined ? mostScreens : Infinity]; stale < rounds && left > 0 && !isEnough(state) && state.quiet && (yield* inTime); ) {
        const before = state.entries;
        const button = state.way.atEnd && entries?.button !== undefined ? { ...(entries.within === undefined ? {} : { within: entries.within }), button: entries.button } : undefined;
        const done = button === undefined ? "none" : presses < mostPresses ? yield* pressed(button) : (yield* spotAt(button)).kind;
        if (done === "changed") return { kind: "changed", landing: state.landing } satisfies PageFound;
        if (done === "pressed") presses += 1;
        else {
          const turns = done === "none" || done === "hidden" ? yield* walked(isEnough, left) : undefined;
          if (turns === undefined) break;
          left -= turns;
        }
        state = yield* settledAfter();
        stale = state.entries > before || !state.way.atEnd ? 0 : stale + 1;
        isWhole = stale >= rounds && (entries?.button === undefined || (done !== "pressed" && presses > 0));
      }
      looks.push(state);
      if (limit > 0 && isEnough(state)) kept = wanted;
      unsettled ||= !state.quiet || (!isEnough(state) && (!isWhole || state.empty > 0));
    }
    yield* atTop;
    unsettled ||= looks.some(({ entries: count, first, isAstray }) => isAstray || (count > 0 && first !== state.first));

    let further = false;
    if (pager !== undefined) {
      const { last, isOpen } = yield* asked(barOf, { within: pager.within, button: numbered }, Bar);
      further = last > 0 && (last !== pager.number || isOpen);
      unsettled ||= last === 0 && entries !== undefined && state.entries + state.empty >= entries.perLoad;
    }

    yield* drawn;
    const isDoubtful = !state.quiet || activity.failed(state.loaderId, page.needed);
    const read = yield* ask(extract, { page, kept, isDoubtful }, Extracted);
    if (read === undefined) return yield* lost;
    yield* onCourse(read.standing);
    const {
      found: value,
      standing: { landing },
    } = read;
    if (value.kind !== "read") return { kind: value.kind, landing } satisfies PageFound;
    const { fields, regions } = value;
    unsettled ||= read.loaderId !== state.loaderId || activity.busy(read.loaderId, page.needed) || activity.failed(read.loaderId, page.needed);
    const replied = (page.links ?? []).flatMap((link) => ("replies" in link ? [link] : []));
    const requests = replied.length === 0 ? [] : activity.replies(read.loaderId);
    const links = yield* Effect.forEach(replied, ({ kind, replies }) => Effect.map(idsIn(session, requests, replies), (ids) => ids.map((id) => ({ kind, name: "", id }))));
    const [main] = Object.keys(page.regions);
    const sent = new URL(landing).searchParams;
    return {
      kind: "read",
      page: {
        landing,
        fields,
        regions: Object.fromEntries(Object.entries(regions).map(([name, region]) => [name, name === main ? { ...region, links: [...region.links, ...links.flat()] } : region])),
        entries: kept ?? state.entries + state.empty,
        ...(page.kept === undefined ? {} : { kept: page.kept.filter((name) => sent.has(name)) }),
        ...(unsettled ? { unsettled } : {}),
        ...(further ? { further } : {}),
      },
    } satisfies PageFound;
  }).pipe(Effect.catchTag("Ended", ({ found }) => Effect.succeed(found)));

export const pageReader = (generation: Generation, place: PageTab): Effect.Effect<PageReader, SessionUnavailable, Scope.Scope> =>
  Effect.map(openedTab(generation, place), (tab) => ({
    targetId: tab.targetId,
    visit: (visit) => {
      const { operation } = visit;
      if (URL.parse(visit.url)?.origin !== place.origin) return Effect.fail(new OriginDenied({ operation }));
      return Effect.raceFirst(visited(tab, visit), Effect.raceFirst(tab.denied(operation), tab.over));
    },
  }));
