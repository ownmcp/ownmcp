import type { Page } from "@playwright/test";
import { closeSlowly, enter, heldReplies, release } from "./accounts.ts";
import { added, allowed, assistant, change, type Client, foundHere, inSettings, openAssistants, requests, undoRequests, withoutEntry } from "./assistants.ts";
import { expect, pauseClock, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";

const destination = "/home/alex/.claude.json";

const removed = { state: "removed", destination } as const;

const step = { kind: "remove", key: "mcpServers.ownmcp", command: ["claude", "mcp", "remove", "ownmcp", "--scope", "user"], after: "Quit Claude Code, then start it again." } as const;

const managed = { state: "client_managed", destination, reason: "shared_file", step } as const;

const { command: _command, ...keyOnly } = step;

const sharedWith = (...alsoEnds: ReadonlyArray<string>) => ({ refused: { _tag: "InputInvalid", details: [{ origin: "core", text: "Another assistant uses the same profile." }], paths: ["/others"], alsoEnds } }) as const;

const first = { client: "claude-code", others: false } as const;

const second = { client: "claude-code", others: true } as const;

const connected = (...ids: ReadonlyArray<Client>) => ({ profiles: ids.map((id) => assistant(id)), setup: ids.map((id) => inSettings(id)) });

const openPage = async (page: Page, options: Parameters<typeof openAssistants>[1] = {}) => {
  const shown = await openAssistants(page, { ...connected("claude-code"), path: "/assistant/claude-code", undoes: removed, ...options });
  return { ...shown, opener: page.locator("header").getByRole("button", { name: "Disconnect", exact: true }), place: page.locator("[data-location]") };
};

const ask = async (page: Page, options: Parameters<typeof openAssistants>[1] = {}) => {
  const shown = await openPage(page, options);
  await shown.opener.click();
  await expect(shown.dialog).toHaveAccessibleName("Disconnect Claude Code?");
  return shown;
};

const disconnected = async (page: Page, undoes: MockedShell["undoes"], title = "Claude Code is disconnected") => {
  const shown = await ask(page, { undoes });
  await shown.press("Disconnect").click();
  await expect(shown.dialog).toHaveAccessibleName(title);
  return shown;
};

const leftIn = (page: Page, term: string) => page.getByRole("dialog").locator(`dt:text-is("${term}") + dd`);

test.describe("the way to disconnect an assistant", () => {
  test("is a button on its page that says what ends and what stays, and changes nothing before the yes", async ({ page }) => {
    const { dialog, press, opener } = await openPage(page);
    await opener.press("Enter");
    await expect(dialog).toHaveAccessibleName("Disconnect Claude Code?");
    await expect(dialog).toHaveAccessibleDescription("On this device");
    await expect(leftIn(page, "Ends")).toHaveText("Every connection that OwnMCP set up for Claude Code. A step that is still running can take about a minute to end.");
    await expect(leftIn(page, "Stays")).toHaveText("Your accounts stay connected in OwnMCP. What Claude Code may do with them comes back when you connect it again.");
    await press("Cancel").click();
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
    expect(await undoRequests(page)).toEqual([]);
  });

  for (const [name, options] of [
    ["an assistant without a name", { profiles: [{ id: "default", desktopControl: true, usedAt: new Date().toISOString() }], setup: [inSettings("claude-code", "default")], path: "/assistant/default" }],
    ["one that is disconnected already", { profiles: [assistant("claude-code", { disconnected: true })], setup: [withoutEntry("claude-code")] }],
  ] as const) {
    test(`is not there for ${name}`, async ({ page }) => {
      const { opener } = await openPage(page, options);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await expect(page.getByText(/^(?:On this device|Set up by hand)/u).first()).toBeVisible();
      await expect(opener).toHaveCount(0);
    });
  }

  test("is Connect again on the page of one whose entry is gone, with the reason", async ({ page }) => {
    await openPage(page, { profiles: [assistant("claude-code", { disconnected: true })], setup: [withoutEntry("claude-code")] });
    await expect(page.getByRole("alert")).toContainText("Claude Code is disconnected");
    await expect(page.getByRole("button", { name: "Connect again" })).toBeVisible();
    await expect(page.getByText("On this device, disconnected", { exact: true })).toBeVisible();
  });
});

test.describe("a disconnect", () => {
  test("ends with the list behind it, without the assistant, and the focus on the heading", async ({ page }) => {
    const { dialog, press, place, listed } = await ask(page, { ...connected("claude-code", "codex-cli"), holding: ["client undo"] });
    await press("Disconnect").click();
    await expect(press("Disconnecting")).toBeDisabled();
    await expect(press("Close")).toBeEnabled();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await page.evaluate((next) => void Object.assign(window.ownmcpShell, next), { profiles: [assistant("claude-code", { disconnected: true }), assistant("codex-cli")], setup: [withoutEntry("claude-code"), inSettings("codex-cli")] });
    await release(page);
    await expect(dialog).toHaveAccessibleName("Claude Code is disconnected");
    await expect(dialog).toHaveAccessibleDescription("Its settings have no entry for OwnMCP any more.");
    await expect(place).toHaveAttribute("data-location", "/assistants");
    await expect(listed).toHaveCount(1);
    await expect(listed).toContainText("Codex");
    await press("Done").click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    expect(await undoRequests(page)).toEqual([first]);
  });

  test("starts once for two presses in the same moment", async ({ page }) => {
    const { dialog, press } = await ask(page);
    await press("Disconnect").evaluate((button: HTMLElement) => [button.click(), button.click()]);
    await expect(dialog).toHaveAccessibleName("Claude Code is disconnected");
    expect(await undoRequests(page)).toEqual([first]);
  });

  test("says why it takes longer after five seconds, and not before", async ({ page }) => {
    await page.clock.install();
    const { dialog, press } = await ask(page, { holding: ["client undo"] });
    await pauseClock(page);
    await press("Disconnect").click();
    await expect(press("Disconnecting")).toBeDisabled();
    await page.clock.runFor(4_000);
    await expect(dialog.getByRole("status")).toHaveCount(0);
    await page.clock.runFor(1_500);
    await expect(dialog.getByRole("status")).toHaveText("This can take about a minute. OwnMCP removes its entry and waits for steps that are still running, for example the start of a browser.");
  });

  test("goes on when the person closes the dialog, shows the same state when it opens again, and goes out once", async ({ page }) => {
    await page.clock.install();
    const { dialog, press } = await ask(page, { holding: ["client undo"] });
    await press("Disconnect").click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await press("Close").click();
    await page.clock.runFor(6_000);
    await expect(dialog).toHaveCount(0);
    await page.locator("header").getByRole("button", { name: "Disconnecting", exact: true }).click();
    await page.clock.runFor(500);
    await expect(dialog).toHaveAccessibleName("Disconnect Claude Code?");
    await expect(press("Disconnecting")).toBeDisabled();
    await expect(dialog.getByRole("status")).toContainText("This can take about a minute.");
    await release(page);
    await page.clock.runFor(500);
    await expect(dialog).toHaveAccessibleName("Claude Code is disconnected");
    expect(await undoRequests(page)).toEqual([first]);
  });

  test("shows its answer to a person who comes back to the page after it came", async ({ page }) => {
    const { dialog, press, opener, place } = await ask(page, { holding: ["client undo"] });
    await press("Disconnect").click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await press("Close").click();
    await expect(dialog).toHaveCount(0);
    await page.evaluate((profiles) => void Object.assign(window.ownmcpShell, { profiles }), [assistant("claude-code", { disconnected: true })]);
    await release(page);
    await expect(opener).toBeVisible();
    await expect(place).toHaveAttribute("data-location", "/assistant/claude-code");
    await opener.click();
    await expect(dialog).toHaveAccessibleName("Claude Code is disconnected");
    expect(await undoRequests(page)).toEqual([first]);
  });

  test("asks anew after the person connected the assistant again", async ({ page }) => {
    const { dialog, press, opener } = await ask(page, { holding: ["client undo"], connects: added });
    await press("Disconnect").click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await press("Close").click();
    await expect(dialog).toHaveCount(0);
    await page.evaluate((profiles) => void Object.assign(window.ownmcpShell, { profiles }), [assistant("claude-code", { disconnected: true })]);
    await release(page);
    await change(page, {});
    await page.getByRole("button", { name: "Connect again" }).click();
    await expect(dialog).toHaveAccessibleName("Added to Claude Code");
    await change(page, connected("claude-code"));
    await press("Done").click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await opener.click();
    await expect(dialog).toHaveAccessibleName("Disconnect Claude Code?");
  });

  test("that failed after the person closed the dialog says so above the first question", async ({ page }) => {
    const { dialog, press, opener } = await ask(page, { undoes: { refused: { _tag: "EngineStopped" } }, holding: ["client undo"] });
    await press("Disconnect").click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await press("Close").click();
    await expect(dialog).toHaveCount(0);
    await release(page);
    await opener.click();
    await expect(dialog).toHaveAccessibleName("Disconnect Claude Code?");
    await expect(dialog.getByRole("alert")).toContainText("Disconnecting Claude Code did not finish.");
  });

  test("shows its answer until the dialog is gone from the screen", async ({ page }) => {
    const { dialog, press } = await disconnected(page, removed);
    await closeSlowly(page);
    await press("Done").click();
    await expect(dialog).toHaveAccessibleName("Claude Code is disconnected");
    await expect(dialog).toHaveCount(0);
  });

  for (const [name, refused, text] of [
    ["the engine stopped", { _tag: "EngineStopped" }, 'Disconnecting Claude Code did not finish. OwnMCP stopped or restarted before it answered. You can select "Disconnect" to try again.'],
    ["the answer got lost", { _tag: "OutcomeUnknown" }, "Disconnecting Claude Code did not finish. OwnMCP did not get an answer. Claude Code may already be disconnected. This page shows its real state within a minute."],
  ] as const) {
    test(`says that ${name}, and offers it again`, async ({ page }) => {
      const { dialog, press } = await ask(page, { undoes: { refused } });
      await press("Disconnect").click();
      await expect(dialog.getByRole("alert")).toHaveText(text);
      await expect(dialog).toHaveAccessibleName("Disconnect Claude Code?");
      await page.evaluate((undoes) => void Object.assign(window.ownmcpShell, { undoes }), removed);
      await press("Disconnect").click();
      await expect(dialog).toHaveAccessibleName("Claude Code is disconnected");
    });
  }
});

test.describe("a disconnect that leaves something over", () => {
  const toCheck = "Check the settings of Claude Code";

  for (const [reason, text] of [
    ["changed", "The entry for OwnMCP in the settings of Claude Code. It was changed, so OwnMCP left it as it is. If it names another profile, Claude Code may still have access."],
    ["unreadable", "OwnMCP cannot read the settings of Claude Code. The entry for OwnMCP may still be there. If it names another profile, Claude Code may still have access."],
  ] as const) {
    test(`says that the entry is ${reason}, without a step and without the promise that all access ended`, async ({ page }) => {
      const { dialog, press } = await disconnected(page, { state: "entry_left", reason }, toCheck);
      await expect(dialog).toHaveAccessibleDescription("OwnMCP ended every connection it set up for Claude Code.");
      await expect(leftIn(page, "Left over")).toHaveText(text);
      await expect(dialog.locator("dt")).toHaveText(["Left over"]);
      await expect(press("Done")).toBeVisible();
      await expect(press("Try again")).toHaveCount(0);
      await expect(dialog).not.toContainText("have no entry for OwnMCP any more");
    });
  }

  test("copies the command that removes the entry", async ({ page, context, browserName }) => {
    if (browserName === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const { dialog, press } = await disconnected(page, managed);
    await expect(leftIn(page, "Left over")).toHaveText("The entry for OwnMCP in the settings of Claude Code.");
    await expect(leftIn(page, "Your step")).toHaveText("To remove the entry, copy the text, paste it into a terminal and press Enter.");
    await dialog.getByRole("button", { name: "Show the text" }).click();
    await expect(dialog.locator(".selectable")).toHaveText("claude mcp remove ownmcp --scope user");
    await press("Copy").click();
    await expect(dialog.getByRole("status")).toHaveText("Copied");
    if (browserName === "chromium") expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("claude mcp remove ownmcp --scope user");
  });

  test("names the entry and the file when there is no command", async ({ page }) => {
    const { press } = await disconnected(page, { ...managed, step: keyOnly });
    await expect(leftIn(page, "Your step")).toHaveText("Remove mcpServers.ownmcp from /home/alex/.claude.json.");
    await expect(press("Copy")).toHaveCount(0);
  });

  test("names the extension that is still in the Claude app and how to remove it", async ({ page }) => {
    const { dialog, opener, press } = await openPage(page, { ...connected("claude-desktop"), grants: allowed("claude-desktop"), path: "/assistant/claude-desktop", undoes: { state: "client_managed", destination, reason: "extension", step: { kind: "remove", key: "OwnMCP", after: "" } } });
    await opener.click();
    await press("Disconnect").click();
    await expect(dialog).toHaveAccessibleName("Claude is disconnected");
    await expect(leftIn(page, "Left over")).toHaveText(`The extension OwnMCP in Claude, in ${destination}.`);
    await expect(leftIn(page, "Your step")).toHaveText('In Claude, open Settings, then "Desktop app", select "Manage" next to "Extensions" and uninstall OwnMCP.');
    await expect(press("Done")).toBeVisible();
  });

  for (const [alsoLeft, text] of [
    ["changed", "The entry for OwnMCP in the settings of Claude. It was changed, so OwnMCP left it as it is. If it names another profile, Claude may still have access."],
    ["unreadable", "OwnMCP cannot read the settings of Claude. The entry for OwnMCP may still be there. If it names another profile, Claude may still have access."],
  ] as const) {
    test(`keeps the step for the extension, and promises no end of all access when another entry is ${alsoLeft}`, async ({ page }) => {
      const undoes = { state: "client_managed", destination, reason: "extension", step: { kind: "remove", key: "OwnMCP", after: "" }, alsoLeft } as const;
      const { dialog, opener, press } = await openPage(page, { ...connected("claude-desktop"), grants: allowed("claude-desktop"), path: "/assistant/claude-desktop", undoes });
      await opener.click();
      await press("Disconnect").click();
      await expect(dialog).toHaveAccessibleName("Check the settings of Claude");
      await expect(dialog).toHaveAccessibleDescription("OwnMCP ended every connection it set up for Claude.");
      await expect(dialog.locator("dt")).toHaveText(["Left over", "Your step", "Left over"]);
      await expect(dialog.locator("dd")).toHaveText([`The extension OwnMCP in Claude, in ${destination}.`, 'In Claude, open Settings, then "Desktop app", select "Manage" next to "Extensions" and uninstall OwnMCP.', text]);
      await expect(press("Done")).toBeVisible();
    });
  }

  test("names each place that still has our entry, with a step for each", async ({ page }) => {
    const extension = "/home/ada/Claude Extensions/ownmcp/manifest.json";
    const moved = "/home/ada/.config/claude/settings.json";
    const undoes = { state: "client_managed", destination, reason: "shared_file", step: { kind: "remove", key: "mcpServers.ownmcp", after: "" }, alsoThere: [{ destination: moved, reason: "shared_file", step: { kind: "remove", key: "mcpServers.ownmcp", after: "" } }, { destination: extension, reason: "extension", step: { kind: "remove", key: "OwnMCP", after: "" } }] } as const;
    const { dialog, opener, press } = await openPage(page, { ...connected("claude-desktop"), grants: allowed("claude-desktop"), path: "/assistant/claude-desktop", undoes });
    await opener.click();
    await press("Disconnect").click();
    await expect(dialog).toHaveAccessibleName("Claude is disconnected");
    await expect(dialog.locator("dt")).toHaveText(["Left over", "Your step", "Left over", "Your step", "Left over", "Your step"]);
    await expect(dialog.locator("dd")).toHaveText([
      "The entry for OwnMCP in the settings of Claude.",
      `Remove mcpServers.ownmcp from ${destination}.`,
      `The entry for OwnMCP in ${moved}.`,
      `Remove mcpServers.ownmcp from ${moved}.`,
      `The extension OwnMCP in Claude, in ${extension}.`,
      'In Claude, open Settings, then "Desktop app", select "Manage" next to "Extensions" and uninstall OwnMCP.',
    ]);
    await expect(press("Done")).toBeVisible();
  });

  for (const [observed, text] of [
    ["foreign_entry", "The settings of Claude Code have another entry with the name ownmcp. OwnMCP left it as it is. If it starts OwnMCP with another profile, Claude Code may still have access."],
    ["unreadable", "OwnMCP cannot read the settings of Claude Code. The entry for OwnMCP may still be there. If it names another profile, Claude Code may still have access."],
    ["own_fingerprint", "The entry for OwnMCP in the settings of Claude Code."],
    ["absent", "The entry for OwnMCP may still be in the settings of Claude Code."],
  ] as const) {
    test(`gives no step when the change did not finish and the file read as ${observed}, and Try again undoes it a second time`, async ({ page }) => {
      const { dialog, press } = await disconnected(page, { state: "unresolved", operation: "1", destination, observed, step }, observed === "unreadable" || observed === "foreign_entry" ? toCheck : undefined);
      await expect(leftIn(page, "Left over")).toHaveText(text);
      await expect(dialog.locator("dt")).toHaveText(["Left over"]);
      await expect(dialog.getByRole("button", { name: "Show the text" })).toHaveCount(0);
      await page.evaluate((undoes) => void Object.assign(window.ownmcpShell, { undoes }), removed);
      await press("Try again").click();
      await expect(dialog).toHaveAccessibleDescription("Its settings have no entry for OwnMCP any more.");
      expect(await undoRequests(page)).toEqual([first, first]);
    });
  }

  test("promises no end of all access when the change did not finish and another entry was changed", async ({ page }) => {
    const { dialog, press } = await disconnected(page, { state: "unresolved", operation: "1", destination, observed: "absent", step, alsoLeft: "changed" }, toCheck);
    await expect(dialog.locator("dd")).toHaveText([
      "The entry for OwnMCP may still be in the settings of Claude Code.",
      "The entry for OwnMCP in the settings of Claude Code. It was changed, so OwnMCP left it as it is. If it names another profile, Claude Code may still have access.",
    ]);
    await expect(press("Try again")).toBeVisible();
  });

  test("offers it again when the removal failed, keeps the answer on the screen and asks nothing about the others", async ({ page }) => {
    const { dialog, press } = await ask(page, { undoes: sharedWith("codex-cli") });
    await press("Disconnect").click();
    await expect(dialog).toHaveAccessibleName("Disconnect Claude Code and Codex?");
    await page.evaluate((undoes) => void Object.assign(window.ownmcpShell, { undoes }), { state: "entry_left", reason: "failed", alsoDisconnected: ["codex-cli"] });
    await press("Disconnect").click();
    await expect(leftIn(page, "Left over")).toHaveText("OwnMCP could not remove its entry from the settings of Claude Code.");
    await page.evaluate((undoes) => void Object.assign(window.ownmcpShell, { undoes, holding: ["client undo"] }), removed);
    await press("Try again").click();
    await expect(press("Disconnecting")).toBeDisabled();
    await expect(dialog).toHaveAccessibleName("Claude Code is disconnected");
    await expect(leftIn(page, "Left over")).toBeVisible();
    await release(page);
    await expect(dialog).toHaveAccessibleDescription("Its settings have no entry for OwnMCP any more.");
    await expect(press("Try again")).toHaveCount(0);
    expect(await undoRequests(page)).toEqual([first, second, first]);
  });

  test("keeps Try again after a second failure of the engine", async ({ page }) => {
    const { dialog, press } = await disconnected(page, { state: "entry_left", reason: "failed" });
    await page.evaluate(() => void Object.assign(window.ownmcpShell, { undoes: { refused: { _tag: "EngineStopped" } } }));
    await press("Try again").click();
    await expect(dialog.getByRole("alert")).toContainText("Disconnecting Claude Code did not finish.");
    await expect(dialog).toHaveAccessibleName("Claude Code is disconnected");
    await expect(press("Try again")).toBeEnabled();
  });

  test("says what else ended and what else changed in the file", async ({ page }) => {
    const { dialog } = await disconnected(page, { ...removed, changed: ["other"], alsoDisconnected: ["codex-cli"], closedProfile: "work" });
    await expect(dialog.getByRole("status")).toHaveText([
      "Something else in /home/alex/.claude.json changed or disappeared at the same moment: other. Check it in the file. OwnMCP keeps no copy.",
      "Codex used the same profile, so it is disconnected too.",
      "The settings of Claude Code named the work profile, so OwnMCP ended the access of that profile too.",
    ]);
  });

  for (const [kept, entries, description, lines] of [
    ["no entry", ["gone", "gone"], "The settings of Claude Code, Codex, and Grok Build have no entry for OwnMCP any more.", []],
    ["one entry", ["gone", "left"], "The settings of Claude Code and Codex have no entry for OwnMCP any more.", ["The settings of Grok Build still have an entry for OwnMCP. Remove it there."]],
    ["one entry that nobody can read", ["unsure", "gone"], "The settings of Claude Code and Grok Build have no entry for OwnMCP any more.", ["OwnMCP may still be in the settings of Codex. Check them. If they name another profile, Codex may still have access."]],
  ] as const) {
    test(`names the settings of every assistant after a disconnect that leaves ${kept}`, async ({ page }) => {
      const { dialog } = await disconnected(page, { ...removed, alsoDisconnected: ["codex-cli", "grok-build"], otherEntries: [{ client: "codex-cli", entry: entries[0] }, { client: "grok-build", entry: entries[1] }] });
      await expect(dialog).toHaveAccessibleName("Claude Code is disconnected");
      await expect(dialog).toHaveAccessibleDescription(description);
      await expect(dialog.getByRole("status")).toHaveText([entries[0] === "unsure" ? "Codex used the same profile, and the access of that profile ended." : "Codex used the same profile, so it is disconnected too.", "Grok Build used the same profile, so it is disconnected too.", ...lines]);
    });
  }

  test("names the settings of the other assistant when the entry of the first one stays", async ({ page }) => {
    const { dialog } = await disconnected(page, { state: "entry_left", reason: "failed", alsoDisconnected: ["codex-cli"], otherEntries: [{ client: "codex-cli", entry: "gone" }] });
    await expect(leftIn(page, "Left over")).toHaveText("OwnMCP could not remove its entry from the settings of Claude Code.");
    await expect(dialog.getByRole("status")).toHaveText(["The settings of Codex have no entry for OwnMCP any more.", "Codex used the same profile, so it is disconnected too."]);
  });

  test("leads to the page of the setup by hand that may still have access", async ({ page }) => {
    const { dialog, place } = await ask(page, { undoes: { ...removed, maybeByHand: "default" }, profiles: [assistant("claude-code"), { id: "default", desktopControl: true, usedAt: new Date().toISOString() }], grants: allowed("claude-code") });
    await dialog.locator("[data-slot=dialog-footer]").getByRole("button", { name: "Disconnect", exact: true }).click();
    await expect(dialog).toContainText("A program with the same name used OwnMCP through a setup by hand in the last 30 days. It may still have access.");
    await dialog.getByRole("link", { name: "Show it" }).click();
    await expect(place).toHaveAttribute("data-location", "/assistant/default");
    await expect(dialog).toHaveCount(0);
  });
});

test.describe("a disconnect that ends the access of another assistant too", () => {
  for (const [name, others, title, text] of [
    ["one", ["codex-cli"], "Disconnect Claude Code and Codex?", "Codex uses the same profile. It loses its access too."],
    ["two", ["codex-cli", "grok-build"], "Disconnect Claude Code, Codex and Grok Build?", "Codex and Grok Build use the same profile. They lose their access too."],
  ] as const) {
    test(`names ${name} and asks a second time`, async ({ page }) => {
      const { dialog, press } = await ask(page, { undoes: sharedWith(...others) });
      await press("Disconnect").click();
      await expect(dialog).toHaveAccessibleName(title);
      await expect(dialog).toHaveAccessibleDescription(text);
      expect(await undoRequests(page)).toEqual([first]);
      await page.evaluate((undoes) => void Object.assign(window.ownmcpShell, { undoes, holding: ["client undo"] }), { ...removed, alsoDisconnected: others });
      await press("Disconnect").click();
      await expect(press("Disconnecting")).toBeDisabled();
      await expect(dialog).toHaveAccessibleName(title);
      await release(page);
      await expect(dialog).toHaveAccessibleName("Claude Code is disconnected");
      await expect(dialog.getByRole("status").first()).toHaveText("Codex used the same profile, so it is disconnected too.");
      expect(await undoRequests(page)).toEqual([first, second]);
    });
  }

  test("lets the focus move on while the person holds Tab", async ({ page, browserName }) => {
    const { press } = await ask(page);
    await press("Cancel").focus();
    if (browserName === "webkit") await page.keyboard.down("Alt");
    await page.keyboard.down("Tab");
    await expect(press("Disconnect")).toBeFocused();
    await page.keyboard.down("Tab");
    await expect(press("Disconnect")).not.toBeFocused();
    expect(await undoRequests(page)).toEqual([]);
  });

  test("needs a new press for its answer, also when the person holds Enter from the first question on", async ({ page }) => {
    const { dialog, press } = await ask(page, { undoes: sharedWith("codex-cli") });
    await press("Disconnect").focus();
    await page.keyboard.down("Enter");
    await expect(dialog).toHaveAccessibleName("Disconnect Claude Code and Codex?");
    const held = async () => {
      await page.keyboard.down("Enter");
      return press("Disconnect").isEnabled();
    };
    await expect.poll(held, { intervals: [33] }).toBe(true);
    for (let repeats = 0; repeats < 5; repeats += 1) await held();
    await page.keyboard.up("Enter");
    await expect(press("Disconnect")).toBeFocused();
    expect(await undoRequests(page)).toEqual([first]);
    await page.keyboard.press("Enter");
    await expect.poll(() => undoRequests(page)).toEqual([first, second]);
  });

  test("takes no answer in the first second, neither from a double click, nor from another press, nor from the keyboard", async ({ page }) => {
    await page.clock.install();
    const { dialog, press } = await ask(page, { undoes: sharedWith("codex-cli") });
    await settle(page);
    await pauseClock(page);
    const centre = async () => {
      const box = await press("Disconnect").boundingBox();
      if (box === null) throw new Error("The button is not on the screen.");
      return [box.x + box.width / 2, box.y + box.height / 2] as const;
    };
    await page.mouse.click(...(await centre()));
    await expect
      .poll(
        async () => {
          await page.clock.runFor(10);
          return page.getByRole("dialog", { name: "Disconnect Claude Code and Codex?", exact: true }).isVisible();
        },
        { intervals: [20] },
      )
      .toBe(true);
    await page.clock.runFor(80);
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    for (const gap of [370, 450]) {
      await page.clock.runFor(gap);
      await page.mouse.click(...(await centre()));
      await press("Disconnect").focus();
      await page.keyboard.press("Enter");
    }
    await expect(press("Disconnect")).toBeDisabled();
    await expect(press("Disconnect")).toBeFocused();
    expect(await undoRequests(page)).toEqual([first]);
    await page.clock.runFor(300);
    await expect(press("Disconnect")).toBeEnabled();
    await expect(dialog).toHaveAccessibleName("Disconnect Claude Code and Codex?");
    expect(await undoRequests(page)).toEqual([first]);
    await page.evaluate((undoes) => void Object.assign(window.ownmcpShell, { undoes }), sharedWith("codex-cli", "grok-build"));
    await page.mouse.click(...(await centre()));
    await expect
      .poll(
        async () => {
          await page.clock.runFor(10);
          return page.getByRole("dialog", { name: "Disconnect Claude Code, Codex and Grok Build?", exact: true }).isVisible();
        },
        { intervals: [20] },
      )
      .toBe(true);
    await expect(press("Disconnect")).toBeDisabled();
    expect(await undoRequests(page)).toEqual([first, second]);
  });

  test("starts with the first question when the names came after the person closed the dialog, and then names the ones of now", async ({ page }) => {
    const { dialog, press, opener } = await ask(page, { undoes: sharedWith("codex-cli"), holding: ["client undo"] });
    await press("Disconnect").click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await press("Close").click();
    await expect(dialog).toHaveCount(0);
    await release(page);
    await settle(page);
    await opener.click();
    await settle(page);
    await expect(dialog).toHaveAccessibleName("Disconnect Claude Code?");
    await expect(leftIn(page, "Ends")).toBeVisible();
    await page.evaluate((undoes) => void Object.assign(window.ownmcpShell, { undoes }), sharedWith("grok-build"));
    await press("Disconnect").click();
    await expect(dialog).toHaveAccessibleName("Disconnect Claude Code and Grok Build?");
    expect(await undoRequests(page)).toEqual([first, first]);
  });

  test("names the others too when the answer to the second yes got lost", async ({ page }) => {
    const { dialog, press } = await ask(page, { undoes: sharedWith("codex-cli") });
    await press("Disconnect").click();
    await expect(dialog).toHaveAccessibleName("Disconnect Claude Code and Codex?");
    await page.evaluate(() => void Object.assign(window.ownmcpShell, { undoes: { refused: { _tag: "OutcomeUnknown" } } }));
    await press("Disconnect").click();
    await expect(dialog.getByRole("alert")).toHaveText("Disconnecting Claude Code and Codex did not finish. OwnMCP did not get an answer. Claude Code and Codex may already be disconnected. The list of assistants shows their real state within a minute.");
  });

  test("changes nothing when the person cancels, and starts with the first question the next time", async ({ page }) => {
    const { dialog, press, opener } = await ask(page, { undoes: sharedWith("codex-cli") });
    await press("Disconnect").click();
    await expect(dialog).toHaveAccessibleName("Disconnect Claude Code and Codex?");
    await press("Cancel").click();
    await expect(dialog).toHaveCount(0);
    await opener.click();
    await expect(dialog).toHaveAccessibleName("Disconnect Claude Code?");
    expect(await undoRequests(page)).toEqual([first]);
  });
});

test("the page reads the state again within seconds after a disconnect whose dialog is closed", async ({ page }) => {
  await page.clock.install();
  const { dialog, press } = await ask(page, { holding: ["client undo"], found: foundHere("claude-code") });
  await press("Disconnect").click();
  await expect.poll(() => heldReplies(page)).toBe(1);
  await press("Close").click();
  await page.clock.runFor(1_000);
  await expect(dialog).toHaveCount(0);
  await page.evaluate((profiles) => void Object.assign(window.ownmcpShell, { profiles }), [assistant("claude-code", { disconnected: true })]);
  await page.clock.runFor("00:06");
  await expect(page.getByRole("alert")).toContainText("Claude Code is disconnected");
  expect(await requests(page)).toEqual([]);
});

test("the dialog fits a window of 600 px with a long file name", async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 720 });
  const long = `/home/alex/${"averylongfoldername".repeat(6)}/.claude.json`;
  const { dialog } = await disconnected(page, { ...managed, destination: long, step: keyOnly, changed: ["other"], maybeByHand: "default" });
  await settle(page);
  await expect(dialog).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate((element) => [...element.querySelectorAll("p, h2, dd")].filter((part) => part.scrollWidth > part.clientWidth).map((part) => part.textContent))).toEqual([]);
});

