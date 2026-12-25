import type { Page } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { startAssistant } from "../connections.ts";
import { expect, test, type Engine } from "../fixture.ts";

type Entry = { readonly type: string; readonly command: string; readonly args: ReadonlyArray<string> };

type Settings = { readonly theme?: string; readonly mcpServers: { readonly ownmcp?: Entry; readonly other?: { readonly command: string } } };

const settingsOf = ({ home }: Engine) => {
  const file = path.join(home, ".claude.json");
  const read = async (): Promise<Settings> => JSON.parse(await readFile(file, "utf8"));
  const write = (settings: Settings) => writeFile(file, JSON.stringify(settings));
  const entry = async () => {
    const { ownmcp } = (await read()).mcpServers;
    if (ownmcp === undefined) throw new Error("The settings have no entry for OwnMCP.");
    return ownmcp;
  };
  const change = async (next: (entry: Entry) => Entry) => {
    const settings = await read();
    await write({ ...settings, mcpServers: { ...settings.mcpServers, ownmcp: next(await entry()) } });
  };
  return { read, write, entry, change };
};

const otherInstallation = "abcdefghijklmnopqrstuvwxyz";

const reread = (page: Page) => page.evaluate(() => void window.dispatchEvent(new Event("focus")));

const endedOn = async (engine: Engine) => (await engine.ask("client list", {})).profiles.filter(({ disconnected }) => disconnected === true).map(({ id }) => id);

const open = async (page: Page) => {
  const dialog = page.getByRole("dialog");
  await page.goto("/assistants");
  await page.getByRole("button", { name: "Connect assistant" }).click();
  await expect(dialog).toHaveAccessibleName("Connect an assistant");
  return {
    dialog,
    listed: page.locator("[data-location]").getByRole("listitem"),
    connect: (name: string) => dialog.getByRole("button", { name: `Connect ${name}`, exact: true }),
    press: (name: string) => dialog.locator("[data-slot=dialog-footer]").getByRole("button", { name, exact: true }),
  };
};

test("a device without an assistant shows that none was found and what to install", async ({ page, engine }) => {
  const { clients } = await engine.ask("client detect", {});
  test.skip(process.env["CI"] === undefined && clients.some(({ status }) => status === "found"), "This device has an assistant outside of the home folder of the test.");
  const { dialog } = await open(page);
  await expect(dialog.getByRole("status")).toHaveText("OwnMCP did not find an assistant in the usual places.");
  await expect(dialog).toContainText("Install Claude Code or Codex, then return to this window.");
});

