import type { ClosedProfile } from "@ownmcp.dev/contracts/profile";
import type { Locator, Page } from "@playwright/test";
import { enter, heldReplies, release, reread } from "./accounts.ts";
import { added, allowed, assistant, change, type Client, closeSlowly, elsewhere, foundHere, inSettings, openAssistants, openDialog, requests } from "./assistants.ts";
import { centreOf, expect, pauseClock, running, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const command = ["claude", "mcp", "add", "--transport", "stdio", "--scope", "user", "ownmcp", "--", "/opt/Own MCP/ownmcp-stdio", "--client-profile", "claude-code"];

const commandText = 'claude mcp add --transport stdio --scope user ownmcp -- "/opt/Own MCP/ownmcp-stdio" --client-profile claude-code';

const byHand = { state: "client_managed", destination: "/home/alex/.claude.json", reason: "existing_file", step: { kind: "add", key: "mcpServers.ownmcp", entry: '{ "command": "ownmcp-stdio" }', command, after: "Quit Claude Code, then start it again." } } as const;

const { command: _command, ...entryOnly } = byHand.step;

const refusedFor = (path: string, profile?: ClosedProfile) => ({ refused: { _tag: "InputInvalid", details: [{ origin: "core", text: "This profile is disconnected." }], paths: [path], ...(profile === undefined ? {} : { profile }) } }) as const;

const askedAbout = (returning: ReadonlyArray<string>, unread: ReadonlyArray<string> = [], id = "claude-code") => refusedFor("/others", { id, returning, unread });

const runUntil = (page: Page, shown: Locator) =>
  expect
    .poll(
      async () => {
        await page.clock.runFor(10);
        return shown.isVisible();
      },
      { intervals: [20] },
    )
    .toBe(true);

const connected = (...ids: ReadonlyArray<Client>) => ({ profiles: ids.map((id) => assistant(id)), setup: ids.map((id) => inSettings(id)) });

const withWork: MockedShell["grants"] = { ...allowed("claude-code"), work: { principal: { entry: "stdio", profile: "work" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] } };

const answered = async (page: Page, connects: MockedShell["connects"], name = "Claude Code") => {
  const shown = await openDialog(page, { connects });
  await shown.connect(name).click();
  return shown;
};

test.describe("the list of the assistants on this device", () => {
  test("offers the ones that OwnMCP can connect, says why the others are left out, and leads to the page of a connected one", async ({ page }) => {
    const { dialog, found, row, connect } = await openDialog(page, { found: foundHere("grok-terminal", "claude-desktop", "claude-code", "codex-cli"), ...connected("codex-cli") });
    await expect(dialog).toHaveAccessibleDescription("Choose the AI assistant you use.");
    await expect(found.getByRole("listitem")).toHaveText(["Claude CodeFor codingConnect", "CodexFor codingConnected", "ClaudeOwnMCP does not work with the Claude app yet", "Grok BuildIts terminal version is too old for OwnMCP"]);
    await expect(connect("Claude Code")).toBeEnabled();
    await expect(dialog.getByRole("button", { name: /^Connect / })).toHaveCount(1);
    await row("Codex").getByRole("link").click();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/assistant/codex-cli");
    await expect(dialog).toHaveCount(0);
  });

  test("offers an assistant again that is disconnected or belongs to another installation", async ({ page }) => {
    const { connect } = await openDialog(page, { profiles: [assistant("claude-code"), assistant("codex-cli", { disconnected: true })], setup: [elsewhere("claude-code"), inSettings("codex-cli")] });
    await expect(connect("Claude Code")).toBeEnabled();
    await expect(connect("Codex")).toBeEnabled();
  });

  test("says that it found none, and shows one within seconds after the person installs it", async ({ page }) => {
    await page.clock.install();
    const { dialog, connect } = await openDialog(page, { found: [] });
    await expect(dialog.getByRole("status")).toHaveText("OwnMCP did not find an assistant in the usual places.");
    await expect(dialog).toContainText("Install Claude Code, Codex or Antigravity, then return to this window.");
    await page.evaluate((found) => void (window.ownmcpShell.found = found), foundHere("claude-code"));
    await page.clock.runFor("00:06");
    await expect(connect("Claude Code")).toBeVisible();
    await expect(dialog).not.toContainText("Install Claude Code");
  });

  test("says what to install when it can connect none of the ones it found", async ({ page }) => {
    const { dialog, found } = await openDialog(page, { found: foundHere("claude-desktop") });
    await expect(found.getByRole("listitem")).toHaveText(["ClaudeOwnMCP does not work with the Claude app yet"]);
    await expect(dialog).toContainText("Install Claude Code, Codex or Antigravity, then return to this window.");
    await expect(dialog).not.toContainText("did not find");
  });

  test("names Codex once when its command and the ChatGPT app are both here", async ({ page }) => {
    const { found } = await openDialog(page, { found: foundHere("codex-cli", "codex-desktop") });
    await expect(found.getByRole("listitem")).toHaveText(["CodexFor codingConnect"]);
  });

  test("keeps its rows under the reason while the engine does not answer, until the next good read", async ({ page }) => {
    const { dialog, connect } = await openDialog(page);
    await expect(connect("Claude Code")).toBeVisible();
    await change(page, { interrupting: ["client detect"] });
    await expect(dialog.getByRole("alert")).toContainText("OwnMCP stopped or restarted before it answered.");
    await expect(connect("Claude Code")).toBeVisible();
    await change(page, { interrupting: [] });
    await expect(dialog.getByRole("alert")).toHaveCount(0);
  });

  test("says that OwnMCP starts, and that the engine is stopped with the way to Settings", async ({ page }) => {
    const { opener, dialog } = await openAssistants(page);
    await expect(opener).toBeVisible();
    await enter(page, "starting");
    await opener.click();
    await expect(dialog).toContainText("Starting OwnMCP");
    await enter(page, "stopped");
    await expect(dialog.getByRole("alert")).toHaveText("This page cannot load while the engine is stopped. Open Settings to restart it.");
    await dialog.getByRole("link", { name: "Settings" }).click();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings");
  });
});

test.describe("the way into the dialog and out of it", () => {
  test("is one button on the empty page and one beside the heading once there is an assistant", async ({ page }) => {
    const { opener, listed } = await openAssistants(page);
    await expect(page.getByText("Connect your first assistant", { exact: true })).toBeVisible();
    await expect(opener).toHaveCount(1);
    await expect(page.locator("header").getByRole("button", { name: "Connect assistant" })).toHaveCount(0);
    await change(page, connected("claude-code"));
    await expect(listed).toHaveCount(1);
    await expect(page.locator("header").getByRole("button", { name: "Connect assistant" })).toBeVisible();
    await expect(opener).toHaveCount(1);
    await page.getByRole("link", { name: "Integrations", exact: true }).click();
    await expect(opener).toHaveCount(0);
  });

  for (const close of ["Escape", "the button Close"] as const) {
    test(`ends with ${close} without a change, and the focus returns to the button`, async ({ page }) => {
      const { opener, dialog } = await openAssistants(page, connected("claude-code"));
      await opener.press("Enter");
      await expect(dialog).toHaveAccessibleName("Connect an assistant");
      if (close === "Escape") await page.keyboard.press("Escape");
      else await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect(opener).toBeFocused();
      expect(await requests(page)).toEqual([]);
    });
  }

  test("moves the focus to the heading when the button of the empty page is gone", async ({ page }) => {
    const { press, dialog, connect, opener } = await openDialog(page, { connects: added });
    await connect("Claude Code").click();
    await change(page, connected("claude-code"));
    await expect(page.getByText("Connect your first assistant")).toHaveCount(0);
    await press("Done").click();
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  });
});

test.describe("a connect", () => {
  test("goes from Connecting to the entry, the first call and the first account it reads, and the list follows", async ({ page }) => {
    const { dialog, connect, press, listed } = await openDialog(page, { holding: ["client connect"], connects: added, profiles: [assistant("codex-cli")], setup: [inSettings("codex-cli")] });
    await connect("Claude Code").focus();
    await page.keyboard.press("Enter");
    const working = dialog.getByRole("button", { name: "Connecting Claude Code", exact: true });
    await expect(working).toBeDisabled();
    await expect(working).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => heldReplies(page)).toBe(1);
    expect(await requests(page)).toEqual([{ client: "claude-code", others: false }]);

    await page.evaluate(({ profiles, setup }) => void Object.assign(window.ownmcpShell, { profiles, setup }), connected("codex-cli", "claude-code"));
    await release(page);
    await expect(dialog).toHaveAccessibleName("Added to Claude Code");
    await expect(dialog).toHaveAccessibleDescription("Quit Claude Code and open it again. Then ask it something about your LinkedIn account.");
    await expect(dialog.getByRole("img", { name: "LinkedIn", exact: true })).toBeVisible();
    await expect(dialog.getByRole("link", { name: "Change" })).toHaveAttribute("href", "/assistant/claude-code");
    await reread(page);
    await expect(listed.last()).toContainText("Waiting for Claude Code to reopen");

    const usedAt = minutesAgo(0);
    await change(page, { profiles: [assistant("codex-cli"), assistant("claude-code", { usedAt })] });
    await expect(dialog).toHaveAccessibleName("Claude Code has opened OwnMCP");
    await expect(dialog).toHaveAccessibleDescription("Now ask it something about your LinkedIn account.");
    await expect(listed.last()).toContainText("Not used yet");

    await change(page, { profiles: [assistant("codex-cli"), assistant("claude-code", { usedAt, answeredAt: usedAt })] });
    await expect(dialog).toHaveAccessibleName("Claude Code is connected");
    await expect(dialog).toHaveAccessibleDescription("It has read one of your accounts.");
    await expect(listed.last()).toContainText("Used this minute");
    await press("Done").click();
    await expect(dialog).toHaveCount(0);
  });

  test("of an assistant that OwnMCP already knows waits for a new call and a new read", async ({ page }) => {
    const before = { usedAt: minutesAgo(60), answeredAt: minutesAgo(60) };
    const { dialog, connect } = await openDialog(page, { connects: added, profiles: [assistant("claude-code", before)] });
    await connect("Claude Code").click();
    await expect(dialog).toHaveAccessibleName("Added to Claude Code");
    await change(page, { profiles: [assistant("claude-code", { ...before, usedAt: minutesAgo(0) })] });
    await expect(dialog).toHaveAccessibleName("Claude Code has opened OwnMCP");
    await change(page, { profiles: [assistant("claude-code", { usedAt: minutesAgo(0), answeredAt: minutesAgo(0) })] });
    await expect(dialog).toHaveAccessibleName("Claude Code is connected");
  });

  test("follows the profile that the engine chose, which is not always the one with the name of the assistant", async ({ page }) => {
    const before = { usedAt: minutesAgo(60), answeredAt: minutesAgo(60) };
    const work = (change: Partial<MockedShell["profiles"][number]>) => [assistant("claude-code"), { ...assistant("claude-code", change), id: "work" }];
    const { dialog, connect } = await openDialog(page, { connects: { ...added, profile: "work" }, profiles: work(before), grants: withWork });
    await connect("Claude Code").click();
    await expect(dialog).toHaveAccessibleName("Added to Claude Code");
    await expect(dialog.getByRole("link", { name: "Change" })).toHaveAttribute("href", "/assistant/work");
    await change(page, { profiles: work({ usedAt: minutesAgo(0), answeredAt: minutesAgo(0) }) });
    await expect(dialog).toHaveAccessibleName("Claude Code is connected");
  });

  test("starts once for two presses in the same moment", async ({ page }) => {
    const { dialog, connect } = await openDialog(page, { connects: added });
    await connect("Claude Code").evaluate((button: HTMLElement) => [button.click(), button.click()]);
    await expect(dialog).toHaveAccessibleName("Added to Claude Code");
    expect(await requests(page)).toHaveLength(1);
  });

  test("shows in the list within seconds, while the dialog is open and after it is closed in the middle", async ({ page }) => {
    await page.clock.install();
    const { dialog, connect, listed } = await openDialog(page, { holding: ["client connect"], connects: added });
    const reads = async (state: ReturnType<typeof connected>) => {
      await page.evaluate((state) => void Object.assign(window.ownmcpShell, state), state);
      await page.clock.runFor("00:06");
    };
    await connect("Claude Code").click();
    await reads(connected("codex-cli"));
    await expect(listed).toHaveCount(1);
    await page.keyboard.press("Escape");
    await page.clock.runFor(1_000);
    await expect(dialog).toHaveCount(0);
    await reads(connected("codex-cli", "claude-code"));
    await expect(listed).toHaveCount(2);
  });

  test("goes on when the person closes the dialog, and the list and the next dialog show what became of it", async ({ page }) => {
    const { dialog, connect, listed, opener, press } = await openDialog(page, { holding: ["client connect"], connects: added });
    await connect("Claude Code").click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await opener.click();
    await expect(dialog.getByRole("button", { name: "Connecting Claude Code", exact: true })).toBeDisabled();
    await expect(connect("Codex")).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await page.evaluate(({ profiles, setup }) => void Object.assign(window.ownmcpShell, { profiles, setup }), connected("claude-code"));
    await release(page);
    await reread(page);
    await expect(listed).toHaveCount(1);
    await expect(listed).toContainText("Waiting for Claude Code to reopen");
    expect(await requests(page)).toHaveLength(1);
    await opener.click();
    await expect(dialog).toHaveAccessibleName("Added to Claude Code");
    await press("Done").click();
    await expect(dialog).toHaveCount(0);
    await opener.click();
    await expect(dialog).toHaveAccessibleName("Connect an assistant");
  });

  for (const [name, options, after] of [
    ["the accounts", {}, { role: "img", name: "LinkedIn" }],
    ["that there is no account", { accounts: [] }, { role: "link", name: "Add integration" }],
  ] as const) {
    test(`closes with a press on Done that is held until the box knows ${name}`, async ({ page }) => {
      const { dialog, connect, press } = await openDialog(page, { connects: added, profiles: [assistant("claude-code")], ...options });
      await settle(page);
      await page.evaluate(() => void Object.assign(window.ownmcpShell, { holding: ["account list"] }));
      await connect("Claude Code").click();
      await expect(dialog).toHaveAccessibleName("Added to Claude Code");
      await expect(dialog).toContainText("Checking the accountsChange");
      await expect.poll(() => heldReplies(page)).toBeGreaterThan(0);
      await press("Done").hover();
      await page.mouse.down();
      await release(page);
      await expect(dialog.getByRole(after.role, { name: after.name })).toBeVisible();
      await page.mouse.up();
      await expect(dialog).toHaveCount(0);
    });
  }

  test("offers Done and the way to the accounts while they cannot be read, and shows them later", async ({ page }) => {
    await page.clock.install();
    const { dialog, connect, press } = await openDialog(page, { connects: added, profiles: [assistant("claude-code")] });
    await page.evaluate(() => void Object.assign(window.ownmcpShell, { accountsFailing: { _tag: "OutcomeUnknown" } }));
    await connect("Claude Code").click();
    await expect(dialog).toContainText("OwnMCP cannot check the accounts right now.");
    await expect(dialog.getByRole("link", { name: "Choose accounts" })).toHaveAttribute("href", "/assistant/claude-code");
    await expect(press("Done")).toBeEnabled();
    await page.evaluate(() => void Object.assign(window.ownmcpShell, { accountsFailing: null }));
    await page.clock.fastForward(6_000);
    await expect(dialog.getByRole("img", { name: "LinkedIn" })).toBeVisible();
    await press("Done").click();
    await expect(dialog).toHaveCount(0);
  });

  test("shows its answer until the dialog is gone from the screen", async ({ page }) => {
    const { dialog, press } = await answered(page, added);
    await closeSlowly(page);
    await press("Done").click();
    await expect(dialog).toHaveAccessibleName("Added to Claude Code");
    await expect(dialog).toHaveCount(0);
  });

  test("names the settings folder after ten minutes without a call, and not before", async ({ page }) => {
    await page.clock.install();
    const { dialog } = await answered(page, added);
    await expect(dialog).toHaveAccessibleName("Added to Claude Code");
    const hint = dialog.getByRole("status").filter({ hasText: "settings folder of its own" });
    await page.clock.fastForward("09:00");
    await settle(page);
    await expect(hint).toHaveCount(0);
    await page.clock.fastForward("02:00");
    await expect(hint).toHaveText("Claude Code has not opened OwnMCP yet. If you start it with a settings folder of its own, run ownmcp client connect --client claude-code in the terminal where you start it.");
  });

  test("of Codex found only in the ChatGPT app names ChatGPT as the one to open again", async ({ page }) => {
    const { dialog, connect } = await openDialog(page, { found: foundHere("codex-desktop"), connects: added });
    await connect("Codex").click();
    await expect(dialog).toHaveAccessibleDescription("Quit ChatGPT and open it again. Then ask it something about your LinkedIn account.");
    expect(await requests(page)).toEqual([{ client: "codex-desktop", others: false }]);
  });

  test("of Antigravity found as its app names it once and says to open it again", async ({ page }) => {
    const { dialog, found, connect } = await openDialog(page, { found: foundHere("antigravity-desktop"), connects: added });
    await expect(found.getByRole("listitem")).toHaveText(["AntigravityFor codingConnect"]);
    await connect("Antigravity").click();
    await expect(dialog).toHaveAccessibleDescription("Quit Antigravity and open it again. Then ask it something about your LinkedIn account.");
    expect(await requests(page)).toEqual([{ client: "antigravity-desktop", others: false }]);
  });

  test("says what else changed in the settings file at the same moment", async ({ page }) => {
    const { dialog } = await answered(page, { ...added, changed: ["other"] });
    await expect(dialog.getByRole("status")).toHaveText("Something else in /home/alex/.claude.json changed or disappeared at the same moment: other. Check it in the file. OwnMCP keeps no copy.");
  });

  for (const [name, options, text, link, place] of [
    ["no account", { accounts: [] }, "Add an integration first, then Claude Code can use it.", "Add integration", "/accounts"],
    ["no account that it may use", { grants: { "claude-code": { ...allowed("claude-code")["claude-code"], selection: { kind: "namedAccounts" } } } as MockedShell["grants"] }, "Claude Code cannot use any account yet.", "Choose accounts", "/assistant/claude-code"],
  ] as const) {
    test(`with ${name} leads to the page that changes it`, async ({ page }) => {
      const { dialog, connect } = await openDialog(page, { connects: added, profiles: [assistant("claude-code")], ...options });
      await connect("Claude Code").click();
      await expect(dialog).toContainText(text);
      await expect(dialog).toHaveAccessibleDescription("Quit Claude Code and open it again.");
      await dialog.getByRole("link", { name: link }).click();
      await expect(page.locator("[data-location]")).toHaveAttribute("data-location", place);
      await expect(dialog).toHaveCount(0);
    });
  }
});

