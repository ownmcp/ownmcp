import { describe, expect, test } from "bun:test";
import type { ConnectPhase } from "@ownmcp/contracts/connect";
import type { AccountState } from "@ownmcp/contracts/grant";
import { DateTime } from "effect";
import { answered, asked, begun, followed, hidden, type Known, noted, nothingKnown, read, shownSignIn, type Target } from "./connecting.ts";

const first = "0190f3a0-0000-7000-8000-000000000001";

const second = "0190f3a0-0000-7000-8000-000000000002";

const ann: Target = { integration: "site", account: "ann" };

const added: Target = { integration: "site", account: null };

const account = (selector: string, state: AccountState) => ({ selector, label: selector, integration: "site", executionPlacement: "device", state });

const runs = (attempt: string, state: ConnectPhase, repaired?: string) => ({ attempt, integration: "site", state, ...(repaired === undefined ? {} : { account: repaired }) });

const listed = (known: Known, states: Readonly<Record<string, AccountState>>, ...attempts: ReadonlyArray<ReturnType<typeof runs>>) =>
  read(known, { accounts: Object.entries(states).map(([selector, state]) => account(selector, state)), asked: 0, attempts, sites: [{ integration: "site", label: "Site", logo: "<svg/>", auth: "browserSession" }] });

const seen = (known: Known) => known.signIns.map(({ account, attempt, step }) => [account, attempt, step._tag]);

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

  test("a start that joins a sign-in of the site keeps one row, which belongs to the wanted account", () => {
    const running = listed(nothingKnown, { ann: "disconnected" }, runs(first, "waiting"));
    const joined = answered(begun(running, ann, "row"), ann, { state: "waiting", attempt: first, finish: "close_window" });
    expect(seen(joined)).toEqual([["ann", first, "Waiting"]]);
    expect(shownSignIn(joined)?.account).toBe("ann");
  });

  test("a new account that joins the repair of a disconnected one shows that repair", () => {
    const running = listed(nothingKnown, { ann: "disconnected" }, runs(first, "waiting", "ann"));
    const joined = answered(begun(running, added, "header"), added, { state: "waiting", attempt: first, finish: "close_window" });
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
    const open = answer(answered(begun(listed(nothingKnown, { ann: "signedOut" }), ann, "row"), ann, { state: "opening", attempt: first }), { state: "cancelled", attempt: first, by: "engine" });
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

  test("a site that slowed OwnMCP down is not asked again before its time, whatever a person presses", () => {
    const running = listed(nothingKnown, { ann: "signedOut" }, runs(first, "waiting", "ann"));
    const until = DateTime.makeUnsafe("2099-12-24T14:05:00.000Z");
    const cooling = followed(running, first, { _tag: "Failure", error: { _tag: "Cooldown", until, untilOrigin: "provider" } });
    for (const pressed of [begun(cooling, ann, "row"), hidden(asked(cooling, ann, "row"), false)]) expect(seen(pressed)).toEqual([["ann", first, "Failed"]]);
  });
});
