import { expect, test } from "bun:test";
import { wordOf } from "./account-state.ts";
import { connectCopy, stepWord } from "./connect-copy.ts";

test("the guide for a signed-out account names the states and buttons as the app does", async () => {
  const guide = await Bun.file(new URL("../../../../docs/guides/signed-out.md", import.meta.url)).text();
  const named = new Set(Array.from(guide.matchAll(/"([^"]+)"/gu), ([, name]) => name ?? ""));
  expect([...named].sort()).toEqual(["Integrations", wordOf("signedOut"), wordOf("checkpoint"), wordOf("active"), stepWord("signIn", "LinkedIn"), stepWord("open", "LinkedIn"), connectCopy.repair, connectCopy.tryAgain].sort());
});
