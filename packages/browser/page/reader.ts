import { landsOn, type Page, type PageRead } from "@ownmcp.dev/format/page";
import { OriginDenied, type PageVisit as Visit, ReplyLost, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { Clock, Data, Deferred, Duration, Effect, Option, PubSub, Schema, type Scope } from "effect";
import { attach, type Session } from "../cdp.ts";
import type { BrowserFailure } from "../errors.ts";
import type { Generation } from "../supervisor.ts";
import { type Activity, activityOf, type Refusal } from "./activity.ts";
import { extract, look, seeing, spotOf } from "./document.ts";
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

const drawnWithin = Duration.seconds(1);

const nextFrame = "new Promise((resolve) => requestAnimationFrame(() => resolve(true)))";

const staleRounds = 3;

const wheelDistance = 2_000;

const longestId = 200;

const looksBeforePress = 3;

const isDialog = Schema.is(Schema.Struct({ type: Schema.String }));

const Standing = Schema.Struct({ landing: Schema.String, asks: Schema.Boolean });

const Looked = Schema.Struct({ loaded: Schema.Boolean, text: Schema.Number, entries: Schema.Number, shown: Schema.Number });

const Spotted = Schema.Union([Schema.Struct({ kind: Schema.Literal("at"), x: Schema.Number, y: Schema.Number }), Schema.Struct({ kind: Schema.Literals(["none", "hidden", "covered", "several"]) })]);

const Link = Schema.Struct({ kind: Schema.String, name: Schema.String, id: Schema.optionalKey(Schema.String), url: Schema.optionalKey(Schema.String) });

const Extracted = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["absent", "changed"]) }),
  Schema.Struct({
    kind: Schema.Literal("read"),
    fields: Schema.Record(Schema.String, Schema.String),
    regions: Schema.Record(Schema.String, Schema.Struct({ text: Schema.String, links: Schema.Array(Link), cut: Schema.optionalKey(Schema.Literal(true)) })),
    entries: Schema.Number,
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

    const drawn = Effect.flatMap(world, (contextId) => session.send("Runtime.evaluate", { expression: nextFrame, contextId, awaitPromise: true, returnByValue: true }, drawnWithin)).pipe(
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
      let seen: (typeof Looked.Type & typeof Standing.Type) | undefined;
      let since = started;
      for (;;) {
        const answer = yield* ask(look, page, Looked);
        const now = yield* Clock.currentTimeMillis;
        const current = answer?.loaderId;
        const found = answer === undefined ? undefined : { ...answer.found, ...answer.standing };
        const still = found !== undefined && found.loaded && current !== undefined && !activity.busy(current) && found.shown !== before && seen?.text === found.text && seen.shown === found.shown && seen.landing === found.landing;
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

    const spotAt = Effect.fnUntraced(function* (wanted: Parameters<typeof spotOf>[0]) {
      const seen = yield* ask(spotOf, wanted, Spotted);
      if (seen === undefined) return yield* lost;
      yield* onCourse(seen.standing);
      return seen.found;
    });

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

    for (const wanted of [...(page.press === undefined ? [] : [{ button: page.press }]), ...(pager === undefined || pager.number === 1 ? [] : [{ within: pager.within, button: "button, a, [role=button]", text: String(pager.number) }])]) {
      const done = yield* pressed(wanted);
      if (done !== "pressed") return { kind: done === "changed" ? "changed" : "absent", landing: state.landing } satisfies PageFound;
      const { shown }: { readonly shown: number } = state;
      const turns = "text" in wanted;
      awaitsPress = false;
      state = yield* settledAfter(turns ? shown : undefined);
      if (turns && state.shown === shown) return { kind: "changed", landing: state.landing } satisfies PageFound;
      unsettled = !state.quiet;
    }

    const { entries } = page;
    if (entries !== undefined) {
      const wanted = Math.min(limit ?? entries.most, entries.most);
      const rounds = Math.ceil(entries.most / entries.perLoad);
      const around = entries.within === undefined ? {} : { within: entries.within };
      for (let [round, stale] = [0, 0]; round < rounds + staleRounds && stale < staleRounds && state.entries < wanted && state.quiet && (yield* Clock.currentTimeMillis) < notAfter; round += 1) {
        if (entries.button === undefined) {
          const spot = yield* spotAt(around);
          if (spot.kind !== "at") break;
          yield* Effect.ignore(session.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: spot.x, y: spot.y, deltaX: 0, deltaY: wheelDistance }, answerWithin));
        } else {
          if (round >= rounds) break;
          const done = yield* pressed({ ...around, button: entries.button });
          if (done === "changed") return { kind: "changed", landing: state.landing } satisfies PageFound;
          unsettled ||= done === "hidden" && round === 0;
          if (done !== "pressed") break;
        }
        const before = state.entries;
        state = yield* settledAfter();
        stale = state.entries > before ? 0 : stale + 1;
        unsettled ||= !state.quiet;
      }
    }

    yield* drawn;
    const read = yield* ask(extract, page, Extracted);
    if (read === undefined) return yield* lost;
    yield* onCourse(read.standing);
    const {
      found: value,
      standing: { landing },
    } = read;
    if (value.kind !== "read") return { kind: value.kind, landing } satisfies PageFound;
    const { fields, regions, entries: count } = value;
    const replied = (page.links ?? []).flatMap((link) => ("replies" in link ? [link] : []));
    const requests = replied.length === 0 ? [] : activity.replies(read.loaderId);
    const links = yield* Effect.forEach(replied, ({ kind, replies }) => Effect.map(idsIn(session, requests, replies), (ids) => ids.map((id) => ({ kind, name: "", id }))));
    const [first] = Object.keys(regions);
    const sent = new URL(landing).searchParams;
    return {
      kind: "read",
      page: {
        landing,
        fields,
        regions: Object.fromEntries(Object.entries(regions).map(([name, region]) => [name, name === first ? { ...region, links: [...region.links, ...links.flat()] } : region])),
        entries: count,
        ...(page.kept === undefined ? {} : { kept: page.kept.filter((name) => sent.has(name)) }),
        ...(unsettled ? { unsettled } : {}),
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
