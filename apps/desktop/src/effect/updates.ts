import { Schema, String as Text } from "effect";
import { thisDevice } from "$lib/platform.ts";
import type { Updates } from "$lib/shell.ts";
import { dayText, deviceClock } from "./activity.ts";
import { reachedNote } from "./integration-copy.ts";
import type { Reached } from "./places.ts";

const Version = { version: Schema.String };

export const UpdatesSeen = Schema.Struct({
  installed: Schema.String,
  overdue: Schema.NullOr(Schema.Struct({ checkedAt: Schema.NullOr(Schema.Number) })),
  update: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("none") }),
    Schema.Struct({ kind: Schema.Literals(["downloading", "installing", "notInstalled", "byHand"]), ...Version }),
    Schema.Struct({ kind: Schema.Literal("ready"), unreached: Schema.Boolean, ...Version }),
    Schema.Struct({ kind: Schema.Literal("failed"), at: Schema.Literals(["download", "integrity", "space"]), ...Version }),
  ]),
});

export type UpdateRow = {
  readonly title: string;
  readonly text: string | null;
  readonly button: "install" | "again" | "newest" | null;
  readonly busy: boolean;
  readonly names: "installed" | "newer";
};

const restarting = "Restarting takes a few seconds. In open chats, reconnect OwnMCP or start a new chat.";

const unreached = "OwnMCP could not reach ownmcp.dev. Try again when you are online.";

const failures = {
  download: (version: string) => `The update to ${version} stopped while downloading`,
  integrity: (version: string) => `The update to ${version} arrived damaged`,
  space: (version: string) => `The update to ${version} needs more free space`,
} as const;

type Shown = { readonly now: number; readonly reached: Reached; readonly clock?: ReturnType<typeof deviceClock> };

const lateLine = (overdue: Updates["overdue"], now: number, clock: ReturnType<typeof deviceClock>) => {
  if (overdue === null) return null;
  return overdue.checkedAt === null ? "OwnMCP could not check for updates yet" : `Last checked for updates on ${dayText(overdue.checkedAt, now, clock)}`;
};

const wordsOf = ({ installed, overdue, update }: Updates, { now, reached, clock = deviceClock() }: Shown): Omit<UpdateRow, "names" | "busy"> => {
  const title = `OwnMCP ${installed}`;
  switch (update.kind) {
    case "none":
      return { title, text: lateLine(overdue, now, clock), button: null };
    case "downloading":
      return { title, text: `Downloading ${update.version}`, button: null };
    case "failed":
      return { title, text: failures[update.at](update.version), button: "again" };
    case "ready":
    case "installing":
      return { title: `OwnMCP ${update.version} is ready`, text: update.kind === "ready" && update.unreached ? unreached : restarting, button: "install" };
    case "notInstalled":
      return { title: `OwnMCP ${update.version} did not install`, text: `${Text.capitalize(thisDevice)} keeps OwnMCP ${installed}.`, button: "again" };
    case "byHand":
      return { title: `OwnMCP ${update.version} is out`, text: reached === null ? "Get it at ownmcp.dev and install it over this version." : reachedNote(reached), button: "newest" };
  }
};

export const updateRow = (updates: Updates, shown: Shown): UpdateRow => {
  const { kind } = updates.update;
  return { ...wordsOf(updates, shown), busy: kind === "installing", names: kind === "none" || kind === "downloading" || kind === "failed" ? "installed" : "newer" };
};