test.describe("a connect that OwnMCP did not finish", () => {
  const step = byHand.step;

  for (const [name, answer, text] of [
    ["another entry has the name", { refused: { _tag: "NameInUse" } }, "Connecting Claude Code did not finish. Your assistant's settings file already has another entry named ownmcp. Rename or remove that entry in the file."],
    ["the person changed the entry", { refused: { _tag: "ClientRegistrationChanged" } }, "Connecting Claude Code did not finish. The OwnMCP entry in your assistant's settings is not the one that OwnMCP wrote, so OwnMCP left it alone. Check that entry in your assistant's settings."],
    ["the engine stopped", { refused: { _tag: "EngineStopped" } }, 'Connecting Claude Code did not finish. OwnMCP stopped or restarted before it answered. You can select "Connect" to try again.'],
    ["the answer got lost", { refused: { _tag: "OutcomeUnknown" } }, "Connecting Claude Code did not finish. OwnMCP did not get an answer. Claude Code may already be connected. This list shows its real state in a few seconds."],
    ["the program is too old", { state: "not_supported", build: "2.0.25" }, 'Claude Code 2.0.25 cannot use OwnMCP yet. Update it, then select "Connect" again.'],
    ["the file cannot be read any more", { state: "unresolved", operation: "1", destination: "/home/alex/.claude.json", observed: "unreadable", step }, 'OwnMCP cannot read /home/alex/.claude.json any more. Repair it in an editor, then select "Connect" again.'],
    ["the last change did not finish", { state: "unresolved", operation: "1", destination: "/home/alex/.claude.json", observed: "foreign_entry", step }, 'The last change of /home/alex/.claude.json did not finish. The file has another entry with the name ownmcp. Select "Connect" again.'],
  ] as const) {
    test(`says that ${name}, and offers it again`, async ({ page }) => {
      const { dialog, connect } = await answered(page, answer);
      await expect(dialog.getByRole("alert")).toHaveText(text);
      await expect(dialog).toHaveAccessibleName("Connect an assistant");
      await page.evaluate((connects) => void (window.ownmcpShell.connects = connects), added);
      await connect("Claude Code").click();
      await expect(dialog).toHaveAccessibleName("Added to Claude Code");
    });
  }

  test("forgets the reason once the dialog is closed", async ({ page }) => {
    const { dialog, opener } = await answered(page, { refused: { _tag: "NameInUse" } });
    await expect(dialog.getByRole("alert")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await opener.click();
    await expect(dialog.getByRole("listitem").first()).toBeVisible();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
  });
});

test.describe("a connect that the person finishes", () => {
  const open = async (page: Page, answer: Extract<MockedShell["connects"], { readonly state: "client_managed" }>) => {
    const shown = await answered(page, answer);
    await expect(shown.dialog).toHaveAccessibleName("Add OwnMCP to Claude Code");
    return shown;
  };

  const shownText = (page: Page) => page.getByRole("dialog").locator(".selectable");

  test("copies the command that it shows on request, and notices the entry", async ({ page, context, browserName }) => {
    if (browserName === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const { dialog, press } = await open(page, byHand);
    await expect(dialog).toHaveAccessibleDescription("Copy the text, paste it into a terminal and press Enter. OwnMCP notices when you are done.");
    await expect(shownText(page)).toHaveCount(0);
    await dialog.getByRole("button", { name: "Show the text" }).click();
    await expect(shownText(page)).toHaveText(commandText);
    await dialog.getByRole("button", { name: "Hide the text" }).click();
    await expect(shownText(page)).toHaveCount(0);
    await press("Copy").click();
    await expect(dialog.getByRole("status")).toHaveText("Copied");
    if (browserName === "chromium") expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(commandText);
    await change(page, connected("claude-code"));
    await expect(dialog).toHaveAccessibleName("Added to Claude Code");
  });

  test("shows the text when the copy did not work", async ({ page }) => {
    const { dialog, press } = await open(page, byHand);
    await page.evaluate(() => void Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("refused")) } }));
    await press("Copy").click();
    await expect(dialog.getByRole("status")).toHaveText("Copying did not work. Select the text and copy it yourself.");
    await expect(shownText(page)).toHaveText(commandText);
  });

  test("of an entry that has to go first has two commands, one per line", async ({ page }) => {
    const { dialog } = await open(page, { ...byHand, reason: "replacement", step: { ...byHand.step, commandBefore: ["claude", "mcp", "remove", "ownmcp", "--scope", "user"] } });
    await dialog.getByRole("button", { name: "Show the text" }).click();
    await expect(shownText(page)).toHaveText(`claude mcp remove ownmcp --scope user\n${commandText}`, { useInnerText: true });
  });

  for (const [name, reason, way, place] of [
    ["fills a new file", "missing_directory", "Copy the text and save it as /home/alex/.claude.json. If there is an empty file with this name already, use that one.", "whole_file"],
    ["adds the servers to a file that has settings alone", "existing_file", "Copy the text. Open /home/alex/.claude.json and paste the text right after the first {. Leave everything else in the file as it is.", "start_of_file"],
    ["adds an entry beside other servers", "existing_file", "Copy the text. Open /home/alex/.claude.json, find mcpServers and paste the text right after the { that follows it. Leave everything else in the file as it is.", "start_of_servers"],
    ["adds an entry", "existing_file", "Copy the text and add it to /home/alex/.claude.json. Leave everything else in the file as it is. If there is no such file yet, create it."],
    ["replaces an entry", "replacement", "Copy the text and put it in place of mcpServers.ownmcp in /home/alex/.claude.json."],
  ] as const) {
    test(`without a command ${name} and names the file`, async ({ page }) => {
      const { dialog } = await open(page, { ...byHand, reason, step: { ...entryOnly, ...(place === undefined ? {} : { place }) } });
      await expect(dialog).toHaveAccessibleDescription(`${way} OwnMCP notices when you are done.`);
      await dialog.getByRole("button", { name: "Show the text" }).click();
      await expect(shownText(page)).toHaveText('{ "command": "ownmcp-stdio" }');
    });
  }
});

