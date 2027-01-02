import { type Element, type Press, type PressRead, takesLanguage } from "@ownmcp.dev/format/change";
import { landsOn, type Page } from "@ownmcp.dev/format/page";
import { OriginDenied, ReplyLost, SessionUnavailable, type Unwanted } from "@ownmcp.dev/core/executor";
import { establish, type Established, memoryCustodian, redact } from "@ownmcp.dev/core/redact";
import { Clock, Data, Duration, Effect, Exit, Schema, type Scope } from "effect";
import { credentialNames } from "../authoring/names.ts";
import type { Generation } from "../supervisor.ts";
import type { Refusal } from "./activity.ts";
import { acting, type Course, judging, listening, looking, releasing, type RowAt, type Standing, type Wanted } from "./aim.ts";
import type { Act, CodeSeen, FormSeen } from "./form.ts";
import { answerWithin, asked, drawn, key, mouse, navigated, openedTab, type OpenTab, type PageFailure, type PageTab, type Point } from "./tab.ts";
import { type Answers, walked } from "./walk.ts";

export type PressVisit<Refused = never> = {
  readonly operation: string;
  readonly url: string;
  readonly press: Press & Pick<Page, "landing">;
  readonly notAfter: number;
  readonly unpaused: Effect.Effect<void, Refused>;
  readonly wanted: Effect.Effect<void, Unwanted>;
  readonly row?: RowAt;
  readonly compare?: ReadonlyArray<{ readonly select: string; readonly value: string }>;
  readonly answers?: Answers;
  readonly keepsBox?: true;
  readonly proof?: { readonly url: string; readonly shows: Element | { readonly row: RowAt } };
};

export type Unpressed = { readonly kind: "absent" | "changed" | "differs" | "draft" | "elsewhere" | "language" | "late" | "several" | "unread"; readonly landing: string } | ({ readonly kind: "status" } & Refusal);

export type Pressed = { readonly kind: "did"; readonly did: PressRead } | Unpressed;

export class NotPressed extends Data.TaggedError("NotPressed")<{ readonly operation: string; readonly reason: Pressed | Exclude<PageFailure, ReplyLost> | Unwanted }> {}

export type HandOver<Refused = never> = (submit: (notAfter: number) => Effect.Effect<Pick<PressRead, "fields">, NotPressed | ReplyLost>) => Effect.Effect<void, NotPressed | ReplyLost | Refused>;

export type PagePresser = {
  readonly targetId: string;
  readonly press: <Refused = never>(visit: PressVisit<Refused>, handOver: HandOver<Refused>) => Effect.Effect<Pressed, PageFailure | Unwanted | Refused>;
};

class Ended extends Data.TaggedError("Ended")<{ readonly pressed: Pressed }> {}

const quietFor = 1_000;

const comparison: Effect.Effect<Established> = Effect.flatMap(establish(["page"], [memoryCustodian("page", [])]), (known) => (known._tag === "Established" ? Effect.succeed(known) : Effect.die(new Error("A comparison without credentials is always established."))));

const formQuietFor = 400;

const quietWithin = 15_000;

const answeredWithin = 15_000;

const shownWithin = 10_000;

const closedWithin = 3_000;

const releasedWithin = Duration.seconds(1);

const between = Duration.millis(200);

const looksBeforePress = 3;

const FieldLooked = Schema.Struct({ label: Schema.String, kind: Schema.Literals(["text", "number", "list", "choice", "choices", "suggestion", "checkbox", "unknown"]), required: Schema.Boolean, value: Schema.optionalKey(Schema.String), options: Schema.optionalKey(Schema.Array(Schema.String)) });

const FormLooked = Schema.Struct({
  fields: Schema.Array(FieldLooked),
  boxes: Schema.Array(Schema.Boolean),
  unseen: Schema.Array(FieldLooked),
  ticksUnseen: Schema.Boolean,
  codes: Schema.Array(Schema.Struct({ element: Schema.Number, key: Schema.String, name: Schema.String, label: Schema.String, labels: Schema.Array(Schema.String), value: Schema.String, shown: Schema.String })),
  nexts: Schema.Number,
  submits: Schema.Number,
  text: Schema.String,
});