test.describe("with Claude Code and Codex on the device", () => {
  test.skip(process.platform === "win32", "The stand-ins for the two programs are shell scripts.");

  test.use({ accounts: { Ada: "active" }, programs: ["claude-code", "codex-cli"] });

  test("a person connects Claude Code, opens it and reads an account with it, and each step shows in the dialog and in the list", async ({ page, engine }) => {
    const settings = settingsOf(engine);
    await settings.write({ theme: "dark", mcpServers: { other: { command: "theirs" } } });
    const { dialog, listed, connect, press } = await open(page);
    await expect(dialog.getByRole("listitem").filter({ hasText: "For coding" })).toHaveText(["Claude CodeFor codingConnect", "CodexFor codingConnect"]);
    await connect("Claude Code").click();
    await expect(dialog).toHaveAccessibleName("Added to Claude Code", { timeout: 30_000 });
    await expect(dialog).toHaveAccessibleDescription("Quit Claude Code and open it again. Then ask it something about your Fixture site account.");
    const entry = await settings.entry();
    expect(entry.args).toEqual(["--client-profile", "claude-code", "--installation", engine.installation()]);
    expect(await settings.read()).toMatchObject({ theme: "dark", mcpServers: { other: { command: "theirs" } } });
    await reread(page);
    await expect(listed).toHaveText(/^Claude CodeWaiting for Claude Code to reopen/);

    const assistant = startAssistant(entry);
    await assistant.tools();
    await reread(page);
    await expect(dialog).toHaveAccessibleName("Claude Code has opened OwnMCP");
    await expect(listed).toContainText("Not used yet");

    expect(await assistant.call("whoami", { account: await engine.selectorOf("Ada") })).toMatchObject({ structuredContent: { id: "Ada" } });
    await reread(page);
    await expect(dialog).toHaveAccessibleName("Claude Code is connected");
    await expect(listed).toContainText("Used this minute");
    assistant.close();
    await press("Done").click();
    await expect(dialog).toHaveCount(0);
  });

  test("an entry that a person changed by hand stays as it is, and the dialog says why", async ({ page, engine }) => {
    await engine.ask("client connect", { client: "claude-code" });
    const settings = settingsOf(engine);
    await settings.change((entry) => ({ ...entry, command: "/opt/mine/ownmcp" }));
    const before = await settings.read();
    const { dialog, connect } = await open(page);
    await connect("Claude Code").click();
    await expect(dialog.getByRole("alert")).toContainText("Connecting Claude Code did not finish. The OwnMCP entry in your assistant's settings is not the one that OwnMCP wrote", { timeout: 30_000 });
    expect(await settings.read()).toEqual(before);
  });

  test("an entry of another installation shows Needs setup, and Connect again brings the assistant back", async ({ page, engine }) => {
    await engine.ask("client connect", { client: "claude-code" });
    const settings = settingsOf(engine);
    await settings.change((entry) => ({ ...entry, args: entry.args.map((arg) => (arg === engine.installation() ? otherInstallation : arg)) }));
    await page.goto("/assistants");
    const row = page.locator("[data-location]").getByRole("listitem");
    await expect(row).toContainText("Needs setup");
    await row.getByRole("link").first().click();
    await expect(page.getByRole("alert")).toContainText("Claude Code still looks for an earlier OwnMCP on this device");
    await page.getByRole("button", { name: "Connect again" }).click();
    await expect(page.getByRole("dialog")).toHaveAccessibleName("Added to Claude Code", { timeout: 30_000 });
    expect((await settings.entry()).args).toEqual(["--client-profile", "claude-code", "--installation", engine.installation()]);
    await reread(page);
    await page.getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  test("a connect that gives Codex its access back asks first and names it", async ({ page, engine }) => {
    await engine.ask("client connect", { client: "claude-code", profile: "work" });
    await engine.ask("client connect", { client: "codex-cli", profile: "work" });
    await engine.ask("client undo", { client: "claude-code", others: true });
    const { dialog, connect, press } = await open(page);
    await connect("Claude Code").click();
    await expect(dialog).toHaveAccessibleName("Connect Claude Code and Codex?");
    expect(await endedOn(engine)).toEqual(["work"]);
    await press("Connect").click();
    await expect(dialog).toHaveAccessibleName("Added to Claude Code", { timeout: 30_000 });
    await expect(dialog.getByRole("status")).toHaveText("Codex uses the same profile, so it has its access back too.");
    expect(await endedOn(engine)).toEqual([]);
  });

  test("the question names the assistant of the profile that opens, not the one of another closed profile, and the yes opens that one alone", async ({ page, engine }) => {
    await engine.ask("client connect", { client: "claude-code" });
    await engine.ask("client connect", { client: "grok-build", profile: "claude-code" });
    await engine.ask("client connect", { client: "claude-code", profile: "work" });
    await engine.ask("client connect", { client: "codex-cli", profile: "work" });
    await engine.ask("client undo", { client: "claude-code", others: true });
    expect(await endedOn(engine)).toEqual(["claude-code", "work"]);
    const { dialog, connect, press } = await open(page);
    await connect("Claude Code").click();
    await expect(dialog).toHaveAccessibleName("Connect Claude Code and Codex?");
    await press("Connect").click();
    await expect(dialog).toHaveAccessibleName("Added to Claude Code", { timeout: 30_000 });
    expect(await endedOn(engine)).toEqual(["claude-code"]);
  });

  test("two more presses at the point of the first one, 80 and 450 ms after the question, leave the profile closed", async ({ page, engine }) => {
    await engine.ask("client connect", { client: "claude-code", profile: "work" });
    await engine.ask("client connect", { client: "codex-cli", profile: "work" });
    await engine.ask("client undo", { client: "codex-cli", others: true });
    await page.clock.install();
    const { dialog, connect, press } = await open(page);
    await expect(connect("Codex")).toBeVisible();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
    const box = await connect("Codex").boundingBox();
    if (box === null) throw new Error("The button is not on the screen.");
    const point = [box.x + box.width / 2, box.y + box.height / 2] as const;
    await page.mouse.click(...point);
    await expect
      .poll(
        async () => {
          await page.clock.runFor(10);
          return press("Connect").isVisible();
        },
        { intervals: [20], timeout: 20_000 },
      )
      .toBe(true);
    for (const gap of [80, 370]) {
      await page.clock.runFor(gap);
      await page.mouse.click(...point);
    }
    await expect(dialog).toHaveAccessibleName("Connect Codex and Claude Code?");
    await expect(press("Connect")).toBeDisabled();
    await page.clock.resume();
    await expect(press("Connect")).toBeEnabled();
    expect(await endedOn(engine)).toEqual(["work"]);
    await page.mouse.click(...point);
    await expect(dialog).toHaveAccessibleName("Added to Codex", { timeout: 30_000 });
    expect(await endedOn(engine)).toEqual([]);
  });
});