test.describe("a connect of the Claude app", () => {
  const bundle = { state: "client_managed", destination: "/home/alex/OwnMCP.mcpb", reason: "extension", step: { kind: "add", key: "OwnMCP", after: "Then start a new chat in Claude." } } as const;

  const steps = ["Open Claude, sign in if it asks, and go to Settings.", 'Select "Desktop app", then "Manage" next to "Extensions".', 'Select "Advanced settings", then "Install extension", and choose the file OwnMCP.mcpb.', 'Select "Install" each time Claude asks.'];

  const open = async (page: Page, opensClaude: boolean) => {
    const shown = await openAssistants(page, { profiles: [assistant("claude-desktop", { disconnected: true })], grants: allowed("claude-desktop"), connects: bundle, opensClaude, path: "/assistant/claude-desktop" });
    await page.getByRole("button", { name: "Connect again" }).click();
    await expect(shown.dialog).toHaveAccessibleName("Install OwnMCP in Claude");
    return shown;
  };

  const calls = (page: Page) => page.evaluate(() => window.ownmcpShell.bundleCalls);

  test("opens the file in Claude, opens it again on request, and notices the installation", async ({ page }) => {
    const { dialog, press } = await open(page, true);
    await expect(dialog).toHaveAccessibleDescription('Claude opens and asks if you want to install OwnMCP. It warns you about access to your computer and can ask twice. Select "Install" each time. OwnMCP notices when you are done.');
    await expect(dialog.getByRole("listitem")).toHaveCount(0);
    expect(await calls(page)).toEqual(["claude_open"]);
    await press("Open again").click();
    await expect.poll(() => calls(page)).toEqual(["claude_open", "claude_open"]);
    await change(page, connected("claude-desktop"));
    await expect(dialog).toHaveAccessibleName("Added to Claude");
    await expect(dialog).toHaveAccessibleDescription("Now ask it something about your LinkedIn account.");
  });

  test("shows the steps and the file on request when Claude does not ask", async ({ page }) => {
    const { dialog, press } = await open(page, true);
    await dialog.getByRole("button", { name: "If Claude does not ask" }).click();
    await expect(dialog.getByRole("listitem")).toHaveText(steps);
    await press("Show the file").click();
    await expect.poll(() => calls(page)).toEqual(["claude_open", "claude_show"]);
  });

  test("shows the steps and the file at once when Claude does not open", async ({ page }) => {
    const { dialog, press } = await open(page, false);
    await expect(dialog).toHaveAccessibleDescription("OwnMCP could not open Claude. Install OwnMCP there with these steps. OwnMCP notices when you are done.");
    await expect(dialog.getByRole("listitem")).toHaveText(steps);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await press("Show the file").click();
    await expect.poll(() => calls(page)).toEqual(["claude_open", "claude_show"]);
  });
});

