import { expect, test } from "bun:test";
import { type Attempt, type AttemptEvent, next } from "./connect.ts";

type Named = { readonly person: string; readonly other: string; readonly window: string };

const attempts: { readonly [name: string]: Attempt<Named> } = {
  preparing: { _tag: "Preparing" },
  looking: { _tag: "Looking" },
  "clearing before the window": { _tag: "Clearing", before: "window", other: "bob" },
  "clearing before the end": { _tag: "Clearing", before: "end", other: "bob" },
  opening: { _tag: "Opening" },
  waiting: { _tag: "Waiting", window: "w-1", finish: "automatic" },
  "waiting for the person": { _tag: "Waiting", window: "w-1", finish: "close_window" },
  "waiting after a refusal": { _tag: "Waiting", window: "w-1", finish: "close_window", refusal: { _tag: "RequestDenied" } },
  "waiting for the site": { _tag: "Waiting", window: "w-1", finish: "close_window", cooldown: { until: 1_000, untilOrigin: "provider" } },
  "checking after the person": { _tag: "Checking", closedBy: "person" },
  "checking after Chrome": { _tag: "Checking", closedBy: "chrome" },
  "checking after the engine": { _tag: "Checking", closedBy: "engine" },
  publishing: { _tag: "Publishing", person: "ann" },
  connected: { _tag: "Ended", result: { _tag: "Connected", account: "a" } },
  cancelled: { _tag: "Ended", result: { _tag: "Cancelled", by: "caller" } },
  failed: { _tag: "Ended", result: { _tag: "Failed", error: { _tag: "StoreLocked" } } },
};

const events: { readonly [name: string]: AttemptEvent<Named> } = {
  "prepared to look": { _tag: "Prepared", look: true },
  "prepared for the window": { _tag: "Prepared", look: false },
  "expected person": { _tag: "Found", finding: { _tag: "Expected", person: "ann" } },
  "other person": { _tag: "Found", finding: { _tag: "Other", other: "bob" } },
  nobody: { _tag: "Found", finding: { _tag: "Nobody" } },
  checkpoint: { _tag: "Found", finding: { _tag: "Unknown", error: { _tag: "AccountCheckpoint" } } },
  cleared: { _tag: "Cleared" },
  opened: { _tag: "Opened", window: "w-1" },
  "closed by the person": { _tag: "WindowClosed", by: "person" },
  "closed by the engine": { _tag: "WindowClosed", by: "engine" },
  "asks no more": { _tag: "AsksNoMore" },
  "is refused": { _tag: "AsksNoMore", refusal: { _tag: "RequestDenied" } },
  "site asks to wait": { _tag: "Paused", cooldown: { until: 1_000, untilOrigin: "provider" } },
  "site asks to wait longer": { _tag: "Paused", cooldown: { until: 2_000, untilOrigin: "core" } },
  "Chrome ended": { _tag: "WindowClosed", by: "chrome" },
  published: { _tag: "Published", account: "a" },
  superseded: { _tag: "Superseded" },
  cancel: { _tag: "Cancel", by: "caller" },
  "engine stops": { _tag: "Cancel", by: "engine" },
  "store refuses": { _tag: "Refused", error: { _tag: "StoreRefused" } },
};

const besides = ({ refusal, cooldown }: Pick<Extract<Attempt<Named>, { readonly _tag: "Waiting" }>, "refusal" | "cooldown">) => `${refusal === undefined ? "" : ` with ${refusal._tag}`}${cooldown === undefined ? "" : ` until ${cooldown.until}`}`;

const shown = (attempt: Attempt<Named>) => {
  switch (attempt._tag) {
    case "Clearing":
      return `Clearing ${attempt.other} before ${attempt.before}`;
    case "Waiting":
      return `Waiting for ${attempt.window}, ${attempt.finish}${besides(attempt)}`;
    case "Checking":
      return `Checking after ${attempt.closedBy}${besides(attempt)}`;
    case "Publishing":
      return `Publishing ${attempt.person}`;
    case "Ended":
      return attempt.result._tag === "Connected" ? `Connected ${attempt.result.account}` : attempt.result._tag === "Cancelled" ? `Cancelled by ${attempt.result.by}` : `Failed ${attempt.result.error._tag}`;
    default:
      return attempt._tag;
  }
};

