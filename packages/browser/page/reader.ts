import { landsOn, type Page, type PageRead } from "@ownmcp.dev/format/page";
import { OriginDenied, type PageVisit as Visit, ReplyLost, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { Clock, Data, Deferred, Duration, Effect, Option, PubSub, Schema, type Scope } from "effect";
import { attach, type Session } from "../cdp.ts";
import type { BrowserFailure } from "../errors.ts";
import type { Generation } from "../supervisor.ts";
import { type Activity, activityOf, type Refusal } from "./activity.ts";
import { barOf, extract, look, seeing, spotOf } from "./document.ts";
import { guardedTab } from "./guard.ts";

export type PageVisit = Pick<Visit, "operation" | "url" | "page" | "limit" | "pager"> & { readonly notAfter?: number };

export type PageFound =
  | { readonly kind: "read"; readonly page: PageRead }
  | { readonly kind: "absent" | "changed" | "elsewhere"; readonly landing: string }
  | ({ readonly kind: "status" } & Refusal);

class Ended extends Data.TaggedError("Ended")<{ readonly found: PageFound }> {}

export class PageNotDrawn extends Schema.TaggedError<PageNotDrawn>()("PageNotDrawn", { operation: Schema.String }) {}

export type PageFailure = OriginDenied | PageNotDrawn | ReplyLost | SessionUnavailable;

export type PageReader = {
  readonly targetId: string;
  readonly visit: (visit: PageVisit) => Effect.Effect<PageFound, PageFailure>;
};

export type PageTab = {
  readonly account: string;
  readonly origin: string;
  readonly create: Effect.Effect<string, BrowserFailure | SessionUnavailable>;
  readonly prepare: (sessionId: string) => Effect.Effect<unknown, BrowserFailure | SessionUnavailable>;
};

const quietFor = 1_000;

const quietWithin = 15_000;

const between = Duration.millis(200);

const answerWithin = Duration.seconds(5);

const frameWithin = { least: 1_000, most: 5_000 };

const nextFrame = "new Promise((resolve) => requestAnimationFrame(() => resolve(true)))";

const staleRounds = 3;

const mostScreens = 20;

const numbersOnTheWay = 4;

const numbered = "button, a, [role=button]";

const longestId = 200;

const looksBeforePress = 3;

const isDialog = Schema.is(Schema.Struct({ type: Schema.String }));

const Standing = Schema.Struct({ landing: Schema.String, asks: Schema.Boolean });

const Way = Schema.Struct({ x: Schema.Number, y: Schema.Number, height: Schema.Number, top: Schema.Number, atEnd: Schema.Boolean });

const Looked = Schema.Struct({
  loaded: Schema.Boolean,
  waits: Schema.Boolean,
  text: Schema.Number,
  entries: Schema.Number,
  passed: Schema.Number,
  empty: Schema.Number,
  total: Schema.Number,
  first: Schema.Number,
  shown: Schema.Number,
  way: Schema.optionalKey(Way),
});

const Bar = Schema.Struct({ last: Schema.Number, isOpen: Schema.Boolean, shown: Schema.Array(Schema.Number) });

const Spotted = Schema.Union([Schema.Struct({ kind: Schema.Literal("at"), x: Schema.Number, y: Schema.Number }), Schema.Struct({ kind: Schema.Literals(["none", "hidden", "covered", "several"]) })]);

const Link = Schema.Struct({ kind: Schema.String, name: Schema.String, id: Schema.optionalKey(Schema.String), url: Schema.optionalKey(Schema.String) });

const Extracted = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["absent", "changed"]) }),
  Schema.Struct({
    kind: Schema.Literal("read"),
    unread: Schema.Boolean,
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

const visited = (session: Session, frameId: string, worldName: string, activity: Activity, { operation, url, page, limit, pager, notAfter = Infinity }: PageVisit) =>
  Effect.gen(function* () {
    const lost = new ReplyLost({ operation });
    const { forMs = quietFor, withinMs = quietWithin } = page.quiet ?? {};
    const navigated = yield* Effect.mapError(session.send("Page.navigate", { url, transitionType: "auto_toplevel" }, Duration.millis(withinMs)), () => lost);
    const { loaderId } = navigated;
    if (loaderId === undefined) return yield* lost;
    const answered = yield* Effect.timeoutOption(
      Effect.gen(function* () {
        while (!activity.answered(loaderId)) yield* Effect.sleep(Duration.millis(10));
      }),
      Duration.seconds(1),
    );
    const refused = activity.refusal(loaderId);
    if (refused !== undefined) return { kind: "status", ...refused } satisfies PageFound;
    if (Option.isNone(answered) || navigated.errorText !== undefined) return yield* lost;

    const world = Effect.map(session.send("Page.createIsolatedWorld", { frameId, worldName }, answerWithin), ({ executionContextId }) => executionContextId);

    const drawnWithin = Effect.map(Clock.currentTimeMillis, (now) => Duration.millis(Math.max(frameWithin.least, Math.min(notAfter - now, frameWithin.most))));

    const drawn = Effect.flatMap(Effect.all([world, drawnWithin]), ([contextId, within]) => session.send("Runtime.evaluate", { expression: nextFrame, contextId, awaitPromise: true, returnByValue: true }, within)).pipe(
      Effect.retry({ while: (failure) => failure._tag === "Refused", times: 3 }),
      Effect.mapError((failure) => (failure._tag === "NoAnswer" ? new PageNotDrawn({ operation }) : lost)),
    );

    const ask = <I, O, A>(run: (input: I) => O, input: I, found: Schema.Codec<A, unknown>) =>
      Effect.gen(function* () {
        const top = (yield* session.send("Page.getFrameTree", {}, answerWithin)).frameTree.frame;
        const contextId = yield* world;
        const { result } = yield* session.send("Runtime.evaluate", { expression: seeing(page, run, input), contextId, awaitPromise: true, returnByValue: true }, answerWithin);
        return { ...(yield* Schema.decodeUnknownEffect(Schema.Struct({ standing: Standing, found }))(result.value)), loaderId: top.loaderId };
      }).pipe(Effect.orElseSucceed(() => undefined));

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
        const still = found !== undefined && found.loaded && !found.waits && current !== undefined && !activity.busy(current, page.unneeded) && found.shown !== before && seen?.text === found.text && seen.shown === found.shown && seen.landing === found.landing;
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

    const mouse = (type: "mouseMoved" | "mousePressed" | "mouseReleased", { x, y }: { readonly x: number; readonly y: number }) =>
      Effect.mapError(session.send("Input.dispatchMouseEvent", { type, x, y, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) }, answerWithin), () => lost);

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

    type Seen = typeof Looked.Type;

    let first: number | undefined;
    const noted = <S extends Seen>(seen: S) => {
      if (seen.entries > 0) first ??= seen.first;
      return seen;
    };

    const scrolled = Effect.fnUntraced(function* (isDone: (seen: Seen) => boolean, screens = Infinity) {
      let seen = yield* asked(look, { page }, Looked);
      let turns = 0;
      for (let stuck = 0; stuck < staleRounds; ) {
        const { way } = seen;
        if (way === undefined) return turns;
        yield* Effect.ignore(session.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: way.x, y: way.y, deltaX: 0, deltaY: way.height }, answerWithin));
        yield* Effect.sleep(between);
        seen = noted(yield* asked(look, { page }, Looked));
        turns += 1;
        if (isDone(seen) || turns >= screens || !(yield* inTime)) return turns;
        stuck = seen.way?.top === way.top ? stuck + 1 : 0;
      }
      return undefined;
    });

    const { entries } = page;
    let kept: number | undefined;
    if (entries === undefined) {
      yield* asked(look, { page, fromTop: true }, Looked);
      for (let screens = 0; state.way !== undefined; ) {
        const turns = screens < mostScreens && state.quiet && (yield* inTime) ? yield* scrolled((seen) => seen.way === undefined, mostScreens - screens) : undefined;
        if (turns === undefined) {
          unsettled = true;
          break;
        }
        screens += turns;
        state = yield* settledAfter();
      }
      unsettled ||= !state.quiet;
    } else {
      const wanted = Math.min(limit ?? entries.most, entries.most);
      const mostPresses = Math.ceil(entries.most / entries.perLoad);
      const around = entries.within === undefined ? {} : { within: entries.within };
      const { total } = noted(yield* asked(look, { page, fromTop: true }, Looked));
      const isEnough = ({ passed, empty }: Seen) => passed >= wanted && passed + empty >= total;
      state = { ...state, ...noted(yield* asked(look, { page }, Looked)) };
      let isWhole = false;
      for (let [stale, presses] = [0, 0]; !isWhole && stale < staleRounds && !isEnough(state) && state.quiet && (yield* inTime); ) {
        const before = state.entries;
        let isGone = entries.button === undefined;
        if (entries.button !== undefined && state.way?.atEnd === true) {
          const wantedButton = { ...around, button: entries.button };
          const done = presses < mostPresses ? yield* pressed(wantedButton) : (yield* spotAt(wantedButton)).kind;
          if (done === "changed") return { kind: "changed", landing: state.landing } satisfies PageFound;
          isGone = done === "none" || done === "hidden";
          if (done === "pressed") presses += 1;
          else if (!isGone) break;
          isGone &&= presses > 0;
          if (done === "pressed") {
            state = noted(yield* settledAfter());
            stale = state.entries > before ? 0 : stale + 1;
            continue;
          }
        }
        if ((yield* scrolled((seen) => isEnough(seen) || seen.way?.atEnd === true)) === undefined || state.way === undefined) break;
        state = noted(yield* settledAfter());
        stale = state.entries > before || state.way?.atEnd !== true ? 0 : stale + 1;
        isWhole = isGone && stale >= staleRounds;
      }
      if (isEnough(state)) kept = state.passed + state.empty;
      unsettled ||= !state.quiet || state.empty > 0 || (first !== undefined && state.first !== first) || !(isWhole || isEnough(state));
    }

    let further = false;
    if (pager !== undefined) {
      const { last, isOpen } = yield* asked(barOf, { within: pager.within, button: numbered }, Bar);
      further = last > 0 && (last !== pager.number || isOpen);
      unsettled ||= last === 0 && entries !== undefined && state.total >= entries.perLoad;
    }

    yield* drawn;
    const isDoubtful = !state.quiet || activity.failed(state.loaderId, page.unneeded);
    const read = yield* ask(extract, { page, isDoubtful, ...(kept === undefined ? {} : { kept }) }, Extracted);
    if (read === undefined) return yield* lost;
    yield* onCourse(read.standing);
    const {
      found: value,
      standing: { landing },
    } = read;
    if (value.kind !== "read") return { kind: value.kind, landing } satisfies PageFound;
    const { fields, regions, unread } = value;
    unsettled ||= unread || read.loaderId !== state.loaderId || activity.busy(read.loaderId, page.unneeded) || activity.failed(read.loaderId, page.unneeded);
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
        entries: state.total,
        ...(page.kept === undefined ? {} : { kept: page.kept.filter((name) => sent.has(name)) }),
        ...(unsettled ? { unsettled } : {}),
        ...(further ? { further } : {}),
      },
    } satisfies PageFound;
  }).pipe(Effect.catchTag("Ended", ({ found }) => Effect.succeed(found)));

