import { describe, expect, test } from "bun:test";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Bytes, ReclaimReceipt, StorageShown } from "@ownmcp.dev/contracts/storage";
import { Result } from "effect";
import { isEmpty, noteOf, reclaimCalls, showsOther, sizeText, temporaryBytes, totalText } from "./storage.ts";

const unreadable = { unknown: "unreadable" } as const;
const notReported = { unknown: "notReported" } as const;

const idOf = (letter: string) => `${letter.repeat(22)}.${letter.repeat(22)}`;

const shown = ({ accounts = [], other = 0, selections = [] }: { readonly accounts?: ReadonlyArray<Bytes>; readonly other?: Bytes; readonly selections?: ReadonlyArray<readonly [id: string, destination: string, apparent: Bytes]> }): StorageShown => ({
  destinations: [],
  accounts: accounts.map((apparent, index) => ({ selector: `account-${index}`, apparent, allocated: apparent })),
  other: { apparent: other, allocated: other },
  selections: selections.map(([id, destination, apparent]) => ({ id: idOf(id), destination: destination.repeat(22), apparent, releases: apparent, exclusive: "known" })),
});

describe("a size", () => {
  test.each<readonly [Bytes, string]>([
    [0, "0 KB"],
    [1, "1 KB"],
    [1_499, "1 KB"],
    [999_499, "999 KB"],
    [999_500, "1 MB"],
    [180_000_000, "180 MB"],
    [999_499_999, "999 MB"],
    [999_500_000, "1 GB"],
    [1_240_000_000, "1.2 GB"],
    [2_000_000_000, "2 GB"],
    [unreadable, "Size unknown"],
  ])("%p reads %s", (bytes, text) => {
    expect(sizeText(bytes)).toBe(text);
  });
});

describe("the total", () => {
  test("adds the accounts, the other files and the selections", () => {
    expect(totalText(shown({ accounts: [180_000_000, 130_000_000], other: 60_000_000, selections: [["a", "x", 42_000_000]] }))).toBe("OwnMCP uses 412 MB on this device.");
  });

  test("adds the bytes before it rounds", () => {
    expect(totalText(shown({ accounts: [1_400_000, 1_400_000] }))).toBe("OwnMCP uses 3 MB on this device.");
  });

  test.each([
    ["an account", shown({ accounts: [unreadable, 130_000_000], selections: [["a", "x", 42_000_000]] })],
    ["the other files", shown({ accounts: [130_000_000], other: unreadable, selections: [["a", "x", 42_000_000]] })],
    ["a selection", shown({ accounts: [130_000_000], selections: [["a", "x", 42_000_000], ["b", "x", unreadable]] })],
  ])("is a lower bound while the size of %s is unknown", (_, held) => {
    expect(totalText(held)).toBe("OwnMCP uses at least 172 MB on this device.");
  });

  test.each<readonly [number, string]>([
    [1_260_000_000, "1.2 GB"],
    [999_999_999, "999 MB"],
    [1_999_999, "1 MB"],
    [1_999, "1 KB"],
  ])("a lower bound of %p bytes rounds down to %s", (bytes, text) => {
    expect(totalText(shown({ accounts: [bytes, unreadable] }))).toBe(`OwnMCP uses at least ${text} on this device.`);
  });

  test("is absent while the known parts are below 1 KB and a part is unknown", () => {
    expect(totalText(shown({ accounts: [999], other: unreadable }))).toBeNull();
    expect(totalText(shown({ accounts: [notReported], other: notReported }))).toBeNull();
    expect(totalText(shown({ accounts: [0], other: unreadable }))).toBeNull();
  });
});

describe("the rows", () => {
  test("temporary files take the sum of the selections, and one unknown selection makes it unknown", () => {
    expect(temporaryBytes(shown({ selections: [["a", "x", 30], ["b", "y", 12]] }))).toBe(42);
    expect(temporaryBytes(shown({ selections: [["a", "x", 30], ["b", "y", unreadable]] }))).toEqual(unreadable);
  });

  test("other files show above 0 and while their size is unknown", () => {
    expect([0, 1, unreadable, notReported].map((other) => showsOther(shown({ other })))).toEqual([false, true, true, true]);
  });

  test("nothing is stored without accounts, selections and other files, also before the device has a store", () => {
    expect([shown({}), shown({ other: notReported })].map(isEmpty)).toEqual([true, true]);
    expect([shown({ other: unreadable }), shown({ other: 1 }), shown({ accounts: [0] }), shown({ accounts: [notReported], other: notReported }), shown({ selections: [["a", "x", 0]] })].map(isEmpty)).toEqual([false, false, false, false, false]);
  });
});

describe("a clear", () => {
  const receipt = (parts: Partial<ReclaimReceipt>) => Result.succeed<ReclaimReceipt>({ completed: [], remaining: [], skipped: [], capacity: { destination: null, available: 0 }, ...parts });
  const refused = (error: CatalogError) => Result.fail(error);
  const inUse = "Some files are still in use. You can clear them later.";
  const partly = "Some files could not be cleared.";

  test("takes one call per destination with the selections of that destination", () => {
    expect(reclaimCalls(shown({ selections: [["a", "x", 1], ["b", "y", 1], ["c", "x", 1]] }))).toEqual([{ selections: [idOf("a"), idOf("c")] }, { selections: [idOf("b")] }]);
  });

  test("leaves no note once every selection is cleared", () => {
    expect(noteOf([receipt({ completed: [idOf("a")] }), receipt({ completed: [idOf("b")] })])).toBeNull();
  });

  test.each([
    ["a selection in use", [receipt({ skipped: [{ id: idOf("a"), reason: "Leased" }, { id: idOf("b"), reason: "Replaced" }] })], inUse],
    ["a selection in use on the second destination", [receipt({ remaining: [idOf("a")] }), receipt({ skipped: [{ id: idOf("b"), reason: "Leased" }] })], inUse],
    ["a selection skipped for another reason", [receipt({ skipped: [{ id: idOf("a"), reason: "Unverifiable" }] })], partly],
    ["a remaining selection", [receipt({ remaining: [idOf("a")] })], partly],
    ["one failed call of two", [receipt({ completed: [idOf("a")] }), refused({ _tag: "StoreLocked" })], partly],
  ])("names %s", (_, results, text) => {
    expect(noteOf(results)).toEqual({ text, locked: null });
  });

  test("without a successful call says why, and a locked store ends the clear until the restart or the unlock", () => {
    expect(noteOf([refused({ _tag: "StoreLocked" })])).toEqual({ text: "Nothing was cleared. OwnMCP cannot open your data. Quit OwnMCP and open it again.", locked: "restart" });
    expect(noteOf([refused({ _tag: "StoreLocked", keyringLocked: true })])).toEqual({ text: 'Nothing was cleared. Your device\'s keychain or keyring is locked, so unlock it first. You can select "Clear" to try again.', locked: "unlock" });
    expect(noteOf([refused({ _tag: "GrantDenied" }), refused({ _tag: "StoreLocked" })])).toEqual({ text: 'Clearing temporary files did not finish. OwnMCP itself is not allowed to do this. You can change this in Settings on the "App access" page.', locked: null });
  });
});
