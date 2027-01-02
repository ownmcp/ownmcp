import { describe, expect, test } from "bun:test";
import type { ConnectPhase } from "@ownmcp.dev/contracts/connect";
import type { AccountState } from "@ownmcp.dev/contracts/grant";
import { DateTime } from "effect";
import { firstTurn } from "$lib/turn.ts";
import { answered, asked, begun, cancelling, cooled, dismissed, followed, hidden, type Known, noted, nothingKnown, pausesUntil, read, refused, rested, shownSignIn, signInFor, signInOf, startedBetween, type Target, unstarted } from "./connecting.ts";

const first = "0190f3a0-0000-7000-8000-000000000001";

const second = "0190f3a0-0000-7000-8000-000000000002";

const ann: Target = { integration: "site", account: "ann" };

const added: Target = { integration: "site", account: null };

const account = (selector: string, state: AccountState) => ({ selector, label: selector, integration: "site", executionPlacement: "device", integrationInstalled: true, state });

const runs = (attempt: string, state: ConnectPhase, repaired?: string) => ({ attempt, integration: "site", state, ...(repaired === undefined ? {} : { account: repaired }) });

const listedWith = (accounts: "one" | "several") => (known: Known, states: Readonly<Record<string, AccountState>>, ...attempts: ReadonlyArray<ReturnType<typeof runs>>) =>
  read(known, { accounts: Object.entries(states).map(([selector, state]) => account(selector, state)), asked: firstTurn, attempts, sites: [{ integration: "site", label: "Site", logo: "<svg/>", auth: "browserSession", accounts }] });

const listed = listedWith("one");

const listedBeside = listedWith("several");

const seen = (known: Known) => known.signIns.map(({ account, attempt, step }) => [account, attempt, step._tag]);

const pressed = (known: Known, wanted: Target) => {
  const next = begun(known, wanted, "row");
  const started = startedBetween(known, next, wanted);
  if (started === null) throw new Error("The press started nothing.");
  return { next, started };
};

const startedWith = (known: Known, wanted: Target, state: Parameters<typeof answered>[2]) => {
  const { next, started } = pressed(known, wanted);
  return answered(next, started, state);
};

const bob: Target = { integration: "site", account: "bob" };

const limited = { _tag: "Failure", error: { _tag: "AccountLimitReached" } } as const;

const answer = (known: Known, state: Parameters<typeof answered>[2]) => followed(known, state.attempt, { _tag: "Answer", answer: state });