const causeOf = (failure: BrowserFailure | SessionUnavailable) => `${failure._tag}${"method" in failure ? ` of ${failure.method}` : ""}${"detail" in failure ? `, ${failure.detail}` : ""}`;

export const pageReader = (generation: Generation, { account, origin, create, prepare }: PageTab): Effect.Effect<PageReader, SessionUnavailable, Scope.Scope> =>
  Effect.gen(function* () {
    const unavailable = new SessionUnavailable({ account });
    const crashed = yield* Deferred.make<void>();
    const { targetId, left, gone } = yield* guardedTab(generation, origin, create);
    const session = yield* attach(generation, targetId);
    const frameId = (yield* session.send("Page.getFrameTree", {})).frameTree.frame.id;
    const activity = activityOf(session.id, frameId, origin);
    const worldName = `ownmcp-${crypto.randomUUID()}`;
    const events = yield* generation.events;
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          const event = yield* PubSub.take(events);
          activity.hears(event);
          if (event.sessionId !== session.id) return;
          if (event.method === "Inspector.targetCrashed") yield* Deferred.succeed(crashed, undefined);
          if (event.method === "Page.javascriptDialogOpening" && isDialog(event.params)) yield* Effect.forkScoped(Effect.ignore(session.send("Page.handleJavaScriptDialog", { accept: event.params.type === "beforeunload" })));
        }),
      ),
    );
    yield* session.send("Page.enable", {});
    yield* session.send("Network.enable", {});
    yield* session.send("Network.setBypassServiceWorker", { bypass: true });
    yield* prepare(session.id);
    const over = Effect.flatMap(
      Effect.raceAll([Effect.as(gone, "it was closed"), Effect.as(Deferred.await(crashed), "it crashed"), Effect.map(generation.ended, causeOf)]),
      (cause) => Effect.andThen(Effect.logWarning(`the page tab of account ${account} ended: ${cause}`), unavailable),
    );
    return {
      targetId,
      visit: (visit) => {
        const { operation } = visit;
        const denied = Effect.andThen(left, new OriginDenied({ operation }));
        if (URL.parse(visit.url)?.origin !== origin) return Effect.fail(new OriginDenied({ operation }));
        return Effect.raceFirst(visited(session, frameId, worldName, activity, visit), Effect.raceFirst(denied, over));
      },
    } satisfies PageReader;
  }).pipe(
    Effect.tapError((failure) => Effect.logWarning(`the page tab of account ${account} not opened: ${causeOf(failure)}`)),
    Effect.mapError(() => new SessionUnavailable({ account })),
  );
