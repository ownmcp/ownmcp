import type { Locator, Page } from "@playwright/test";
import type { RouteState } from "@ownmcp.dev/contracts/tailscale";
import { enter, release, reread, set } from "./accounts.ts";
import { alex, assistant, change, foundHere, inSettings, openDialog } from "./assistants.ts";
import { centreOf, clipboard, copiedTexts, expect, expectUncovered, holds, lowWindows, placeOf, resize, running, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";
import { address, inState, networkView, openPage, setRoute } from "./network.ts";
import { idOf, registered } from "./registrations.ts";

const routed = (shown: MockedShell["route"]["shown"]): MockedShell["route"] => ({ shown, unread: null, turned: null });

const add = `claude mcp add --transport http --scope user ownmcp ${address}`;

const stepName = "Add OwnMCP on the other computer";

const open = async (page: Page, state: RouteState, options: Parameters<typeof openDialog>[1] = {}) => {
  const shown = await openDialog(page, { route: routed(inState(state, { address })), ...options });
  await shown.setUp.click();
  return { ...shown, text: shown.dialog.locator(".selectable"), noBrowser: shown.dialog.getByRole("checkbox", { name: "That computer has no browser", exact: true }) };
};

const openStep = async (page: Page, options: Parameters<typeof openDialog>[1] = {}) => {
  const shown = await open(page, "ready", options);
  await expect(shown.dialog).toHaveAccessibleName(stepName);
  return shown;
};

const signIn = (page: Page, ...entries: ReadonlyArray<ReturnType<typeof registered>>) => page.evaluate((entries) => void (window.ownmcpShell.registrations = [...window.ownmcpShell.registrations, ...entries]), entries);

const soon = () => new Date(Date.now() + 60_000).toISOString();

const earlier = "2026-12-03T18:12:00.000Z";

const reads = (page: Page) => page.evaluate(() => window.ownmcpShell.requests.filter((sent) => sent === "client list").length);

test.describe("the list On another computer", () => {
  test("offers Claude Code under the assistants of this device, whatever the state of the network", async ({ page }) => {
    const { dialog, elsewhere, setUp } = await openDialog(page, { route: routed(inState("off")) });
    await expect(elsewhere.getByRole("listitem")).toHaveText(["Claude CodeOver your private networkSet up"]);
    await expect(dialog.getByRole("heading", { level: 3 })).toHaveText(["Found on this device", "On another computer"]);
    for (const state of ["ready", "withdrawal_unverified", "starting"] as const) {
      await setRoute(page, { shown: inState(state) });
      await settle(page);
      await expect(setUp).toBeEnabled();
    }
  });

  test("says that this version does not offer it, without a button", async ({ page }) => {
    const { elsewhere } = await openDialog(page, { route: routed(inState("unmeasured")) });
    await expect(elsewhere.getByRole("listitem")).toHaveText(["Claude CodeThis version of OwnMCP does not offer this on this system yet"]);
    await expect(elsewhere.getByRole("button")).toHaveCount(0);
  });

  test("is there when OwnMCP found no assistant on this device", async ({ page }) => {
    const { dialog, setUp } = await openDialog(page, { found: [], route: routed(inState("ready")) });
    await expect(dialog.getByRole("status")).toHaveText("OwnMCP did not find an assistant in the usual places.");
    await expect(setUp).toBeVisible();
  });

  test("lets the assistants of this device show while the state of the network is still on its way", async ({ page }) => {
    const { connect, elsewhere } = await openDialog(page, { found: foundHere("codex-cli"), holding: ["tailscale show"], route: routed(inState("ready")) });
    await expect(connect("Codex")).toBeEnabled();
    await change(page, { found: foundHere("claude-code", "codex-cli") });
    await expect(connect("Claude Code")).toBeEnabled();
    await expect(elsewhere).toHaveCount(0);
    await release(page, "tailscale show");
    await expect(elsewhere).toBeVisible();
  });

  test("names why the state of the network did not load, and keeps the assistants of this device", async ({ page }) => {
    const { dialog, connect, elsewhere } = await openDialog(page, { route: { ...routed(inState("ready")), unread: { _tag: "OutcomeUnknown" } } });
    await expect(dialog.getByRole("alert")).toContainText("The state of your private network did not load.");
    await expect(connect("Claude Code")).toBeEnabled();
    await expect(elsewhere).toHaveCount(0);
    await setRoute(page, { unread: null });
    await expect(elsewhere).toBeVisible();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
  });
});

test.describe("the step for the other computer", () => {
  test("opens with the keyboard, shows both commands on request and copies them", async ({ page }) => {
    const { dialog, setUp, press, opener } = await openDialog(page, { route: routed(inState("ready")) });
    await clipboard(page, true);
    await setUp.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveAccessibleName(stepName);
    await expect(dialog).toHaveAccessibleDescription("That computer has to be signed in to Tailscale as you. Copy the text, paste it into a terminal there and press Enter. OwnMCP notices when you are done.");
    await expect(dialog).toBeFocused();
    await expect(dialog.getByText(address)).toHaveCount(0);
    await dialog.getByRole("button", { name: "Show the text", expanded: false }).click();
    await expect(dialog.getByRole("button", { name: "Hide the text", expanded: true })).toBeFocused();
    await expect(dialog.locator(".selectable")).toHaveText(`${add}\nclaude mcp login ownmcp`, { useInnerText: true });
    await press("Copy").click();
    await expect(dialog.getByRole("status")).toHaveText("Copied");
    expect(await copiedTexts(page)).toEqual([`${add}\nclaude mcp login ownmcp`]);
    await press("Cancel").click();
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
    await opener.click();
    await expect(dialog).toHaveAccessibleName("Connect an assistant");
  });

  test("for a computer without a browser changes the text, says what follows and takes back Copied", async ({ page }) => {
    const { dialog, noBrowser, press, text } = await openStep(page);
    await clipboard(page, true);
    await press("Copy").click();
    await expect(dialog.getByRole("status")).toHaveText("Copied");
    await expect(noBrowser).not.toBeChecked();
    await expect(noBrowser).toHaveAccessibleDescription("");
    await noBrowser.focus();
    await page.keyboard.press("Space");
    await expect(noBrowser).toBeChecked();
    await expect(noBrowser).toHaveAccessibleDescription("Claude Code then shows a link. Open it on another computer that is signed in to Tailscale as you, and follow what the terminal says.");
    await expect(dialog.getByRole("status")).toHaveText("");
    await dialog.getByRole("button", { name: "Show the text" }).click();
    await expect(text).toHaveText(`${add}\nclaude mcp login ownmcp --no-browser`, { useInnerText: true });
    await press("Copy").click();
    await expect.poll(() => copiedTexts(page)).toEqual([`${add}\nclaude mcp login ownmcp`, `${add}\nclaude mcp login ownmcp --no-browser`]);
    await dialog.getByText("That computer has no browser", { exact: true }).click();
    await expect(text).toHaveText(`${add}\nclaude mcp login ownmcp`, { useInnerText: true });
  });

  test("shows the text when the copy did not work", async ({ page }) => {
    const { dialog, press, text } = await openStep(page);
    await clipboard(page, false);
    await press("Copy").click();
    await expect(dialog.getByRole("status")).toHaveText("Copying did not work. Select the text and copy it yourself.");
    await expect(text).toContainText(address);
  });

  const off = ["Turn on your private network first", "Claude Code on another computer reaches this device over your private network. That is off right now."] as const;

  const notReady = (title: string) => ["Your private network is not ready", `${title}. The next step is on the page Private network.`] as const;

  const states: ReadonlyArray<readonly [RouteState, readonly [string, string]]> = [
    ["off", off],
    ["stopping", off],
    ["off_unsaved", off],
    ["starting", ["Your private network is starting", "The first start can take more than a minute. This step goes on by itself."]],
    ["withdrawal_unverified", notReady("Tailscale may still send to OwnMCP")],
    ["not_running", notReady("Tailscale is not running")],
  ];

  for (const [state, [title, about]] of states) {
    test(`offers no address while the state is ${state}, and leads to the page Private network`, async ({ page }) => {
      const { dialog, press, noBrowser } = await open(page, state);
      await expect(dialog).toHaveAccessibleName(title);
      await expect(dialog).toHaveAccessibleDescription(about);
      await expect(dialog).not.toContainText(address);
      await expect(dialog.getByRole("button", { name: "Show the text" })).toHaveCount(0);
      await expect(press("Copy")).toHaveCount(0);
      await expect(noBrowser).toHaveCount(0);
      await dialog.getByRole("link", { name: "Open Private network", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings/private-network");
      await expect(page.getByRole("heading", { level: 1, name: "Private network" })).toBeFocused();
    });
  }

  test("goes on by itself once the network is ready, and takes the open text away once it is not", async ({ page }) => {
    const { dialog, press, text } = await open(page, "starting");
    const spoken = dialog.locator("[aria-live=polite]");
    await expect(spoken).toContainText("Your private network is starting");
    await setRoute(page, { shown: inState("ready") });
    await expect(spoken).toContainText(stepName);
    await dialog.getByRole("button", { name: "Show the text" }).click();
    await expect(text).toContainText(address);
    await press("Copy").focus();
    await setRoute(page, { shown: inState("withdrawal_unverified", { address }) });
    await expect(spoken).toContainText("Your private network is not ready");
    await expect(dialog).not.toContainText(address);
    await expect(press("Copy")).toHaveCount(0);
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  });

  test("says beside the text that the engine is stopped, and that a locked list hides the sign-in", async ({ page }) => {
    const { dialog } = await openStep(page);
    await change(page, { registrationsUnread: "locked" });
    await expect(dialog.getByRole("status").filter({ hasText: "locked" })).toHaveText("The assistants on your private network are locked. Unlock the keyring of this device. OwnMCP tries again by itself.");
    await enter(page, "stopped");
    await expect(dialog.getByRole("alert")).toHaveText("The engine is stopped, so this page may be out of date and changes do not work. Open Settings to restart the engine.");
    await expect(dialog.getByRole("status").filter({ hasText: /\S/u })).toHaveCount(0);
    await change(page, { registrationsUnread: null });
    await running(page);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await expect(dialog.getByRole("status").filter({ hasText: /\S/u })).toHaveCount(0);
  });

  test("fits a window of 390 px with a long address and a long name", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 720 });
    const { dialog, noBrowser } = await openStep(page, { route: routed(inState("ready", { address: `https://${"studio-with-a-long-name".repeat(3)}.tail7f3k.ts.net/mcp` })) });
    const cut = async () => {
      await settle(page);
      return dialog.evaluate((element) => {
        const edge = element.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(element).paddingRight) + 1;
        return [...element.querySelectorAll("p, h2, label, a, button:not([data-slot=dialog-close], [role=checkbox])")].filter((part) => part.scrollWidth > part.clientWidth + 1 || part.getBoundingClientRect().right > edge).map((part) => part.textContent);
      });
    };
    await dialog.getByRole("button", { name: "Show the text" }).click();
    await noBrowser.click();
    await expect(dialog).toBeInViewport({ ratio: 1 });
    expect(await cut()).toEqual([]);
    await signIn(page, registered("long", "averylongname".repeat(8), { signedInAt: soon() }));
    await expect(dialog).toHaveAccessibleName(/signed in$/u);
    expect(await cut()).toEqual([]);
  });
});