const Looked = Schema.Struct({
  loaded: Schema.Boolean,
  standing: Schema.Struct({
    landing: Schema.String,
    language: Schema.String,
    asks: Schema.Boolean,
    rows: Schema.Number,
    compared: Schema.Array(Schema.Struct({ seen: Schema.Number, text: Schema.String })),
    ends: Schema.Array(Schema.Number),
    forms: Schema.Array(Schema.Number),
    form: Schema.optionalKey(FormLooked),
  }),
  submits: Schema.Number,
  offers: Schema.Array(Schema.String),
  spot: Schema.Union([Schema.Struct({ kind: Schema.Literal("at"), x: Schema.Number, y: Schema.Number }), Schema.Struct({ kind: Schema.Literals(["none", "several", "covered", "disabled", "submit"]) })]),
});
type Looked = typeof Looked.Type;

const Verdict = Schema.Literals(["none", "begun", "clicked", "stopped", "cut", "missed", "gone"]);

const folded = (text: string) => text.normalize("NFKC").trim().replaceAll(/\s+/gu, " ").toLowerCase();

const shapeOf = (seen: object | undefined) => JSON.stringify(seen, (name, value: unknown) => (name === "element" ? undefined : value));

const same = (left: string, right: string) => folded(left) !== "" && folded(left) === folded(right);