test("each event moves an attempt as the table says, and every other event leaves it as it is", () => {
  const moves = Object.fromEntries(
    Object.entries(attempts).map(([name, attempt]) => [name, Object.fromEntries(Object.entries(events).flatMap(([event, sent]) => (next(attempt, sent) === attempt ? [] : [[event, shown(next(attempt, sent))]])))]),
  );
  const open = { cancel: "Cancelled by caller", "engine stops": "Cancelled by engine", "store refuses": "Failed StoreRefused" };
  const closes = (refusal: string) => ({ "closed by the person": `Checking after person${refusal}`, "closed by the engine": `Checking after engine${refusal}`, "Chrome ended": `Checking after chrome${refusal}` });
  const pauses = (refusal = "") => ({ "site asks to wait": `Waiting for w-1, close_window${refusal} until 1000`, "site asks to wait longer": `Waiting for w-1, close_window${refusal} until 2000` });
  expect(moves).toEqual({
    preparing: { "prepared to look": "Looking", "prepared for the window": "Opening", ...open },
    looking: { "expected person": "Publishing ann", "other person": "Clearing bob before window", nobody: "Opening", checkpoint: "Opening", ...open },
    "clearing before the window": { cleared: "Opening", ...open },
    "clearing before the end": { cleared: "Failed AccountIdentityMismatch", ...open },
    opening: { opened: "Waiting for w-1, automatic", ...open },
    waiting: { ...closes(""), "asks no more": "Waiting for w-1, close_window", "is refused": "Waiting for w-1, close_window with RequestDenied", ...pauses(), ...open },
    "waiting for the person": { ...closes(""), ...pauses(), ...open },
    "waiting after a refusal": { ...closes(" with RequestDenied"), ...pauses(" with RequestDenied"), ...open },
    "waiting for the site": { ...closes(" until 1000"), "site asks to wait longer": "Waiting for w-1, close_window until 2000", ...open },
    "checking after the person": { "expected person": "Publishing ann", "other person": "Clearing bob before end", nobody: "Cancelled by window", checkpoint: "Failed AccountCheckpoint", ...open },
    "checking after Chrome": { "expected person": "Publishing ann", "other person": "Clearing bob before end", nobody: "Failed SessionUnavailable", checkpoint: "Failed AccountCheckpoint", ...open },
    "checking after the engine": { "expected person": "Publishing ann", "other person": "Clearing bob before end", nobody: "Failed SessionUnavailable", checkpoint: "Failed AccountCheckpoint", ...open },
    publishing: { published: "Connected a", superseded: "Cancelled by engine", "store refuses": "Failed StoreRefused" },
    connected: {},
    cancelled: {},
    failed: {},
  });
});

const drawing = (seed: number) => {
  let state = seed >>> 0;
  return (bound: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * bound);
  };
};

const fromOutside = (event: AttemptEvent<Named>) => event._tag === "Cancel" || event._tag === "Refused";

const ofTheWindow = (event: AttemptEvent<Named>) => event._tag === "WindowClosed" || event._tag === "AsksNoMore" || event._tag === "Paused";

const endsByItself = (attempt: Attempt<Named>) => Object.values(events).some((event) => !fromOutside(event) && !ofTheWindow(event) && next(attempt, event) !== attempt);

test("no sequence of events breaks a law of an attempt", () => {
  const draw = drawing(20_261_223);
  const sent = Object.values(events);
  const broken = new Set<string>();
  const visited = new Set<string>();
  for (let sequence = 0; sequence < 4_000; sequence++) {
    let attempt: Attempt<Named> = { _tag: "Preparing" };
    let publications = 0;
    let prepared = false;
    for (let step = 0; step < 40; step++) {
      const moving = sent.filter((event) => !fromOutside(event) && next(attempt, event) !== attempt);
      const among = draw(4) > 0 && moving.length > 0 ? moving : sent;
      const event = among[draw(among.length)] ?? { _tag: "Prepared", look: true };
      const after: Attempt<Named> = next(attempt, event);
      visited.add(after._tag);
      if (event._tag === "Prepared") prepared = true;
      if (attempt._tag === "Ended" && after !== attempt) broken.add(`an ended attempt took ${event._tag}`);
      if (attempt._tag === "Publishing" && event._tag === "Cancel" && after !== attempt) broken.add("a publication took a cancel");
      if (after._tag === "Publishing" && attempt._tag !== "Publishing") {
        publications += 1;
        if (event._tag !== "Found" || event.finding._tag !== "Expected") broken.add(`a publication followed ${event._tag}`);
      }
      if (publications > 1) broken.add("an attempt published twice");
      if (after._tag === "Opening" && !prepared) broken.add("a window opened before the preparation had ended");
      if (after._tag !== "Ended" && endsByItself(after) !== (after._tag !== "Waiting")) broken.add(`${after._tag} ends by itself: ${endsByItself(after)}`);
      attempt = after;
    }
  }
  expect({ broken: [...broken], visited: [...visited].toSorted() }).toEqual({ broken: [], visited: ["Checking", "Clearing", "Ended", "Looking", "Opening", "Preparing", "Publishing", "Waiting"] });
});
