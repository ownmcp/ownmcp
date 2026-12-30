import { expect, test } from "bun:test";
import { wordOf } from "./account-state.ts";
import { connectCopy, stepWord } from "./connect-copy.ts";
import { detailsCopy, networkCopy, titleOf } from "./private-network.ts";

const namesIn = async (guide: string) => {
  const text = await Bun.file(new URL(`../../../../docs/guides/${guide}.md`, import.meta.url)).text();
  return [...new Set(Array.from(text.matchAll(/"([^"]+)"/gu), ([, name]) => name ?? ""))].sort();
};

test("the guide for a signed-out account names the states and buttons as the app does", async () => {
  expect(await namesIn("signed-out")).toEqual(["Integrations", wordOf("signedOut"), wordOf("checkpoint"), wordOf("active"), stepWord("signIn", "LinkedIn"), stepWord("open", "LinkedIn"), connectCopy.repair, connectCopy.tryAgain].sort());
});

test("the guides for the private network name the pages, the switch and its states as the app does", async () => {
  const switched = ["Settings", networkCopy.title, networkCopy.route];
  expect({ setup: await namesIn("tailscale"), removal: await namesIn("leave-remote") }).toEqual({
    setup: [...switched, "Assistants", detailsCopy.title, ...(["off", "starting", "ready", "unmeasured"] as const).map(titleOf)].sort(),
    removal: [...switched, "Assistants", "Activity", "Remove"].sort(),
  });
});