test.describe("a connect that gives another assistant its access back", () => {
  const ended = { profiles: [assistant("claude-code", { disconnected: true })], setup: [inSettings("claude-code"), inSettings("grok-build", "claude-code")], connects: askedAbout(["codex-cli"]) } as const;

  for (const [name, refusal, title, text] of [
    ["names the one that the engine names", askedAbout(["codex-cli"]), "Connect Claude Code and Codex?", "Codex uses the same profile. It gets its access back too."],
    ["names two", askedAbout(["codex-cli", "grok-build"]), "Connect Claude Code, Codex and Grok Build?", "Codex and Grok Build use the same profile. They get their access back too."],
    ["names it beside one whose settings nobody can read", askedAbout(["codex-cli"], ["grok-build"]), "Connect Claude Code and Codex?", "Codex uses the same profile. It gets its access back too. Another assistant may use it as well. It then gets its access back too."],
    ["says so without a name when it cannot tell which", askedAbout([], ["codex-cli"]), "Connect Claude Code?", "Another assistant may use the same profile. It then gets its access back too."],
  ] as const) {
    test(`${name} and asks first`, async ({ page }) => {
      const { dialog, connect, press } = await openDialog(page, { ...ended, connects: refusal });
      await connect("Claude Code").click();
      await expect(dialog).toHaveAccessibleName(title);
      await expect(dialog).toHaveAccessibleDescription(text);
      expect(await requests(page)).toEqual([{ client: "claude-code", others: false }]);
      await page.evaluate((connects) => Object.assign(window.ownmcpShell, { connects, holding: ["client connect"] }), { ...added, alsoConnected: ["codex-cli"] });
      await press("Connect").click();
      await expect(press("Connecting")).toBeDisabled();
      await expect(dialog).toHaveAccessibleName(title);
      await expect.poll(() => requests(page)).toEqual([{ client: "claude-code", others: false }, { client: "claude-code", others: true, profile: "claude-code" }]);
      await release(page);
      await expect(dialog).toHaveAccessibleName("Added to Claude Code");
      await expect(dialog.getByRole("status")).toHaveText("Codex uses the same profile, so it has its access back too.");
    });
  }

  test("takes no answer in the first second, neither from a second press at the same point nor from the keyboard", async ({ page }) => {
    await page.clock.install();
    const { dialog, connect, press } = await openDialog(page, { ...ended, holding: ["tailscale show"], connects: askedAbout(["claude-code"], [], "codex-cli") });
    await expect(connect("Codex")).toBeVisible();
    await settle(page);
    await pauseClock(page);
    const [x, y] = await centreOf(connect("Codex"));
    await page.mouse.click(x, y);
    await runUntil(page, press("Connect"));
    await expect(dialog).toHaveAccessibleName("Connect Codex and Claude Code?");
    await expect(press("Connect")).toBeDisabled();
    const button = await press("Connect").boundingBox();
    expect(button !== null && x > button.x && x < button.x + button.width && y > button.y && y < button.y + button.height).toBe(true);
    for (const gap of [80, 370, 450]) {
      await page.clock.runFor(gap);
      await page.mouse.click(x, y);
      await press("Connect").focus();
      await page.keyboard.press("Enter");
    }
    await page.clock.runFor(60);
    await expect(press("Connect")).toBeFocused();
    expect(await requests(page)).toEqual([{ client: "codex-cli", others: false }]);
    await page.clock.runFor(200);
    await expect(press("Connect")).toBeEnabled();
    await page.evaluate((connects) => void Object.assign(window.ownmcpShell, { connects }), askedAbout(["claude-code", "grok-build"], [], "codex-cli"));
    await page.mouse.click(x, y);
    await runUntil(page, page.getByRole("dialog", { name: "Connect Codex, Claude Code and Grok Build?", exact: true }));
    await expect(press("Connect")).toBeDisabled();
    expect(await requests(page)).toEqual([{ client: "codex-cli", others: false }, { client: "codex-cli", others: true, profile: "codex-cli" }]);
  });

  test("takes no answer in the first second after the person opens the dialog on it", async ({ page }) => {
    await page.clock.install();
    const { dialog, opener, connect, press } = await openDialog(page, { ...ended, holding: ["client connect"] });
    await connect("Claude Code").click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await release(page);
    await page.clock.runFor(2_000);
    await pauseClock(page);
    await opener.click();
    await runUntil(page, press("Connect"));
    await expect(press("Connect")).toBeDisabled();
    await page.clock.runFor(1_100);
    await expect(press("Connect")).toBeEnabled();
  });

  test("on the page of an assistant asks about its profile and opens that one, not the one the assistant had last", async ({ page }) => {
    const work = { ...assistant("claude-code", { disconnected: true }), id: "work" };
    const { dialog, press } = await openAssistants(page, { profiles: [assistant("claude-code", { disconnected: true }), work], setup: [inSettings("claude-code", "work")], grants: withWork, connects: askedAbout(["codex-cli"], [], "work"), path: "/assistant/work" });
    await page.getByRole("button", { name: "Connect again" }).click();
    await expect(dialog).toHaveAccessibleName("Connect Claude Code and Codex?");
    await page.evaluate((connects) => void Object.assign(window.ownmcpShell, { connects }), { ...added, profile: "work", alsoConnected: ["codex-cli"] });
    await press("Connect").click();
    await expect(dialog).toHaveAccessibleName("Added to Claude Code");
    await expect(dialog.getByRole("link", { name: "Change" })).toHaveAttribute("href", "/assistant/work");
    expect(await requests(page)).toEqual([{ client: "claude-code", others: false, profile: "work" }, { client: "claude-code", others: true, profile: "work" }]);
  });

  test("never says that this one opened OwnMCP or read an account, because the one that nobody can see may have done it", async ({ page }) => {
    const { dialog, connect, press, listed } = await openDialog(page, { ...ended, setup: [inSettings("claude-code")], connects: askedAbout([], ["grok-build"]) });
    await connect("Claude Code").click();
    await expect(dialog).toHaveAccessibleName("Connect Claude Code?");
    await page.evaluate((connects) => void Object.assign(window.ownmcpShell, { connects }), added);
    await press("Connect").click();
    await expect(dialog).toHaveAccessibleName("Added to Claude Code");
    await change(page, { profiles: [assistant("claude-code", { usedAt: minutesAgo(0), answeredAt: minutesAgo(0) })] });
    await expect(listed).toContainText("Used this minute");
    await settle(page);
    await expect(dialog).toHaveAccessibleName("Added to Claude Code");
  });

  test("changes nothing when the person cancels", async ({ page }) => {
    const { dialog, connect, press } = await openDialog(page, ended);
    await connect("Claude Code").click();
    await press("Cancel").click();
    await expect(dialog).toHaveCount(0);
    expect(await requests(page)).toHaveLength(1);
  });

  test("asks nothing for another wrong value", async ({ page }) => {
    const { dialog } = await answered(page, refusedFor("/client"));
    await expect(dialog.getByRole("alert")).toContainText("Connecting Claude Code did not finish.");
    await expect(dialog).toHaveAccessibleName("Connect an assistant");
  });
});