test.describe("the sign-in from the other computer", () => {
  const done = "“Claude Code (ownmcp)” signed in";

  const here = registered("one", "Claude Code (ownmcp)", { signedInAt: earlier });

  const again = (page: Page) => page.evaluate((signedInAt) => void (window.ownmcpShell.registrations = window.ownmcpShell.registrations.map((entry) => ({ ...entry, signedInAt }))), soon());

  test("shows by itself with what the assistant can use, and leads to its page", async ({ page }) => {
    const { dialog, press } = await openStep(page, { registrations: [registered("old", "Codex", { signedInAt: earlier })] });
    await expect.poll(() => reads(page)).toBeGreaterThan(2);
    await expect(dialog).toHaveAccessibleName(stepName);
    await signIn(page, registered("new", "Claude Code (ownmcp)", { signedInAt: soon() }));
    await expect(dialog).toHaveAccessibleName(done);
    await expect(dialog.locator("[aria-live=polite]")).toContainText(done);
    await expect(dialog).toHaveAccessibleDescription("Now ask it something about your LinkedIn account.");
    await expect(dialog).toContainText("It can use");
    await expect(dialog.getByRole("img", { name: "LinkedIn", exact: true })).toBeVisible();
    await expect(dialog.locator("bdi")).toHaveText("Claude Code (ownmcp)");
    await expect(dialog).not.toContainText(address);
    await expect(press("Done")).toBeVisible();
    await dialog.getByRole("link", { name: "Change", exact: true }).click();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", `/assistants/${idOf("new")}`);
    await expect(dialog).toHaveCount(0);
  });

  test("shows for an assistant that was here before and signed in again, and the next dialog starts anew", async ({ page }) => {
    const { dialog, press, opener, setUp } = await openStep(page, { registrations: [here] });
    await again(page);
    await expect(dialog).toHaveAccessibleName(done);
    await press("Done").click();
    await expect(dialog).toHaveCount(0);
    await page.evaluate((signedInAt) => void (window.ownmcpShell.registrations = window.ownmcpShell.registrations.map((entry) => ({ ...entry, signedInAt }))), earlier);
    await opener.click();
    await expect(dialog).toHaveAccessibleName("Connect an assistant");
    await expect(setUp).toBeEnabled();
    await setUp.click();
    await expect(dialog).toHaveAccessibleName(stepName);
  });

  test("names the last of several", async ({ page }) => {
    const { dialog } = await openStep(page);
    await signIn(page, registered("a", "Codex", { signedInAt: new Date(Date.now() + 30_000).toISOString() }), registered("b", "Claude Code (ownmcp)", { signedInAt: soon() }), registered("c", "Mail helper", { signedInAt: new Date(Date.now() + 40_000).toISOString() }));
    await expect(dialog).toHaveAccessibleName(done);
  });

  test("still shows when the network went away in the same moment", async ({ page }) => {
    const { dialog } = await openStep(page);
    await setRoute(page, { shown: inState("not_running") });
    await expect(dialog).toHaveAccessibleName("Your private network is not ready");
    await signIn(page, registered("new", "Claude Code (ownmcp)", { signedInAt: soon() }));
    await expect(dialog).toHaveAccessibleName(done);
  });

  test("asks for an account when there is none", async ({ page }) => {
    const { dialog } = await openStep(page, { accounts: [] });
    await signIn(page, registered("new", "Claude Code (ownmcp)", { signedInAt: soon() }));
    await expect(dialog).toHaveAccessibleName(done);
    await expect(dialog).toHaveAccessibleDescription("Connect an account next, so that it has something to work with.");
    await expect(dialog).not.toContainText("It can use");
  });

  test("says when the assistant can use none of the accounts", async ({ page }) => {
    const { issuer, clientId } = registered("one", "");
    const { dialog } = await openStep(page, { registrations: [here], accounts: alex, grants: { [clientId]: { principal: { entry: "tailscale", issuer, clientId }, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [] } } });
    await again(page);
    await expect(dialog).toHaveAccessibleName(done);
    await expect(dialog).toContainText("It cannot use any account yet.");
    await expect(dialog.getByRole("link", { name: "Choose accounts" })).toHaveAttribute("href", `/assistants/${clientId}`);
  });
});