describe("the sign-ins that the app knows", () => {
  test("a list that was read before an end brings the ended sign-in back neither as running nor as failed", () => {
    const running = listed(nothingKnown, { ann: "signedOut" }, runs(first, "waiting", "ann"));
    const over = answer(running, { state: "cancelled", attempt: first, by: "caller" });
    expect(seen(running)).toEqual([["ann", first, "Waiting"]]);
    expect(seen(listed(over, { ann: "signedOut" }, runs(first, "waiting", "ann")))).toEqual([]);
  });

  test("a list that was read before the newest answer does not turn a phase back", () => {
    const running = answer(listed(nothingKnown, { ann: "signedOut" }, runs(first, "opening", "ann")), { state: "checking", attempt: first });
    expect(seen(listed(running, { ann: "signedOut" }, runs(first, "opening", "ann")))).toEqual([["ann", first, "Checking"]]);
    expect(seen(answer(running, { state: "waiting", attempt: first, finish: "close_window" }))).toEqual([["ann", first, "Checking"]]);
  });

  test("a sign-in that the engine answered with cancelled is over, whatever a later answer says", () => {
    const running = listed(nothingKnown, { ann: "signedOut" }, runs(first, "waiting", "ann"));
    const cancelled = answer(running, { state: "cancelled", attempt: first, by: "window" });
    expect(seen(answer(cancelled, { state: "connected", attempt: first, account: "ann" }))).toEqual([["ann", first, "Closed"]]);
    expect(cancelled.accounts?.map(({ state }) => state)).toEqual(["signedOut"]);
  });

  test.each(["site", "window", "engine"] as const)("a sign-in that the %s cancelled says so", (by) => {
    const running = listed(nothingKnown, { ann: "signedOut" }, runs(first, "step", "ann"));
    expect(signInOf(answer(running, { state: "cancelled", attempt: first, by }), ann)?.step).toEqual({ _tag: "Closed", by });
  });

  test("a start that joins a sign-in of the site keeps one row, which belongs to the wanted account", () => {
    const running = listed(nothingKnown, { ann: "disconnected" }, runs(first, "waiting"));
    const joined = startedWith(running, ann, { state: "waiting", attempt: first, finish: "close_window" });
    expect(seen(joined)).toEqual([["ann", first, "Waiting"]]);
    expect(shownSignIn(joined)?.account).toBe("ann");
  });

  test("a new account that joins the repair of a disconnected one shows that repair", () => {
    const running = listed(nothingKnown, { ann: "disconnected" }, runs(first, "waiting", "ann"));
    const joined = startedWith(running, added, { state: "waiting", attempt: first, finish: "close_window" });
    expect(seen(joined)).toEqual([["ann", first, "Waiting"]]);
    expect(shownSignIn(joined)?.attempt).toBe(first);
  });

  test("a failed sign-in stands until the next start of its account, also of one that another program makes", () => {
    const failed = answer(listed(nothingKnown, { ann: "signedOut" }, runs(first, "waiting", "ann")), { state: "cancelled", attempt: first, by: "window" });
    expect(seen(listed(failed, { ann: "signedOut" }))).toEqual([["ann", first, "Closed"]]);
    expect(seen(listed(failed, { ann: "signedOut" }, runs(second, "opening", "ann")))).toEqual([["ann", second, "Opening"]]);
  });

  test("a failed sign-in leaves with the state that it was for, unless its dialog is open", () => {
    const failed = answer(listed(nothingKnown, { ann: "signedOut" }, runs(first, "waiting", "ann")), { state: "cancelled", attempt: first, by: "engine" });
    expect(seen(listed(failed, { ann: "disconnected" }))).toEqual([]);
    const open = answer(startedWith(listed(nothingKnown, { ann: "signedOut" }), ann, { state: "opening", attempt: first }), { state: "cancelled", attempt: first, by: "engine" });
    expect(seen(listed(open, { ann: "disconnected" }))).toEqual([["ann", first, "Closed"]]);
    expect(seen(hidden(listed(open, { ann: "disconnected" }), false))).toEqual([]);
  });

  test("a result that the engine no longer has counts as connected only when the account became usable since the start", () => {
    const gone = { _tag: "Failure", error: { _tag: "ReceiptUnavailable" } } as const;
    const signedOut = listed(nothingKnown, { ann: "signedOut" }, runs(first, "waiting", "ann"));
    expect(seen(followed(noted(signedOut, "ann", "active"), first, gone))).toEqual([]);
    expect(seen(followed(signedOut, first, gone))).toEqual([["ann", first, "Failed"]]);
    const active = listed(nothingKnown, { ann: "active" }, runs(first, "waiting", "ann"));
    expect(seen(followed(active, first, gone))).toEqual([["ann", first, "Failed"]]);
  });

  test("a failed sign-in of another account stays beside the accounts from before it, and leaves once a further one is there", () => {
    const failed = answer(listedBeside(nothingKnown, { ann: "active" }, runs(first, "waiting")), { state: "cancelled", attempt: first, by: "window" });
    expect(seen(listedBeside(failed, { ann: "active" }))).toEqual([[null, first, "Closed"]]);
    expect(seen(listedBeside(failed, { ann: "active", bob: "active" }))).toEqual([]);
  });

  test("a result of another account that the engine no longer has counts as connected only when a further account is there", () => {
    const lost = { _tag: "Failure", error: { _tag: "ReceiptUnavailable" } } as const;
    const { next, started } = pressed(listedBeside(nothingKnown, { ann: "active" }), added);
    const running = answered(next, started, { state: "opening", attempt: first });
    expect(seen(followed(running, first, lost))).toEqual([[null, first, "Failed"]]);
    const arrived = followed(listedBeside(running, { ann: "active", bob: "active" }, runs(first, "checking")), first, lost);
    expect({ seen: seen(arrived), left: arrived.left.account }).toEqual({ seen: [], left: "bob" });
  });

  test("a site that slowed OwnMCP down is not asked again before its time, whatever a person presses", () => {
    const running = listed(nothingKnown, { ann: "signedOut" }, runs(first, "waiting", "ann"));
    const until = DateTime.makeUnsafe("2099-12-24T14:05:00.000Z");
    const cooling = followed(running, first, { _tag: "Failure", error: { _tag: "Cooldown", until, untilOrigin: "provider" } });
    for (const later of [begun(cooling, ann, "row"), hidden(asked(cooling, ann, "row"), false), begun(dismissed(cooling, ann), ann, "row")]) expect(seen(later)).toEqual([["ann", first, "Failed"]]);
    expect(signInFor(dismissed(cooling, ann), ann)).toBeNull();
  });

  test("a pause beside the open window stays over when the engine repeats it, and a longer one begins again", () => {
    const paused = (known: Known, until: string) => answer(known, { state: "waiting", attempt: first, finish: "close_window", cooldown: { until: DateTime.makeUnsafe(until), untilOrigin: "provider" } });
    const waitsFor = (known: Known) => known.signIns.map(pausesUntil);
    const [short, long] = ["2099-12-24T14:05:00.000Z", "2099-12-24T14:30:00.000Z"];
    const running = paused(listed(nothingKnown, { ann: "signedOut" }, runs(first, "waiting", "ann")), short);
    const over = rested(running, Date.parse(short));
    expect([running, over, paused(over, short), paused(over, long)].map(waitsFor)).toEqual([[Date.parse(short)], [null], [null], [Date.parse(long)]]);
  });

  test("a dismissed sentence of a site that had to rest offers Try again in its reopened dialog once the time is over", () => {
    const running = listed(nothingKnown, { ann: "signedOut" }, runs(first, "waiting", "ann"));
    const cooling = followed(running, first, { _tag: "Failure", error: { _tag: "Cooldown", until: DateTime.makeUnsafe("2099-12-24T14:05:00.000Z"), untilOrigin: "provider" } });
    const reopened = asked(dismissed(cooling, ann), ann, "row");
    expect(shownSignIn(reopened)?.step._tag).toBe("Failed");
    expect(shownSignIn(cooled(reopened, ann))?.step).toMatchObject({ _tag: "Failed", again: true });
  });

  test("a site that has to rest is not asked before its time after the account changed its state, and its sentence leaves", () => {
    const running = listed(nothingKnown, { ann: "signedOut" }, runs(first, "waiting", "ann"));
    const cooling = followed(running, first, { _tag: "Failure", error: { _tag: "Cooldown", until: DateTime.makeUnsafe("2099-12-24T14:05:00.000Z"), untilOrigin: "provider" } });
    const removed = listed(cooling, { ann: "disconnected" });
    expect(signInFor(removed, ann)).toBeNull();
    expect(seen(begun(removed, ann, "row"))).toEqual([["ann", first, "Failed"]]);
    expect(seen(cooled(removed, ann))).toEqual([]);
  });

  test("the open dialog of a new account goes on when a start for an account joins its sign-in", () => {
    const running = listed(nothingKnown, { ann: "disconnected" }, runs(first, "waiting"));
    const { next, started } = pressed(running, ann);
    const joined = answered(asked(next, added, "row"), started, { state: "waiting", attempt: first, finish: "close_window" });
    expect(seen(joined)).toEqual([["ann", first, "Waiting"]]);
    expect(shownSignIn(joined)?.attempt).toBe(first);
  });

  test("the end of a sign-in leaves the dialog of another account open", () => {
    const both = listed(nothingKnown, { ann: "signedOut", bob: "signedOut" }, runs(first, "waiting", "ann"), runs(second, "waiting", "bob"));
    const open = asked(both, bob, "row");
    expect(shownSignIn(open)?.account).toBe("bob");
    for (const state of [{ state: "connected", attempt: first, account: "ann" }, { state: "cancelled", attempt: first, by: "caller" }] as const) expect(shownSignIn(answer(open, state))?.account).toBe("bob");
  });

  test("a hidden sign-in that ends with another account leaves nothing behind, and an open one names that account", () => {
    const hiddenOne = listed(nothingKnown, { ann: "disconnected", bob: "disconnected" }, runs(first, "waiting", "ann"));
    const end = { state: "connected", attempt: first, account: "bob" } as const;
    expect(seen(answer(hiddenOne, end))).toEqual([]);
    expect(shownSignIn(answer(asked(hiddenOne, ann, "row"), end))?.step).toEqual({ _tag: "Other", account: "bob" });
  });

  test("a site whose place is taken offers the sign-in again once a list shows no other account there, in the row and in the open dialog", () => {
    const running = listed(nothingKnown, { ann: "disconnected", bob: "active" }, runs(first, "waiting", "ann"));
    const row = followed(running, first, limited);
    expect(seen(listed(row, { ann: "disconnected", bob: "paused" }))).toEqual([["ann", first, "Failed"]]);
    expect(seen(listed(row, { ann: "disconnected", bob: "disconnected" }))).toEqual([]);
    const dialog = listed(followed(asked(running, ann, "row"), first, limited), { ann: "disconnected", bob: "disconnected" });
    expect(seen(dialog)).toEqual([]);
    expect(dialog.screen?.of).toEqual({ ...ann, asks: true });
  });

  test("a start that never went out ends in its dialog, and closes it when the person had pressed Cancel", () => {
    const known = listed(nothingKnown, { ann: "signedOut" });
    const { next, started } = pressed(known, ann);
    expect(shownSignIn(unstarted(next, started))?.step).toEqual({ _tag: "NotStarted" });
    for (const ended of [unstarted(cancelling(next, ann), started), refused(cancelling(next, ann), started, { _tag: "OutcomeUnknown" })]) {
      expect(seen(ended)).toEqual([]);
      expect(ended.screen).toBeNull();
    }
  });

  test("an answer that belongs to an earlier start changes nothing in the next one", () => {
    const known = listed(nothingKnown, { ann: "signedOut" });
    const { started } = pressed(known, ann);
    const { next } = pressed({ ...known, begins: started.began }, ann);
    expect(refused(next, started, { _tag: "OutcomeUnknown" })).toBe(next);
    expect(unstarted(next, started)).toBe(next);
  });
});
