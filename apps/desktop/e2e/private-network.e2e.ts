import type { Page } from "@playwright/test";
import { nextStepsOn, type RouteState, stepCommands } from "@ownmcp.dev/contracts/tailscale";
import { enter, heldReplies, release, set } from "./accounts.ts";
import { clipboard, copiedTexts, expect, resize, running, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";
import { address, inState, networkView, observed, openPage, routeTurns, setRoute } from "./network.ts";
import { registered } from "./registrations.ts";

const place = "Shows up here when it is ready";

const open = async (page: Page, route: Partial<MockedShell["route"]>) => {
  await openPage(page, "/settings/private-network", route);
  const view = networkView(page);
  await expect(view.toggle).toBeVisible();
  return view;
};

const texts = nextStepsOn("linux");

const downloads = "https://tailscale.com/download";
const machines = "https://login.tailscale.com/admin/machines";
const dns = "https://login.tailscale.com/admin/dns";

const copyCommand = "Copy the command";

const reach = "While this is on, anyone with a user account on this device can also reach your connected accounts.";

type Shown = { readonly state: RouteState; readonly title: string; readonly text?: string; readonly on: boolean; readonly buttons?: readonly string[] };

const states: readonly Shown[] = [
  { state: "off", title: "Off", text: "Assistants on your other computers cannot reach this device.", on: false },
  { state: "ready", title: "Ready", text: "This device is studio in your Tailscale network.", on: true, buttons: ["Copy the address"] },
  { state: "unmeasured", title: "Not available on this system yet", on: false },
  { state: "starting", title: "Starting", on: true },
  { state: "stopping", title: "Turning off", on: false },
  { state: "off_unsaved", title: "Off, but not saved yet", on: false },
  { state: "not_installed", title: "Tailscale is not installed", on: true, buttons: ["Copy link"] },
  { state: "not_running", title: "Tailscale is not running", on: true },
  { state: "signed_out", title: "Tailscale is signed out", on: true },
  { state: "needs_approval", title: "Tailscale waits for an approval", on: true, buttons: ["Copy link"] },
  { state: "tagged", title: "Tailscale does not know whose device this is", on: true },
  { state: "incomplete", title: "Tailscale is not ready yet", on: true },
  { state: "https_off", title: "HTTPS is off in Tailscale", on: true, buttons: ["Copy link"] },
  { state: "port_taken", title: "Something else uses this address", on: true, buttons: [copyCommand] },
  { state: "funnel_on", title: "The internet could reach this address", on: true },
  { state: "sign_ins_pending", title: "OwnMCP has to end the old sign-ins first", on: true, buttons: [copyCommand] },
  { state: "sign_ins_unavailable", title: "The list of assistants is locked", on: true, buttons: [copyCommand] },
  { state: "unreachable", title: "The address does not answer", on: true, buttons: ["Copy link"] },
  { state: "connection_unavailable", title: "Tailscale does not answer", on: true },
  { state: "no_permission", title: "Your user may not change Tailscale", text: "Run this command once in a terminal, then select “Try again”.", on: true, buttons: [copyCommand, "Try again"] },
  { state: "withdrawal_unverified", title: "Tailscale may still send to OwnMCP", text: "Restart Tailscale on this device, then select “Check again”. If Tailscale is no longer installed, you can leave this as it is.", on: false, buttons: ["Check again"] },
];

const calm: ReadonlySet<RouteState> = new Set(["off", "ready", "unmeasured", "starting", "stopping"]);

test.describe("the page Private network shows", () => {
  for (const { state, title, text = texts[state] ?? "", on, buttons = [] } of states) {
    test(`${state} with its title, its text, the switch and what a person can do`, async ({ page }) => {
      const view = await open(page, { shown: inState(state, { address }) });
      await expect(view.state).toHaveText(`${title}${text}`);
      await expect(view.toggle).toHaveAttribute("aria-checked", `${on}`);
      await expect(view.toggle).toHaveAccessibleDescription(`${reach} ${title} ${text}`);
      await expect(view.panel.getByText(reach)).toBeVisible();
      expect(await view.buttons.evaluateAll((all) => all.map((button) => button.getAttribute("aria-label") ?? button.textContent))).toEqual(buttons);
      await expect(view.panel.locator("code")).toHaveText(stepCommands[state] === undefined ? [] : [stepCommands[state]]);
      await expect(view.panel.getByText(address)).toHaveCount(state === "ready" ? 1 : 0);
      await expect(view.panel.getByText(place)).toHaveCount(state === "ready" ? 0 : 1);
      await expect(view.state.locator("[aria-hidden=true]")).toHaveCount(calm.has(state) ? 0 : 1);
      if (state === "unmeasured") await expect(view.toggle).toBeDisabled();
      else await expect(view.toggle).toBeEnabled();
    });
  }

  test("a withdrawal that is open while the switch is on without a button, because OwnMCP goes on by itself", async ({ page }) => {
    const { state, buttons } = await open(page, { shown: inState("withdrawal_unverified", { on: true }) });
    await expect(state).toHaveText("Tailscale may still send to OwnMCPRestart Tailscale on this device. OwnMCP goes on by itself.");
    await expect(buttons).toHaveCount(0);
  });

  test("a new state within seconds, and takes the address away once the state leaves ready", async ({ page }) => {
    const { state, panel } = await open(page, { shown: inState("starting") });
    await expect(panel.getByText(place)).toBeVisible();
    await setRoute(page, { shown: inState("ready") });
    await expect(panel.getByText(address)).toBeVisible();
    await setRoute(page, { shown: inState("not_running", { address }) });
    await expect(state).toContainText("Tailscale is not running");
    await expect(panel.getByText(address)).toHaveCount(0);
  });

  test("everything within a narrow window, also a long address", async ({ page }) => {
    await page.setViewportSize({ width: 480, height: 720 });
    const { panel } = await open(page, { shown: inState("ready", { address: `https://${"studio-with-a-long-name".repeat(3)}.tail7f3k.ts.net/mcp` }) });
    await resize(page, { width: 360, height: 720 });
    const beyond = await panel.locator("*").evaluateAll((all) => all.filter((element) => element.checkVisibility() && element.getBoundingClientRect().right > innerWidth).length);
    expect(beyond).toBe(0);
    await expect(panel.getByRole("button", { name: "Copy the address" })).toBeInViewport({ ratio: 1 });
  });

  test("that the engine starts, that it stopped, and what is known beside the failure", async ({ page }) => {
    await page.goto("/settings/private-network");
    await setRoute(page, { shown: inState("ready") });
    const { panel, alert, toggle } = networkView(page);
    await expect(panel.getByText("Starting OwnMCP", { exact: true })).toBeVisible();
    await enter(page, "stopped");
    await expect(alert).toHaveText("This page cannot load while the engine is stopped. Open Settings to restart it.");
    await expect(toggle).toHaveCount(0);
    await running(page);
    await expect(toggle).toBeVisible();
    await expect(alert).toHaveCount(0);
    await enter(page, "stopped");
    await expect(alert).toHaveText("The engine is stopped, so this page may be out of date and changes do not work. Open Settings to restart the engine.");
    await expect(toggle).toHaveAttribute("aria-readonly", "true");
  });

  test("why its state did not load, and recovers by itself", async ({ page }) => {
    await openPage(page, "/settings/private-network", { unread: { _tag: "OutcomeUnknown" } });
    const { alert, toggle } = networkView(page);
    await expect(alert).toHaveText("The state of your private network did not load. OwnMCP got no answer. This page loads again by itself. Quit and reopen OwnMCP if this keeps happening.");
    await setRoute(page, { unread: null });
    await expect(toggle).toBeVisible();
    await expect(alert).toHaveCount(0);
  });

  test.describe("on Windows", () => {
    test.use({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)" });

    for (const [state, title] of [
      ["sign_ins_pending", "OwnMCP has to end the old sign-ins first"],
      ["sign_ins_unavailable", "OwnMCP cannot open the list of assistants"],
    ] as const) {
      test(`${state} without asking for an unlock`, async ({ page }) => {
        const { state: line, panel } = await open(page, { shown: inState(state, { system: "win32" }) });
        await expect(line).toHaveText(`${title}${nextStepsOn("win32")[state]}`);
        await expect(panel.getByText(/lock/iu)).toHaveCount(0);
      });
    }
  });
});

test.describe("the switch", () => {
  test("stays focused at its new place without a second call until the answer is there, both ways", async ({ page }) => {
    const { toggle, state } = await open(page, { shown: inState("off"), turned: inState("starting") });
    await set(page, { holding: ["tailscale route"] });
    await toggle.focus();
    await toggle.press("Space");
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect(toggle).toHaveAttribute("aria-readonly", "true");
    await expect(state).toContainText("Assistants on your other computers cannot reach this device.");
    await toggle.press("Space");
    await release(page);
    await expect(state).toContainText("Starting");
    await expect(toggle).not.toHaveAttribute("aria-readonly");
    await expect(toggle).toBeFocused();
    expect(await routeTurns(page)).toEqual([{ on: true }]);
    await setRoute(page, { turned: inState("off_unsaved") });
    await toggle.click();
    await expect(state).toContainText("Off, but not saved yet");
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(await routeTurns(page)).toEqual([{ on: true }, { on: false }]);
  });

  test("keeps the answer to a press when an older read comes in after it", async ({ page }) => {
    const { toggle, state } = await open(page, { shown: inState("off"), turned: inState("starting") });
    await set(page, { holding: ["tailscale show"] });
    await expect.poll(() => heldReplies(page)).toBeGreaterThan(0);
    await toggle.click();
    await expect(state).toContainText("Starting");
    await release(page);
    await set(page, { holding: ["tailscale show"] });
    await settle(page);
    await expect(state).toContainText("Starting");
    await expect(toggle).toHaveAttribute("aria-checked", "true");
  });

  test("goes back when OwnMCP could not save it and says why until the next press", async ({ page }) => {
    const { toggle, state, alert } = await open(page, { shown: inState("off"), turned: { refused: { _tag: "NotSaved" } } });
    await toggle.click();
    await expect(alert).toHaveText("Turning on Tailscale HTTPS did not finish. Nothing changed. Check if another program, such as a virus scanner, has OwnMCP's files open. Select the switch to try again.");
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(toggle).toBeFocused();
    await expect(state).toHaveText("OffAssistants on your other computers cannot reach this device.");
    await setRoute(page, { turned: inState("starting") });
    await toggle.click();
    await expect(state).toContainText("Starting");
    await expect(alert).toHaveCount(0);
  });

  test("names the direction that failed, and drops the failure once the state moves", async ({ page }) => {
    const { toggle, alert } = await open(page, { shown: inState("ready"), turned: { refused: { _tag: "OutcomeUnknown" } } });
    await toggle.click();
    await expect(alert).toHaveText("Turning off Tailscale HTTPS did not finish. OwnMCP got no answer. Select the switch to try again. Quit and reopen OwnMCP if this keeps happening.");
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await setRoute(page, { shown: inState("off") });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(alert).toHaveCount(0);
  });
});

for (const { label, state, on, next } of [
  { label: "Try again", state: "no_permission", on: true, next: "starting" },
  { label: "Check again", state: "withdrawal_unverified", on: false, next: "off" },
] as const) {
  test.describe(label, () => {
    test("stays focused while it runs and says when the state is still the same", async ({ page }) => {
      const { button, state: line, toggle } = await open(page, { shown: inState(state) });
      const again = button(label);
      await set(page, { holding: ["tailscale route"] });
      await again.click();
      await expect(again).toHaveAttribute("aria-disabled", "true");
      await expect(again).toHaveText(label);
      await expect(toggle).toHaveAttribute("aria-checked", `${on}`);
      await again.dispatchEvent("click");
      await release(page);
      await expect(line).toHaveText(/Checked at \d\d:\d\d, still the same\.$/u);
      await expect(again).toBeEnabled();
      await expect(again).toBeFocused();
      expect(await routeTurns(page)).toEqual([{ on }]);
      await setRoute(page, { shown: inState(next) });
      await expect(again).toHaveCount(0);
      await expect(line).not.toContainText("still the same");
    });

    test("moves focus to the state when it takes the button away", async ({ page }) => {
      const { button, state: line, panel } = await open(page, { shown: inState(state), turned: inState(next) });
      await button(label).click();
      await expect(button(label)).toHaveCount(0);
      await expect(line).not.toContainText("still the same");
      await expect(panel.locator(":focus")).toContainText(next === "off" ? "Off" : "Starting");
    });

    test("names itself when it did not finish", async ({ page }) => {
      const { button, alert } = await open(page, { shown: inState(state), turned: { refused: { _tag: "OutcomeUnknown" } } });
      await button(label).click();
      await expect(alert).toHaveText(`Turning ${on ? "on" : "off"} Tailscale HTTPS did not finish. OwnMCP got no answer. Select “${label}” once more. Quit and reopen OwnMCP if this keeps happening.`);
    });
  });
}

test.describe("copying", () => {
  for (const [state, link] of [
    ["not_installed", downloads],
    ["needs_approval", machines],
    ["https_off", dns],
    ["unreachable", dns],
  ] as const) {
    test(`the link of ${state} says where to paste it`, async ({ page }) => {
      const { button, panel } = await open(page, { shown: inState(state) });
      await clipboard(page, true);
      await button("Copy link").click();
      await expect(button("Copied")).toBeFocused();
      await expect(panel.getByRole("status").filter({ hasText: "Paste the link" })).toHaveText("Paste the link in your browser.");
      expect(await copiedTexts(page)).toEqual([link]);
    });

    test(`the link of ${state} names its address when it fails`, async ({ page }) => {
      const { button, panel } = await open(page, { shown: inState(state) });
      await clipboard(page, false);
      await button("Copy link").click();
      await expect(panel.getByRole("status").filter({ hasText: "Copying did not work" })).toHaveText(`Copying did not work. Type ${link.replace("https://", "")} in your browser.`);
      await expect(button("Copy link")).toBeVisible();
    });
  }

  for (const { name, state, copied } of [
    { name: "Copy the address", state: "ready", copied: address },
    { name: copyCommand, state: "no_permission", copied: "sudo tailscale set --operator=$USER" },
  ] as const) {
    test(`${name} copies it and says so, or asks to select it`, async ({ page }) => {
      const { button, panel } = await open(page, { shown: inState(state) });
      await clipboard(page, true);
      const icon = await button(name).innerHTML();
      await button(name).click();
      await expect(panel.getByRole("status").filter({ hasText: /^Copied$/u })).toHaveCount(1);
      expect(await copiedTexts(page)).toEqual([copied]);
      expect(await button(name).innerHTML()).not.toBe(icon);
      await clipboard(page, false);
      await button(name).click();
      await expect(panel.getByRole("status").filter({ hasText: "Copying" })).toHaveText("Copying did not work. Select the text and copy it yourself.");
      expect(await button(name).innerHTML()).toBe(icon);
    });
  }

  test("ends with the state it belongs to, and focus goes to the new state", async ({ page }) => {
    const { button, panel, state } = await open(page, { shown: inState("https_off") });
    await clipboard(page, true);
    await button("Copy link").click();
    await expect(button("Copied")).toBeVisible();
    await setRoute(page, { shown: inState("needs_approval") });
    await expect(state).toContainText("Tailscale waits for an approval");
    await expect(button("Copy link")).toBeFocused();
    await expect(panel.getByText("Paste the link in your browser.")).toHaveCount(0);
    await button("Copy link").click();
    await expect(button("Copied")).toBeVisible();
    await setRoute(page, { shown: inState("starting") });
    await expect(state).toContainText("Starting");
    await expect(panel.getByText("Paste the link in your browser.")).toHaveCount(0);
    await expect(panel.locator(":focus")).toContainText("Starting");
  });
});

test.describe("the page Connection details", () => {
  test.use({ timezoneId: "UTC" });

  const details = async (page: Page, shown: MockedShell["route"]["shown"]) => {
    await page.clock.setFixedTime(new Date("2026-12-28T15:00:00.000Z"));
    await openPage(page, "/settings/connection-details", { shown });
    await expect(page.getByText("The last attempt on your private network.", { exact: true })).toBeVisible();
    return page.locator("dl").evaluateAll((lists) => lists.map((list) => [...list.querySelectorAll("dt, dd")].map((part) => part.textContent)));
  };

  const unknown = ["This network", "OwnMCP cannot tell whether it asks for a sign-in page first", "Unknown"];

  for (const { name, observation, facts } of [
    { name: "an attempt that worked", observation: observed("ready", "ready", "2026-12-28T14:28:00.000Z"), facts: ["Worked", "Testing the address", "Ready", "Today at 14:28"] },
    { name: "an attempt that failed", observation: observed("status", "https_off", "2026-12-27T18:20:00.000Z"), facts: ["Failed", "Checking Tailscale", "HTTPS is off in Tailscale", "Yesterday at 18:20"] },
    { name: "an address that did not open", observation: observed("mapping", "port_taken", "2026-12-03T18:12:00.000Z"), facts: ["Failed", "Opening the address", "Something else uses this address", "On 3 December at 18:12"] },
    { name: "an address that does not answer", observation: observed("instance", "unreachable", "2026-12-28T14:28:00.000Z"), facts: ["Failed", "Testing the address", "The address does not answer", "Today at 14:28"] },
    { name: "a list that did not open", observation: observed("sign_ins", "sign_ins_unavailable", "2026-12-28T14:28:00.000Z"), facts: ["Failed", "Opening the list of assistants", "The list of assistants is locked", "Today at 14:28"] },
    { name: "an address that closed", observation: observed("withdrawal", "withdrawn", "2026-12-28T14:28:00.000Z"), facts: ["Off", "Closing the address", "Closed", "Today at 14:28"] },
    { name: "a start", observation: observed("mapping", "starting", "2026-12-28T14:28:00.000Z"), facts: ["Starting", "Opening the address", "Starting", "Today at 14:28"] },
  ] as const) {
    test(`tells of ${name}`, async ({ page }) => {
      const [mark, step, result, time] = facts;
      expect(await details(page, inState("off", { observation }))).toEqual([["Tailscale HTTPS on this device", mark, "Step", step, "Result", result, "Time", time], unknown]);
    });
  }

  test("tells of no attempt yet, and follows the next one by itself", async ({ page }) => {
    expect(await details(page, inState("off", { captive: "unchecked" }))).toEqual([["Tailscale HTTPS on this device", "Not checked"], ["This network", "OwnMCP looks at it with the first attempt", "Not checked"]]);
    await setRoute(page, { shown: inState("starting", { observation: observed("status", "not_running", "2026-12-28T14:59:00.000Z") }) });
    await expect(page.getByText("Tailscale is not running", { exact: true })).toBeVisible();
    await expect(page.getByText("Unknown", { exact: true })).toBeVisible();
  });
});

test.describe("the rows under the switch", () => {
  const whole = "whole client list";

  const list = (page: Page, change: Partial<Pick<MockedShell, "registrations" | "registrationsUnread" | "interrupting" | "holding">>) => page.evaluate((change) => void Object.assign(window.ownmcpShell, change), change);

  const openWith = async (page: Page, change: Parameters<typeof list>[1], state: RouteState = "off") => {
    await page.goto("/settings/private-network");
    await list(page, change);
    await setRoute(page, { shown: inState(state) });
    await running(page);
    const view = networkView(page);
    await expect(view.toggle).toBeVisible();
    return view;
  };

  const three = ["one", "two", "three"].map((key) => registered(key, "Codex"));

  const loading = "Looking for assistants on your private network. This can take a few seconds.";

  for (const { state } of states) {
    test(`offer to set up Claude Code only with an address: ${state}`, async ({ page }) => {
      const { setUp } = await openWith(page, {}, state);
      const about = state === "ready" ? "Add the address on the other computer" : state === "unmeasured" ? "Not available on this system yet" : "Possible once the address is ready";
      await expect(setUp).toHaveText(`Set up an assistantClaude Code${about}`);
      await expect(setUp.getByRole("button")).toHaveCount(state === "ready" ? 1 : 0);
    });
  }

  test("move focus to the state when the row to set up goes away", async ({ page }) => {
    const { setUp, panel } = await openWith(page, {}, "ready");
    await setUp.getByRole("button").focus();
    await setRoute(page, { shown: inState("not_running") });
    await expect(setUp.getByRole("button")).toHaveCount(0);
    await expect(panel.locator(":focus")).toContainText("Tailscale is not running");
  });

  test("say None yet only after the list was read and is empty", async ({ page }) => {
    const { connected } = await openWith(page, { holding: [whole] });
    await expect(connected.getByRole("status")).toHaveText(loading);
    await settle(page);
    await expect(connected).not.toContainText("None yet");
    await release(page, whole);
    await expect(connected).toHaveText("ConnectedAssistants on your private networkNone yet");
    await expect(connected.getByRole("link")).toHaveCount(0);
  });

  for (const [name, change, link] of [
    ["the number of assistants", { registrations: three }, "Assistants on your private network 3"],
    ["Locked", { registrationsUnread: "locked" }, "Assistants on your private network Locked"],
    ["that the list cannot be opened", { registrationsUnread: "unknown" }, "Assistants on your private network OwnMCP cannot open the list of assistants"],
    ["that a lost list did not load", { registrationsUnread: "lost" }, "Assistants on your private network The assistants on your private network did not load."],
  ] as const) {
    test(`say ${name} and lead to Assistants`, async ({ page }) => {
      const { connected } = await openWith(page, change);
      await expect(connected).not.toContainText("None yet");
      await expect(connected.getByRole("link")).toHaveAccessibleName(link);
      await connected.getByRole("link").click();
      await expect(page.getByRole("heading", { level: 1, name: "Assistants" })).toBeFocused();
    });
  }

  test("say why the list did not load, and recover on focus", async ({ page }) => {
    const { connected } = await openWith(page, { interrupting: ["client list"] });
    await expect(connected.getByRole("status")).toContainText("Your list of assistants did not load.");
    await expect(connected).not.toContainText("None yet");
    await list(page, { interrupting: [], registrations: three });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(connected.getByRole("link")).toHaveAccessibleName("Assistants on your private network 3");
  });

  test("copy the address of the guide, say where to paste it, and keep that through a new state", async ({ page }) => {
    const { guide, state } = await openWith(page, {});
    const copy = guide.getByRole("button");
    await expect(guide.getByRole("status")).toHaveText("What Tailscale needs, and who can reach your accounts");
    await expect(copy).toHaveAccessibleName("Copy link");
    await expect(copy).toHaveAccessibleDescription("Guide");
    await clipboard(page, true);
    await copy.press("Enter");
    await expect(copy).toHaveAccessibleName("Copied");
    await expect(copy).toBeFocused();
    await expect(guide.getByRole("status")).toHaveText("Paste the link in your browser.");
    expect(await copiedTexts(page)).toEqual(["https://ownmcp.dev/en/docs#tailscale"]);
    await setRoute(page, { shown: inState("starting") });
    await expect(state).toContainText("Starting");
    await expect(copy).toHaveAccessibleName("Copied");
    await expect(copy).toBeFocused();
  });

  test("name the address of the guide when copying fails", async ({ page }) => {
    const { guide } = await openWith(page, {});
    await clipboard(page, false);
    await guide.getByRole("button").click();
    await expect(guide.getByRole("status")).toHaveText("Copying did not work. Type ownmcp.dev/en/docs#tailscale in your browser.");
  });
});

test("Settings leads to both pages and back, and its row follows the state", async ({ page }) => {
  await openPage(page, "/settings", { shown: inState("starting") });
  const heading = page.getByRole("heading", { level: 1 });
  await expect(page.getByRole("link", { name: "Private network Starting" })).toBeVisible();
  await setRoute(page, { shown: inState("ready") });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByRole("link", { name: "Private network Ready" }).click();
  await expect(heading).toHaveText("Private network");
  await expect(heading).toBeFocused();
  await expect(networkView(page).toggle).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("link", { name: "Connection details The last attempt on your private network" }).click();
  await expect(heading).toHaveText("Connection details");
  await expect(heading).toBeFocused();
});
