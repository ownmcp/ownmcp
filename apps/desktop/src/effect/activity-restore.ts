import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { type ActivityChange, LimitKey } from "@ownmcp.dev/contracts/settings";
import { Effect, Result, Schema } from "effect";
import { engine } from "$lib/shell.ts";
import { activityCopy, type Names } from "./activity-copy.ts";
import { failureText, mayHaveArrived, missingAccount, type Place } from "./catalog.ts";
import { amountText } from "./limits.ts";

export const Undo = Schema.Struct({ account: Schema.String, change: Schema.String, revision: Schema.String, key: Schema.NullOr(LimitKey), name: Schema.NullOr(Schema.String), rule: Schema.NullOr(Schema.String) });

export type Undo = typeof Undo.Type;

export const Setting = Schema.Struct({ key: Schema.String, said: Schema.NullOr(Schema.String), undo: Schema.NullOr(Undo), reverses: Schema.NullOr(Schema.String) });

export type Setting = typeof Setting.Type;

const allTimes = "times";

const undoOf = (change: ActivityChange): Undo | null => {
  if (change.history !== "retained" || !change.isHead || change.action === "restore") return null;
  const target = change.setting === "limit" ? { key: change.key, name: change.name, rule: null } : { key: null, name: null, rule: change.ruleId };
  return { account: change.account, change: change.change, revision: change.after, ...target };
};

const saidOf = (change: ActivityChange, names: Names) => {
  if (change.history !== "retained") return null;
  return change.setting === "limit" ? activityCopy.outOfDate.limit(amountText(change.values.after, names.limit(change)?.window ?? null)) : activityCopy.outOfDate.times;
};

export const settingOf = (change: ActivityChange, names: Names): Setting => ({
  key: change.setting === "limit" ? `limit ${change.key} ${change.name ?? ""}` : change.ruleId === null ? allTimes : `${allTimes} ${change.ruleId}`,
  said: saidOf(change, names),
  undo: undoOf(change),
  reverses: change.reverses,
});

type Entry = { readonly id: string; readonly at: number; readonly caller: string; readonly setting: Setting | null };

const changedBy = (pressed: Setting) => ({ setting }: Entry) => setting !== null && (setting.key === pressed.key || (setting.key === allTimes && pressed.key.startsWith(`${allTimes} `)));

export const outOfDateText = (pressed: Entry, entries: ReadonlyArray<Entry>, callerOf: (caller: string) => string, moment: (at: number) => string) => {
  const newest = pressed.setting === null ? undefined : entries.find(changedBy(pressed.setting));
  const said = newest === undefined || newest.id === pressed.id ? null : (newest.setting?.said ?? null);
  if (newest === undefined || said === null) return { text: activityCopy.outOfDate.unnamed, caller: null };
  return { text: `${callerOf(newest.caller)} ${said} ${moment(newest.at)}${activityCopy.outOfDate.nothing}`, caller: newest.caller };
};

export const RestoreEnd = Schema.Struct({ kind: Schema.Literals(["restored", "changed", "tooHigh", "disconnected", "unanswered", "failed"]), text: Schema.NullOr(Schema.String) });

export type RestoreEnd = typeof RestoreEnd.Type;

const restoring: Place = { failed: activityCopy.unrestored, again: `Select "${activityCopy.restore}" to try again.` };

const ended = (kind: RestoreEnd["kind"], text: string | null = null): RestoreEnd => ({ kind, text });

export const endOf = (error: CatalogError): RestoreEnd => {
  if (error._tag === "SettingsConflict") return ended("changed");
  if (missingAccount(error)) return ended("disconnected");
  if (error._tag === "InputInvalid" && error.paths?.includes("/limit") === true) return ended("tooHigh");
  return mayHaveArrived(error) ? ended("unanswered") : ended("failed", failureText(error, restoring));
};

export const restore = ({ account, change, revision, key, name, rule }: Undo): Effect.Effect<RestoreEnd> => {
  const request = { account, expectedRevision: revision, reverses: change };
  return Effect.scoped(
    Effect.flatMap(engine, (client): Effect.Effect<unknown, CatalogError> => {
      if (key !== null) return client["limit set"]({ ...request, key, ...(name === null ? {} : { name }) });
      return rule === null ? Effect.void : client["schedule set"]({ ...request, ruleId: rule });
    }),
  ).pipe(
    Effect.result,
    Effect.map((sent) => (Result.isSuccess(sent) ? ended("restored") : endOf(sent.failure))),
  );
};