test.describe("Cancel in the step for the other computer", () => {
  const fromNetwork = async (page: Page, after: RouteState) => {
    await openPage(page, "/settings/private-network", { shown: inState("ready") });
    const row = networkView(page).setUp.getByRole("button");
    await expect(row).toBeVisible();
    await set(page, { holding: ["tailscale show"] });
    await setRoute(page, { shown: inState(after) });
    await row.press("Enter");
    await expect(page.getByRole("dialog")).toHaveAccessibleName(stepName);
    return () => release(page, "tailscale show");
  };

  const fromAssistants = async (page: Page, after: RouteState) => {
    const { dialog } = await open(page, "starting");
    await expect(dialog).toHaveAccessibleName("Your private network is starting");
    return () => setRoute(page, { shown: inState(after) });
  };

  for (const [change, start, after, name] of [
    ["the address arrives", fromNetwork, "ready", "Copy"],
    ["the network turns out to be off", fromNetwork, "off", "Open Private network"],
    ["the network becomes ready", fromAssistants, "ready", "Copy"],
  ] as const) {
    const opened = async (page: Page) => {
      const arrive = await start(page, after);
      await clipboard(page, true);
      const dialog = page.getByRole("dialog");
      const footer = dialog.locator("[data-slot=dialog-footer]");
      const cancel = footer.getByRole("button", { name: "Cancel", exact: true });
      const main = page.locator("[data-location]");
      const from = await main.getAttribute("data-location");
      await expect(footer.getByText(name, { exact: true })).toHaveCount(0);
      await settle(page);
      return {
        cancel,
        arrive: async () => {
          await arrive();
          await expect(footer.getByText(name, { exact: true })).toBeVisible();
          await settle(page);
        },
        cancelled: () => expect.poll(async () => ({ open: await dialog.count(), copied: await copiedTexts(page), at: await main.getAttribute("data-location") })).toEqual({ open: 0, copied: [], at: from }),
      };
    };

    for (const [key, hold] of holds) {
      test(`closes it when a person holds ${key} on it while ${change}`, async ({ page }) => {
        const { cancel, arrive, cancelled } = await opened(page);
        const letGo = await hold(page, cancel);
        await arrive();
        await letGo();
        await cancelled();
      });
    }

    test(`closes it with a click where it was when ${change}`, async ({ page }) => {
      const { cancel, arrive, cancelled } = await opened(page);
      const place = await centreOf(cancel);
      await arrive();
      await page.mouse.click(...place);
      await cancelled();
    });
  }
});