test("the button on the page is off the screen while the engine is stopped and the page never loaded", async ({ page }) => {
  await page.goto("/assistant/claude-code");
  await enter(page, "stopped");
  await expect(page.getByRole("alert")).toContainText("while the engine is stopped");
  await expect(page.locator("header").getByRole("button", { name: "Disconnect", exact: true })).toHaveCount(0);
});

test.describe("an assistant whose connection OwnMCP ended", () => {
  const connectionEndedAt = new Date().toISOString();
  const back = (page: Page) => page.locator("[data-location]").getByRole("status");

  for (const [client, line] of [
    ["codex-cli", "To use OwnMCP in Codex again, start a new chat there."],
    ["claude-code", "If OwnMCP is missing in Claude Code, quit Claude Code and open it again."],
  ] as const) {
    test(`has its step on its page until it uses OwnMCP again, for ${client}`, async ({ page }) => {
      await openAssistants(page, { profiles: [assistant(client, { connectionEndedAt })], setup: [inSettings(client)], path: `/assistant/${client}` });
      await expect(back(page)).toHaveText(line);
      await expect(page.getByRole("alert")).toHaveCount(0);
      await change(page, { profiles: [assistant(client, { usedAt: new Date().toISOString() })] });
      await expect(back(page)).toHaveCount(0);
    });
  }

  test("has only the way to connect it again once it is disconnected", async ({ page }) => {
    await openAssistants(page, { profiles: [assistant("codex-cli", { connectionEndedAt, disconnected: true })], setup: [withoutEntry("codex-cli")], path: "/assistant/codex-cli" });
    await expect(page.getByRole("alert")).toContainText("Codex is disconnected");
    await expect(back(page)).toHaveCount(0);
  });
});
