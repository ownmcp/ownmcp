import { describe, expect, test } from "bun:test";
import type { Update, Updates } from "$lib/shell.ts";
import { deviceClock } from "./activity.ts";
import type { Reached } from "./places.ts";
import { updateRow } from "./updates.ts";

const now = new Date(2027, 0, 10, 12).getTime();
const day = 86_400_000;
const version = "0.1.1";

const rowOf = (update: Update, rest: Partial<Updates> = {}, reached: Reached = null) => updateRow({ installed: "0.1.0", overdue: null, ...rest, update }, { now, reached, clock: { ...deviceClock(), numberingSystem: "latn" } });

describe("the row for updates", () => {
  test.each<readonly [Update, string, string | null, string | null]>([
    [{ kind: "none" }, "OwnMCP 0.1.0", null, null],
    [{ kind: "downloading", version }, "OwnMCP 0.1.0", "Downloading 0.1.1", null],
    [{ kind: "ready", version, unreached: true }, "OwnMCP 0.1.1 is ready", "OwnMCP could not reach ownmcp.dev. Try again when you are online.", "install"],
    [{ kind: "ready", version, unreached: false }, "OwnMCP 0.1.1 is ready", "Restarting takes a few seconds. In open chats, reconnect OwnMCP or start a new chat.", "install"],
    [{ kind: "installing", version }, "OwnMCP 0.1.1 is ready", "Restarting takes a few seconds. In open chats, reconnect OwnMCP or start a new chat.", "install"],
    [{ kind: "failed", version, at: "download" }, "OwnMCP 0.1.0", "The update to 0.1.1 stopped while downloading", "again"],
    [{ kind: "failed", version, at: "space" }, "OwnMCP 0.1.0", "The update to 0.1.1 needs more free space", "again"],
    [{ kind: "failed", version, at: "integrity" }, "OwnMCP 0.1.0", "The update to 0.1.1 arrived damaged", "again"],
    [{ kind: "notInstalled", version }, "OwnMCP 0.1.1 did not install", "This device keeps OwnMCP 0.1.0.", "again"],
    [{ kind: "byHand", version }, "OwnMCP 0.1.1 is out", "Get it at ownmcp.dev and install it over this version.", "newest"],
  ])("%j", (update, title, text, button) => {
    expect(rowOf(update)).toMatchObject({ title, text, button });
  });

  test("only an installation that runs keeps its button busy", () => {
    expect([rowOf({ kind: "installing", version }).busy, rowOf({ kind: "ready", version, unreached: false }).busy]).toEqual([true, false]);
  });

  test.each<readonly [Updates["overdue"], string | null]>([
    [null, null],
    [{ checkedAt: null }, "OwnMCP could not check for updates yet"],
    [{ checkedAt: now - 7 * day }, "Last checked for updates on 3 January"],
    [{ checkedAt: now - 20 * day }, "Last checked for updates on 21 December 2026"],
  ])("a check that is %j late", (overdue, text) => {
    expect(rowOf({ kind: "none" }, { overdue }).text).toBe(text);
  });

  test("a page that did not open leads to its link, a copied link says where it goes, a failed copy names the address", () => {
    expect((["unopened", "copied", "uncopied"] as const).map((reached) => rowOf({ kind: "byHand", version }, {}, reached).text)).toEqual(["Your browser did not open. Copy the link instead.", "Paste the link in your browser.", "Copying did not work. Type ownmcp.dev in your browser."]);
  });
});
