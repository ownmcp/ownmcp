import type { CancelledBy, ConnectFinish, CutoffSource } from "@ownmcp.dev/contracts/connect";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Cooldown } from "./executor.ts";

export type Evidence = { readonly person: unknown; readonly other: unknown; readonly window: unknown; readonly offer: unknown };

export type WindowClosedBy = "person" | "chrome" | "engine";

export type AttemptResult =
  | { readonly _tag: "Connected"; readonly account: string }
  | { readonly _tag: "Cancelled"; readonly by: CancelledBy }
  | { readonly _tag: "Expired"; readonly source: CutoffSource }
  | { readonly _tag: "Refused"; readonly reason?: "noKey" | undefined }
  | { readonly _tag: "Failed"; readonly error: CatalogError };

export type Attempt<E extends Evidence> =
  | { readonly _tag: "Preparing" }
  | { readonly _tag: "Looking" }
  | { readonly _tag: "Clearing"; readonly before: "window" | "end"; readonly other: E["other"] }
  | { readonly _tag: "Opening" }
  | { readonly _tag: "Waiting"; readonly window: E["window"]; readonly finish: ConnectFinish; readonly refusal?: CatalogError | undefined; readonly cooldown?: Cooldown | undefined }
  | { readonly _tag: "Checking"; readonly closedBy: WindowClosedBy; readonly refusal?: CatalogError | undefined; readonly cooldown?: Cooldown | undefined }
  | { readonly _tag: "Stepping"; readonly offer: E["offer"]; readonly taken: boolean }
  | { readonly _tag: "Publishing"; readonly person: E["person"] }
  | { readonly _tag: "Ended"; readonly result: AttemptResult };

export type Finding<E extends Evidence> =
  | { readonly _tag: "Expected"; readonly person: E["person"] }
  | { readonly _tag: "Other"; readonly other: E["other"] }
  | { readonly _tag: "Nobody" }
  | { readonly _tag: "Unknown"; readonly error: CatalogError };

export type AttemptEvent<E extends Evidence> =
  | { readonly _tag: "Prepared"; readonly look: boolean }
  | { readonly _tag: "Cleared" | "Superseded" }
  | { readonly _tag: "Opened"; readonly window: E["window"] }
  | { readonly _tag: "Found"; readonly finding: Finding<E> }
  | { readonly _tag: "AsksNoMore"; readonly refusal?: CatalogError | undefined }
  | { readonly _tag: "Paused"; readonly cooldown: Cooldown }
  | { readonly _tag: "WindowClosed"; readonly by: WindowClosedBy }
  | { readonly _tag: "Offered"; readonly offer: E["offer"] }
  | { readonly _tag: "Taken" }
  | { readonly _tag: "Proven"; readonly person: E["person"] }
  | { readonly _tag: "Expired"; readonly source: CutoffSource }
  | { readonly _tag: "Denied"; readonly reason?: "noKey" | undefined }
  | { readonly _tag: "Published"; readonly account: string }
  | { readonly _tag: "Cancel"; readonly by: "caller" | "engine" | "site" }
  | { readonly _tag: "Refused"; readonly error: CatalogError };

const ended = (result: AttemptResult) => ({ _tag: "Ended" as const, result });

const cancelled = (by: CancelledBy) => ended({ _tag: "Cancelled", by });

const failed = (error: CatalogError) => ended({ _tag: "Failed", error });

const beforeWindow = <E extends Evidence>(finding: Finding<E>): Attempt<E> => {
  switch (finding._tag) {
    case "Expected":
      return { _tag: "Publishing", person: finding.person };
    case "Other":
      return { _tag: "Clearing", before: "window", other: finding.other };
    case "Nobody":
    case "Unknown":
      return { _tag: "Opening" };
  }
};

const afterWindow = <E extends Evidence>(finding: Finding<E>, closedBy: WindowClosedBy): Attempt<E> => {
  switch (finding._tag) {
    case "Expected":
      return { _tag: "Publishing", person: finding.person };
    case "Other":
      return { _tag: "Clearing", before: "end", other: finding.other };
    case "Nobody":
      return closedBy === "person" ? cancelled("window") : failed({ _tag: "SessionUnavailable", signIn: true });
    case "Unknown":
      return failed(finding.error);
  }
};

const inSteps = <E extends Evidence>(attempt: Attempt<E>, event: AttemptEvent<E>): Attempt<E> => {
  switch (event._tag) {
    case "Offered":
      return { _tag: "Stepping", offer: event.offer, taken: false };
    case "Proven":
      return { _tag: "Publishing", person: event.person };
    case "Expired":
      return ended({ _tag: "Expired", source: event.source });
    case "Denied":
      return ended({ _tag: "Refused", reason: event.reason });
    default:
      return attempt;
  }
};

export const next = <E extends Evidence>(attempt: Attempt<E>, event: AttemptEvent<E>): Attempt<E> => {
  if (attempt._tag === "Ended") return attempt;
  if (event._tag === "Refused") return failed(event.error);
  if (event._tag === "Cancel") return attempt._tag === "Publishing" ? attempt : cancelled(event.by);
  switch (attempt._tag) {
    case "Preparing":
      return event._tag === "Prepared" ? { _tag: event.look ? "Looking" : "Opening" } : inSteps(attempt, event);
    case "Looking":
      return event._tag === "Found" ? beforeWindow(event.finding) : attempt;
    case "Clearing":
      if (event._tag !== "Cleared") return attempt;
      return attempt.before === "window" ? { _tag: "Opening" } : failed({ _tag: "AccountIdentityMismatch" });
    case "Opening":
      return event._tag === "Opened" ? { _tag: "Waiting", window: event.window, finish: "automatic" } : attempt;
    case "Waiting":
      if (event._tag === "AsksNoMore") return attempt.finish === "automatic" ? { ...attempt, finish: "close_window", refusal: event.refusal } : attempt;
      if (event._tag === "Paused") return attempt.cooldown === undefined || attempt.cooldown.until < event.cooldown.until ? { ...attempt, finish: "close_window", cooldown: event.cooldown } : attempt;
      return event._tag === "WindowClosed" ? { _tag: "Checking", closedBy: event.by, refusal: attempt.refusal, cooldown: attempt.cooldown } : attempt;
    case "Checking":
      return event._tag === "Found" ? afterWindow(event.finding, attempt.closedBy) : attempt;
    case "Stepping":
      return event._tag === "Taken" && !attempt.taken ? { ...attempt, taken: true } : inSteps(attempt, event);
    case "Publishing":
      if (event._tag === "Published") return ended({ _tag: "Connected", account: event.account });
      return event._tag === "Superseded" ? cancelled("engine") : attempt;
  }
};