for (const [name, size] of lowWindows)
  test.describe(`the step for the other computer in a window of ${name}`, () => {
    const long = inState("ready", { address: `https://${"studio-with-a-long-name".repeat(3)}.tail7f3k.ts.net/mcp` });

    const buttons = (dialog: Locator) => {
      const footer = dialog.locator("[data-slot=dialog-footer]");
      return { cancel: footer.getByRole("button", { name: "Cancel", exact: true }), copy: footer.getByRole("button", { name: "Copy", exact: true }), network: footer.getByRole("link", { name: "Open Private network", exact: true }) };
    };

    test("keeps both buttons in place while the text above them scrolls", async ({ page }) => {
      const { dialog, noBrowser } = await openStep(page, { route: routed(long) });
      const { cancel, copy } = buttons(dialog);
      await resize(page, size);
      const places = async () => [await placeOf(cancel), await placeOf(copy)];
      const before = await places();
      const seen = async () => {
        await settle(page);
        await expect(dialog).toBeInViewport({ ratio: 1 });
        expect(await places()).toEqual(before);
        await expectUncovered(cancel);
        await expectUncovered(copy);
      };
      await seen();
      await dialog.getByRole("button", { name: "Show the text" }).press("Enter");
      await noBrowser.press("Space");
      await expect(noBrowser).toBeChecked();
      await seen();
      const area = dialog.locator("[data-slot=scroll-area-viewport]").first();
      expect(await area.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
      for (const top of [100_000, 0]) {
        await area.evaluate((element, top) => void (element.scrollTop = top), top);
        await seen();
      }
      const help = dialog.locator("#no-browser-help");
      for (const edge of ["start", "end"] as const)
        expect(
          await help.evaluate((element, edge) => {
            element.scrollIntoView({ block: edge });
            const { left, top, bottom } = element.getBoundingClientRect();
            return element.contains(document.elementFromPoint(left + 4, edge === "start" ? top + 4 : bottom - 4));
          }, edge),
        ).toBe(true);
    });

    test("brings each control into view when a person reaches it with the Tab key", async ({ page }) => {
      const { dialog, noBrowser } = await openStep(page, { route: routed(long) });
      await resize(page, size);
      await dialog.getByRole("button", { name: "Show the text" }).press("Enter");
      await noBrowser.press("Space");
      await settle(page);
      const tab = test.info().project.name.startsWith("webkit") ? "Alt+Tab" : "Tab";
      for (const key of [tab, tab.replace("Tab", "Shift+Tab")]) {
        const reached = new Set<string>();
        for (let step = 0; step < 9; step++) {
          await page.keyboard.press(key);
          const focused = dialog.locator(":focus");
          await expect(focused).toHaveCount(1);
          if ((await focused.getAttribute("data-slot")) === "scroll-area-viewport") continue;
          await expectUncovered(focused);
          reached.add(await focused.evaluate((element) => element.getAttribute("aria-label") ?? (element.id === "" ? (element.textContent ?? "") : element.id)));
        }
        expect([...reached].sort()).toEqual(["Cancel", "Close", "Copy", "Hide the text", "no-browser"]);
      }
    });

    for (const [change, after, main] of [
      ["the address arrives", long, "copy"],
      ["the network turns out to be off", inState("off"), "network"],
    ] as const)
      test(`closes with a click on Cancel where it was when ${change}`, async ({ page }) => {
        const { dialog } = await open(page, "starting");
        await clipboard(page, true);
        await resize(page, size);
        const { cancel, [main]: arrived } = buttons(dialog);
        const place = await centreOf(cancel);
        const before = await placeOf(cancel);
        await setRoute(page, { shown: after });
        await expect(arrived).toBeVisible();
        await settle(page);
        expect(await placeOf(cancel)).toEqual(before);
        await expect(dialog).toBeInViewport({ ratio: 1 });
        await expectUncovered(cancel);
        await expectUncovered(arrived);
        await page.mouse.click(...place);
        await expect(dialog).toHaveCount(0);
        expect(await copiedTexts(page)).toEqual([]);
      });
  });

test.describe("from the page Private network", () => {
  const openRow = async (page: Page, route: MockedShell["route"]["shown"]) => {
    await openPage(page, "/settings/private-network", { shown: route });
    const { setUp } = networkView(page);
    return { row: setUp.getByRole("button", { name: "Claude Code Add the address on the other computer", exact: true }), dialog: page.getByRole("dialog"), setUp };
  };

  test("the row opens the step at once, and focus returns to the row", async ({ page }) => {
    const { row, dialog } = await openRow(page, inState("ready"));
    await expect(row).toHaveAttribute("aria-haspopup", "dialog");
    await row.press("Enter");
    await expect(dialog).toHaveAccessibleName(stepName);
    await dialog.getByRole("button", { name: "Show the text" }).click();
    await expect(dialog.locator(".selectable")).toContainText(add);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(row).toBeFocused();
  });

  test("the dialog only closes when its button leads to the page that is open", async ({ page }) => {
    const { row, dialog, setUp } = await openRow(page, inState("ready"));
    await row.click();
    await expect(dialog).toHaveAccessibleName(stepName);
    await setRoute(page, { shown: inState("not_running") });
    await expect(setUp).toContainText("Possible once the address is ready");
    await dialog.getByRole("link", { name: "Open Private network" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1, name: "Private network" })).toBeFocused();
  });

  test("the row Connected counts the new assistant once the dialog is closed", async ({ page }) => {
    const { row, dialog } = await openRow(page, inState("ready"));
    const { connected } = networkView(page);
    await expect(connected).toContainText("None yet");
    await row.click();
    await expect(dialog).toHaveAccessibleName(stepName);
    await signIn(page, registered("new", "Claude Code (ownmcp)", { signedInAt: soon() }));
    await expect(dialog).toHaveAccessibleName(/signed in$/u);
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(connected.getByRole("link", { name: "Assistants on your private network 1", exact: true })).toBeVisible();
  });

  test("a connect of this device that ends behind the step waits for the next dialog", async ({ page }) => {
    const { dialog, connect } = await openDialog(page, { found: foundHere("claude-code"), holding: ["client connect"], connects: { state: "applied", receipt: "1", destination: "/home/alex/.claude.json", readiness: "unverified", next: "" }, route: routed(inState("ready")) });
    await connect("Claude Code").click();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await page.getByRole("link", { name: "Private network Ready" }).click();
    await networkView(page).setUp.getByRole("button").click();
    await expect(dialog).toHaveAccessibleName(stepName);
    await page.evaluate(({ profiles, setup }) => void Object.assign(window.ownmcpShell, { profiles, setup }), { profiles: [assistant("claude-code")], setup: [inSettings("claude-code")] });
    await page.evaluate(() => window.ownmcpShell.release());
    await settle(page);
    await expect(dialog).toHaveAccessibleName(stepName);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await page.getByRole("link", { name: "Assistants", exact: true }).click();
    await page.getByRole("button", { name: "Connect assistant", exact: true }).click();
    await expect(dialog).toHaveAccessibleName("Added to Claude Code");
    await reread(page);
  });
});