const coursed = <Refused>(tab: OpenTab, { operation, url, press, notAfter, unpaused, wanted: stillWanted, row, compare = [], answers, keepsBox, proof }: PressVisit<Refused>, handOver: HandOver<Refused>) => {
  const { activity } = tab;
  const lost = new ReplyLost({ operation });
  const ends = press.ends ?? [];
  const dialogs = press.form?.dialogs ?? [];
  const course: Course = { dialogs, ...(row === undefined ? {} : { row }), compare: compare.map(({ select }) => select), ends, submits: press.submit === undefined ? [] : [press.submit] };
  let landing = url;
  let isAccepted = false;
  let isTried = false;
  let isSent = false;
  let isOpened = false;
  let kept: string | undefined;
  let until = notAfter;
  let rewritten: Pick<PressRead, "fields"> = {};
  let held: ReadonlySet<string> = new Set();
  let rested = 0;
  let pointer: Point | undefined;

  let left: ReadonlySet<string> = new Set();

  const ended = (pressed: Pressed) => Effect.fail(new Ended({ pressed }));
  const refused = (kind: Exclude<Unpressed["kind"], "status">) => ended({ kind, landing });
  const unread = Effect.suspend(() => refused("unread"));
  const inTime = Effect.flatMap(Clock.currentTimeMillis, (now) => (now >= until ? refused("late") : Effect.void));
  const passed = () => activity.renewals(held);
  const begun = (loaderId: string) => activity.begun(loaderId, press.needed, passed());
  const isBusy = (loaderId: string, now: number) => activity.asking(loaderId, press.needed, now) || (isAccepted && activity.unanswered(press.needed, passed(), loaderId));
  const isRestless = (loaderId: string, now: number) => isBusy(loaderId, now) || begun(loaderId).all > rested;

  const onCourse = (loaderId: string, { asks, language, rows, compared, ends: shown, forms, form }: Standing, isAwaited = false) => {
    const refusal = activity.refusal(loaderId);
    const { pathname } = new URL(landing);
    if (refusal !== undefined) return ended({ kind: "status", ...refusal });
    if (!landsOn({}, url, pathname) && !landsOn(press, url, pathname)) return refused("elsewhere");
    if (!takesLanguage(press, language)) return refused("language");
    if (forms.length > 1 || (!isAwaited && (asks || (kept !== undefined && shapeOf(form) !== kept)))) return refused("changed");
    const counts = [...(row === undefined ? [] : [rows]), ...compared.map(({ seen }) => seen)];
    if (counts.some((count) => count !== 1)) return refused(isAccepted || counts.some((count) => count > 1) ? "changed" : "absent");
    if (!compared.every(({ text }, index) => same(text, compare[index]?.value ?? ""))) return refused(isAccepted ? "changed" : "differs");
    if (shown.some((count) => count > 1)) return refused("changed");
    const end = ends.find((_, index) => shown[index] === 1);
    return end === undefined ? Effect.void : ended({ kind: "did", did: { state: end.state } });
  };

  const withoutKeys = (looked: Looked): Effect.Effect<Looked> => {
    const { form } = looked.standing;
    if (form === undefined) return Effect.succeed(looked);
    const masked = (code: CodeSeen) => code.value === "" ? Effect.succeed(code) : Effect.map(Effect.flatMap(comparison, (known) => redact({ [code.name]: code.value }, known, credentialNames)), (copy) => ({ ...code, shown: Object.values(copy).join("") }));
    return Effect.map(Effect.orDie(Effect.forEach(form.codes, masked)), (codes) => ({ ...looked, standing: { ...looked.standing, form: { ...form, codes } } }));
  };

  const look = (wanted?: Wanted, arms = false) =>
    Effect.tap(Effect.flatMap(asked(tab, looking(course, wanted, arms), Looked), (seen) => (seen === undefined ? Effect.succeed(seen) : Effect.map(withoutKeys(seen.answer), (answer) => ({ ...seen, answer })))), (seen) =>
      Effect.sync(() => {
        landing = seen?.answer.standing.landing ?? landing;
      }),
    );

  const sighted = Effect.fnUntraced(function* (wanted: Wanted, arms: boolean) {
    const seen = (yield* look(wanted, arms)) ?? (yield* Effect.delay(look(wanted, arms), between));
    if (seen === undefined) return yield* unread;
    if (wanted.as !== "discards") yield* onCourse(seen.loaderId, seen.answer.standing);
    return seen;
  });

  const settled = Effect.fnUntraced(function* (wanted: Wanted | undefined, isReady: (seen: Looked) => boolean, quiet = quietFor, silent = quiet) {
    const started = yield* Clock.currentTimeMillis;
    let since = started;
    let asked = started;
    let before: string | undefined;
    let firsts = 0;
    let open = activity.changes();
    for (;;) {
      const seen = yield* look(wanted);
      const now = yield* Clock.currentTimeMillis;
      const shape = shapeOf(seen);
      const asks = seen === undefined ? firsts : begun(seen.loaderId).firsts;
      if (asks > firsts) since = asked = now;
      firsts = asks;
      if (seen === undefined || !seen.answer.loaded || isBusy(seen.loaderId, now) || !isReady(seen.answer)) since = asked = now;
      if (shape !== before) since = now;
      if (since === now) open = activity.changes();
      before = shape;
      if (seen !== undefined && isAccepted) yield* onCourse(seen.loaderId, seen.answer.standing, dialogs.length > 0 && (kept !== undefined || !isReady(seen.answer)));
      yield* inTime;
      const isQuiet = now - since >= quiet && now - asked >= silent;
      if (isQuiet || now - started >= quietWithin) {
        if (seen === undefined) return yield* unread;
        yield* onCourse(seen.loaderId, seen.answer.standing);
        if (!isAccepted) held = open;
        rested = begun(seen.loaderId).all;
        return yield* isQuiet ? Effect.succeed(seen.answer) : refused(isReady(seen.answer) ? "unread" : "changed");
      }
      yield* Effect.sleep(between);
    }
  });

  const moved = Effect.fnUntraced(function* (spot: Point) {
    if (pointer?.x === spot.x && pointer.y === spot.y) return;
    pointer = { x: spot.x, y: spot.y };
    yield* Effect.catch(mouse(tab, "mouseMoved", spot), () => unread);
  });

  const reached = Effect.fnUntraced(function* (wanted: Wanted) {
    let { spot } = (yield* sighted(wanted, false)).answer;
    for (let round = 0; round < looksBeforePress && spot.kind === "at"; round += 1) {
      yield* moved(spot);
      const { loaderId, answer } = yield* sighted(wanted, true);
      if (answer.spot.kind === "at" && answer.spot.x === spot.x && answer.spot.y === spot.y) return { loaderId, spot: answer.spot };
      spot = answer.spot;
    }
    return yield* refused(spot.kind === "several" && wanted.as === "submits" ? "several" : "changed");
  });

  const clicked = (point: Point) => Effect.uninterruptible(Effect.ensuring(Effect.ignore(mouse(tab, "mousePressed", point)), Effect.ignore(mouse(tab, "mouseReleased", point))));

  const judged = Effect.map(asked(tab, judging, Verdict), (seen) => seen?.answer);

  const verdict = Effect.flatMap(judged, (seen) => (seen === undefined ? Effect.delay(judged, between) : Effect.succeed(seen)));

  const opened = Effect.fnUntraced(function* (wanted: Wanted, onlyFocuses = false) {
    yield* unpaused;
    const { spot } = yield* reached(wanted);
    yield* inTime;
    isOpened = true;
    yield* clicked(spot);
    const seen = yield* verdict;
    if (seen === "clicked" || (onlyFocuses && seen === "cut")) return;
    yield* sighted(wanted, false);
    return yield* refused("changed");
  });

  const whileOpen = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.raceFirst(work, Effect.raceFirst(tab.denied(operation), tab.over));

  const isShown = ({ spot }: Looked) => spot.kind === "at" || spot.kind === "several";

  const reachedPage = Effect.gen(function* () {
    yield* Effect.catchTag(navigated(tab, { operation, url }, Duration.millis(quietWithin)), "ReplyLost", () => unread);
    const [first, ...further] = press.open.map((element, index): Wanted => ({ ...element, as: index === 0 && row !== undefined ? "opens in row" : "opens" }));
    if (first === undefined) return yield* Effect.die("a press opens something");
    const { standing, submits, spot } = yield* settled(first, () => true);
    if (submits > 0 || standing.forms.length > 0) return yield* refused("changed");
    if (spot.kind === "none") return yield* refused("absent");
    isAccepted = true;
    yield* Effect.catchTag(drawn(tab, operation, notAfter), "ReplyLost", () => unread);
    yield* opened(first);
    for (const next of further) {
      yield* settled(next, isShown);
      yield* opened(next);
    }
  });

  const acted = (act: Act) => Effect.flatMap(asked(tab, acting(dialogs, act), Schema.Boolean), (seen) => (seen === undefined ? unread : seen.answer ? Effect.void : refused("changed")));

  const typed = Effect.fnUntraced(function* (label: string, text: string) {
    yield* opened({ as: "fills", label }, true);
    yield* acted({ label });
    yield* Effect.catch(text === "" ? key(tab, "Backspace") : tab.session.send("Input.insertText", { text }, answerWithin), () => unread);
  });

  const walkedForm = walked<Ended | PageFailure | Refused>(
    {
      changed: refused("changed"),
      several: refused("several"),
      look: Effect.tap(Effect.map(look(), (seen) => seen?.answer), () => inTime),
      settled: (isLast) => settled({ as: "sends" }, ({ standing: { form } }) => form !== undefined && form.nexts + form.submits > 0, formQuietFor, isLast ? quietFor : formQuietFor),
      pressed: (wanted) => opened(wanted),
      typed,
      chosen: (label, option) => Effect.andThen(unpaused, acted({ label, option })),
      left: acted("leave"),
      kept: (form) => Effect.sync(() => void (kept = shapeOf(form))),
    },
    press.effect === "read" ? undefined : (answers ?? {}),
    keepsBox === true,
  );

  const isOver = ({ forms, asks }: Standing) => forms.length === 0 && !asks;

  const awaited = Effect.fnUntraced(function* (isDone: (seen: Looked) => boolean, wanted?: Wanted) {
    const started = yield* Clock.currentTimeMillis;
    for (;;) {
      const seen = (yield* look(wanted))?.answer;
      if ((seen !== undefined && isDone(seen)) || (yield* Clock.currentTimeMillis) - started >= closedWithin) return seen?.standing;
      yield* Effect.sleep(between);
    }
  });

  const discarded = Effect.gen(function* () {
    const [dialog] = (yield* awaited(({ standing }) => standing.forms.length > 0))?.forms ?? [];
    if (dialog === undefined) return true;
    for (const step of dialogs[dialog]?.discard ?? []) {
      const standing = yield* "key" in step ? awaited(() => true) : awaited((seen) => isShown(seen) || isOver(seen.standing), { ...step, as: "discards", dialog });
      if (standing !== undefined && isOver(standing)) return true;
      yield* Effect.ignore("key" in step ? key(tab, step.key) : Effect.flatMap(reached({ ...step, as: "discards", dialog }), ({ spot }) => clicked(spot)));
    }
    const left = yield* awaited(({ standing }) => isOver(standing));
    return left !== undefined && isOver(left);
  });

  const withDraft = <A, E>(work: Effect.Effect<A, E | Ended>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(restore(work));
        if (!isOpened || isSent) return yield* exit;
        const isGone = yield* Effect.orElseSucceed(Effect.raceFirst(discarded, tab.over), () => undefined);
        return yield* isGone === true || Exit.hasInterrupts(exit) ? exit : refused("draft");
      }),
    );

  const stilled = Effect.fnUntraced(function* (wanted: Wanted) {
    for (;;) {
      const seen = yield* look(wanted);
      if (seen !== undefined && isRestless(seen.loaderId, yield* Clock.currentTimeMillis)) yield* settled(wanted, isShown, formQuietFor, quietFor);
      const found = yield* reached(wanted);
      if (!isRestless(found.loaderId, yield* Clock.currentTimeMillis)) return found;
    }
  });

  const submitted = (wanted: Wanted) => (within: number) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (isTried) return yield* isSent ? lost : new NotPressed({ operation, reason: { kind: "unread", landing } });
        isTried = true;
        until = Math.min(within, notAfter);
        const checked = Effect.tap(stilled(wanted), () => Effect.andThen(inTime, stillWanted));
        const { spot } = yield* Effect.mapError(restore(whileOpen(checked)), (failure) => new NotPressed({ operation, reason: failure._tag === "Ended" ? failure.pressed : failure }));
        left = activity.changes();
        isSent = true;
        yield* clicked(spot);
        const seen = yield* Effect.exit(restore(Effect.raceFirst(verdict, tab.over)));
        if (Exit.isSuccess(seen) && (seen.value === "clicked" || (seen.value === "gone" && proof !== undefined))) return rewritten;
        if (!Exit.isSuccess(seen) || seen.value !== "stopped") return yield* lost;
        isSent = false;
        return yield* new NotPressed({ operation, reason: { kind: "changed", landing } });
      }),
    );

  const proven = Effect.gen(function* () {
    if (proof === undefined) return yield* lost;
    const { shows } = proof;
    const wanted = new URL(proof.url);
    const shown: Course = { ...("row" in shows ? { row: shows.row, ends: [] } : { ends: [shows] }), compare: [], submits: [], dialogs: [] };
    const started = yield* Clock.currentTimeMillis;
    for (let [now, since] = [started, started]; now - since < quietFor && now - started < answeredWithin && now < notAfter; now = yield* Clock.currentTimeMillis) {
      if (activity.unanswered(press.needed, left)) since = now;
      yield* Effect.sleep(between);
    }
    if ((yield* navigated(tab, { operation, url: proof.url }, Duration.millis(quietWithin))) !== undefined) return yield* lost;
    const loaded = yield* Clock.currentTimeMillis;
    for (let now = loaded; now - loaded < shownWithin && now < notAfter; now = yield* Clock.currentTimeMillis) {
      const seen = (yield* asked(tab, looking(shown), Looked))?.answer.standing;
      const at = seen === undefined ? undefined : new URL(seen.landing);
      const isThere = at !== undefined && landsOn({}, proof.url, at.pathname) && [...wanted.searchParams].every(([name, value]) => at.searchParams.getAll(name).includes(value));
      if (isThere && ("row" in shows ? seen?.rows : seen?.ends[0]) === 1) return;
      yield* Effect.sleep(between);
    }
    return yield* lost;
  });

  const handed = Effect.fnUntraced(function* (wanted: Wanted) {
    yield* Effect.matchEffect(handOver(submitted(wanted)), {
      onSuccess: () => Effect.void,
      onFailure: (failure): Effect.Effect<never, Ended | PageFailure | Unwanted | Refused> => {
        if (!(failure instanceof NotPressed)) return Effect.fail(failure);
        return "_tag" in failure.reason ? Effect.fail(failure.reason) : ended(failure.reason);
      },
    });
    if (!isSent) return yield* unread;
  });

  const formed = Effect.gen(function* () {
    const { fields, isReady, rewritten: own } = yield* whileOpen(Effect.andThen(reachedPage, walkedForm));
    if (press.effect === "read") return { state: "done", fields };
    if (!isReady) return { state: "needs_answers", fields };
    if (own.length > 0) rewritten = { fields: own };
    yield* handed({ as: "sends" });
    return { state: "done", ...rewritten };
  });

  const submitting = Effect.gen(function* () {
    if (press.submit === undefined) return yield* Effect.die("a press without a form submits one element");
    const submit: Wanted = { ...press.submit, as: "submits" };
    yield* whileOpen(Effect.andThen(reachedPage, Effect.andThen(settled(submit, isShown), reached(submit))));
    yield* handed(submit);
    return { state: "done" };
  });

  const pressed = Effect.gen(function* () {
    const did: PressRead = yield* dialogs.length > 0 ? withDraft(formed) : submitting;
    if (isSent) yield* Effect.mapError(Effect.raceFirst(proven, tab.over), () => lost);
    return { kind: "did", did } satisfies Pressed;
  });

  return Effect.matchEffect(pressed, {
    onSuccess: (done): Effect.Effect<Pressed> => Effect.succeed(done),
    onFailure: (failure): Effect.Effect<Pressed, PageFailure | Unwanted | Refused> => (failure instanceof Ended ? Effect.succeed(failure.pressed) : Effect.fail(failure)),
  });
};

export const pagePresser = (generation: Generation, place: PageTab): Effect.Effect<PagePresser, SessionUnavailable, Scope.Scope> =>
  Effect.gen(function* () {
    const tab = yield* openedTab(generation, place);
    const guarded = <A, E>(until: number, work: Effect.Effect<A, E>) =>
      Effect.acquireUseRelease(
        Effect.mapError(tab.session.send("Page.addScriptToEvaluateOnNewDocument", { source: listening(until), worldName: tab.worldName }), () => new SessionUnavailable({ account: place.account })),
        () => work,
        ({ identifier }) => Effect.andThen(Effect.ignore(tab.session.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, releasedWithin)), asked(tab, releasing, Schema.Boolean, releasedWithin)),
      );
    return {
      targetId: tab.targetId,
      press: (visit, handOver) =>
        [visit.url, ...(visit.proof === undefined ? [] : [visit.proof.url])].some((url) => URL.parse(url)?.origin !== place.origin) ? Effect.fail(new OriginDenied({ operation: visit.operation })) : guarded(visit.notAfter, coursed(tab, visit, handOver)),
    } satisfies PagePresser;
  });