test.describe("an assistant that lost OwnMCP", () => {
  for (const [name, state, reason, line] of [
    ["looks for another installation", { profiles: [assistant("claude-code", { answeredAt: minutesAgo(8 * 24 * 60) })], setup: [elsewhere("claude-code")] }, "Claude Code still looks for an earlier OwnMCP on this device", "On this device, used last week"],
    ["is disconnected", { profiles: [assistant("claude-code", { disconnected: true })], setup: [inSettings("claude-code")] }, "Claude Code is disconnected", "On this device, disconnected"],
  ] as const) {
    test(`because it ${name} says so on its page and connects its own profile again there`, async ({ page }) => {
      const { dialog, press } = await openAssistants(page, { ...state, connects: added, path: "/assistant/claude-code" });
      await expect(page.getByRole("alert")).toContainText(reason);
      await expect(page.getByRole("alert")).toContainText("It cannot reach your accounts until you connect it again.");
      await expect(page.getByText(line, { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Connect again" }).click();
      await expect(dialog).toHaveAccessibleName("Added to Claude Code");
      expect(await requests(page)).toEqual([{ client: "claude-code", others: false, profile: "claude-code" }]);
      await change(page, connected("claude-code"));
      await press("Done").click();
      await expect(page.getByRole("alert")).toHaveCount(0);
      await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    });
  }

  test.describe("and that the page finds connected after the dialog closed", () => {
    const left = async (page: Page) => {
      const { dialog, press } = await openAssistants(page, { profiles: [assistant("claude-code", { disconnected: true })], setup: [inSettings("claude-code")], connects: added, path: "/assistant/claude-code" });
      const again = page.getByRole("button", { name: "Connect again" });
      const heading = page.getByRole("heading", { level: 1 });
      await again.click();
      await expect(dialog).toHaveAccessibleName("Added to Claude Code");
      await press("Done").click();
      await expect(dialog).toHaveCount(0);
      await expect(again).toBeFocused();
      await settle(page);
      return { again, heading, found: async () => {
        await change(page, connected("claude-code"));
        await expect(again).toHaveCount(0);
        await settle(page);
      } };
    };

    test("gives the focus of its button to the heading", async ({ page }) => {
      const { heading, found } = await left(page);
      await found();
      await expect(heading).toBeFocused();
    });

    test("gives the heading no focus when nothing had it", async ({ page }) => {
      const { again, found } = await left(page);
      await again.blur();
      await found();
      await expect(page.locator("body")).toBeFocused();
    });

    test("leaves the focus where the person put it", async ({ page }) => {
      const { found } = await left(page);
      const settings = page.getByRole("link", { name: "Settings" });
      await settings.focus();
      await found();
      await expect(settings).toBeFocused();
    });
  });

  test("has the badge Needs setup in the list in place of its sites", async ({ page }) => {
    const { listed } = await openAssistants(page, { profiles: [assistant("claude-code"), assistant("codex-cli")], setup: [elsewhere("claude-code"), inSettings("codex-cli")] });
    await expect(listed.first()).toContainText("Needs setup");
    await expect(listed.first().getByRole("img")).toHaveCount(0);
    await expect(listed.last()).not.toContainText("Needs setup");
    await expect(listed.last().getByRole("img", { name: "LinkedIn" })).toBeVisible();
  });
});

test("the words of a stopped engine in the dialog go once it runs again", async ({ page }) => {
  const { dialog, connect } = await openDialog(page);
  await expect(connect("Claude Code")).toBeVisible();
  await enter(page, "stopped");
  await expect(dialog.getByRole("alert")).toHaveText("The engine is stopped, so this page may be out of date and changes do not work. Open Settings to restart the engine.");
  await running(page);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(connect("Claude Code")).toBeEnabled();
});

test("the dialog fits a window of 390 px with every row, text and file name", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 720 });
  const destination = `/home/alex/${"averylongfoldername".repeat(6)}/.claude.json`;
  const { dialog, connect } = await openDialog(page, { found: foundHere("claude-code", "codex-cli", "claude-desktop", "grok-terminal"), connects: { state: "unresolved", operation: "1", destination, observed: "unreadable", step: byHand.step } });
  const cut = async () => {
    await settle(page);
    return dialog.evaluate((element) => {
      const edge = element.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(element).paddingRight) + 1;
      return [...element.querySelectorAll("li, p, h2, h3")].filter((part) => part.scrollWidth > part.clientWidth || part.getBoundingClientRect().right > edge).map((part) => part.textContent);
    });
  };
  await expect(connect("Codex")).toBeVisible();
  await expect(dialog).toBeInViewport({ ratio: 1 });
  expect(await cut()).toEqual([]);
  await connect("Claude Code").click();
  await expect(dialog.getByRole("alert")).toContainText(destination);
  expect(await cut()).toEqual([]);
  await change(page, { connects: { ...byHand, step: { ...entryOnly, entry: "averylongentry".repeat(12) }, destination, changed: ["other"] } });
  await connect("Claude Code").click();
  await dialog.getByRole("button", { name: "Show the text" }).click();
  await expect(dialog.getByText("averylongentry")).toBeVisible();
  await expect(dialog.getByRole("status").first()).toContainText(destination);
  expect(await cut()).toEqual([]);
});
