import type { Locator, Page } from "@playwright/test";
import { account, enroll, enter, heldReplies, lists, release, reread, set, sites } from "./accounts.ts";
import { expect, running, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";

const everyState = [
  account("whatsapp-2", "+1 415 555 0177", "whatsapp", "unsupported"),
  account("linkedin-1", "alex-morgan", "linkedin", "active"),
  account("linkedin-2", "alex-morgan-consulting", "linkedin", "paused"),
  account("whatsapp-1", "+1 415 555 0132", "whatsapp", "signedOut"),
  account("linkedin-3", "sam-lee", "linkedin", "disconnected"),
  account("linkedin-4", "sam-lee-studio", "linkedin", "deleting"),
];

const twoPaused = [account("linkedin-1", "alex-morgan", "linkedin", "paused"), account("linkedin-2", "alex-morgan-consulting", "linkedin", "paused")];

const resumes = (page: Page) => page.evaluate(() => window.ownmcpShell.resumes);

const view = (page: Page) => {
  const rows = page.locator("[data-location]").getByRole("listitem");
  const row = (label: string) => rows.filter({ has: page.getByText(label, { exact: true }) });
  return {
    rows,
    row,
    link: (label: string) => row(label).getByRole("link"),
    resume: (label: string) => row(label).getByRole("button", { name: `Resume ${label}`, exact: true }),
    failure: page.getByRole("alert"),
    empty: page.getByText("No accounts connected yet", { exact: true }),
  };
};

const open = async (page: Page, accounts: MockedShell["access"]["accounts"]) => {
  await page.goto("/accounts");
  await enroll(page, accounts);
  await running(page);
  return view(page);
};

const dotColour = (row: Locator) =>
  row.locator("[data-slot=badge] > span").evaluate((dot) => {
    const canvas = document.createElement("canvas").getContext("2d");
    if (canvas === null) throw new Error("The browser draws no canvas.");
    canvas.fillStyle = getComputedStyle(dot).backgroundColor;
    canvas.fillRect(0, 0, 1, 1);
    const [red = 0, green = 0, blue = 0] = canvas.getImageData(0, 0, 1, 1).data;
    return Math.max(red, green, blue) - Math.min(red, green, blue) < 40 ? "grey" : green > red ? "green" : "red";
  });

test.describe("the list", () => {
  test("shows every account in the order of the engine with the word and the dot of its state, and Resume only on the paused one", async ({ page }) => {
    const { rows } = await open(page, everyState);
    await expect(rows).toHaveText([
      "WhatsApp+1 415 555 0177This deviceNot supported",
      "LinkedInalex-morganThis deviceConnected",
      "LinkedInalex-morgan-consultingThis devicePausedResume",
      "WhatsApp+1 415 555 0132This deviceSigned out",
      "LinkedInsam-leeThis deviceDisconnected",
      "LinkedInsam-lee-studioThis deviceDeleting",
    ]);
    expect(await Promise.all((await rows.all()).map(dotColour))).toEqual(["grey", "green", "grey", "red", "grey", "grey"]);
  });

  test("a site that cannot be read costs its own rows the name and the logo and leaves the others complete", async ({ page }) => {
    await page.goto("/accounts");
    await enroll(page, everyState);
    await set(page, { unreadableSites: ["whatsapp"] });
    await running(page);
    const { rows, failure } = view(page);
    await expect(rows).toHaveText([
      "+1 415 555 0177This deviceNot supported",
      "LinkedInalex-morganThis deviceConnected",
      "LinkedInalex-morgan-consultingThis devicePausedResume",
      "+1 415 555 0132This deviceSigned out",
      "LinkedInsam-leeThis deviceDisconnected",
      "LinkedInsam-lee-studioThis deviceDeleting",
    ]);
    expect(await Promise.all((await rows.all()).map((row) => row.locator("[data-slot=integration-logo]").count()))).toEqual([0, 1, 1, 0, 1, 1]);
    await expect(failure).toHaveCount(0);
  });

  for (const [state, button] of [
    ["active", ""],
    ["paused", "Resume"],
    ["signedOut", ""],
  ] as const) {
    test(`an account that is ${state} without its integration is "Not in this version", with its label, an empty tile and ${button === "" ? "no button" : button}`, async ({ page }) => {
      const { rows, failure } = await open(page, [account("old-1", "@alexmorgan", "old-site", state), account("linkedin-1", "alex-morgan", "linkedin", "active")]);
      await expect(rows).toHaveText([`@alexmorganThis deviceNot in this version${button}`, "LinkedInalex-morganThis deviceConnected"]);
      expect(await dotColour(rows.first())).toBe("grey");
      await expect(rows.first().locator("[data-slot=integration-logo]")).toHaveCount(0);
      expect(await page.evaluate(() => window.ownmcpShell.requests.filter((sent) => sent === "integration actions").length)).toBe(1);
      await expect(failure).toHaveCount(0);
    });
  }

  test("an account that is disconnected, deleting or not supported keeps its own word without its integration", async ({ page }) => {
    const { rows } = await open(page, [account("old-1", "@alex", "old-site", "disconnected"), account("old-2", "@sam", "old-site", "deleting"), account("old-3", "@river", "old-site", "unsupported")]);
    await expect(rows).toHaveText(["@alexThis deviceDisconnected", "@samThis deviceDeleting", "@riverThis deviceNot supported"]);
  });

  test("an account that loses its integration while the page is open loses the name and the logo", async ({ page }) => {
    const accounts = [account("linkedin-1", "alex-morgan", "linkedin", "active")];
    const { rows } = await open(page, accounts);
    await expect(rows).toHaveText(["LinkedInalex-morganThis deviceConnected"]);
    await enroll(page, accounts, {});
    await reread(page);
    await expect(rows).toHaveText(["alex-morganThis deviceNot in this version"]);
    await expect(rows.locator("[data-slot=integration-logo]")).toHaveCount(0);
  });

  test("an engine that pauses between the accounts and their sites leaves each name and logo in place", async ({ page }) => {
    const { rows } = await open(page, twoPaused.slice(0, 1));
    await expect(rows).toHaveText(["LinkedInalex-morganThis devicePausedResume"]);
    await set(page, { holding: ["account list"] });
    await reread(page);
    await expect.poll(() => heldReplies(page)).toBe(1);
    const refused = await page.evaluate(() => window.ownmcpShell.refused());
    await enter(page, "paused");
    await release(page);
    await expect.poll(() => page.evaluate(() => window.ownmcpShell.refused())).toBeGreaterThan(refused);
    await settle(page);
    await expect(rows).toHaveText(["LinkedInalex-morganThis devicePausedResume"]);
    await expect(rows.locator("[data-slot=integration-logo]")).toHaveCount(1);
  });

  test("at 390 px each row shows its name, its whole label, its state and its button inside the window", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 720 });
    const { rows, resume } = await open(page, everyState);
    await expect(rows).toHaveCount(everyState.length);
    for (const { label, integration } of everyState) {
      const row = view(page).row(label);
      for (const part of [row.getByText(sites[integration].label, { exact: true }), row.getByText(label, { exact: true }), row.locator("[data-slot=badge]")]) {
        await expect(part).toBeInViewport({ ratio: 1 });
        expect(await part.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
      }
    }
    await expect(resume("alex-morgan-consulting")).toBeInViewport({ ratio: 1 });
    expect(await page.locator("[data-location]").evaluate((panel) => [panel.scrollWidth - panel.clientWidth, document.documentElement.scrollWidth - innerWidth])).toEqual([0, 0]);
  });
});

test.describe("Resume", () => {
  for (const [name, press] of [
    ["a double click", (button: Locator) => button.dblclick()],
    ["two presses before the page draws again", (button: Locator) => button.evaluate((element: HTMLButtonElement) => [element.click(), element.click()])],
  ] as const) {
    test(`sends the account of its row once after ${name}, and the row changes with the answer`, async ({ page }) => {
      const { row, resume } = await open(page, twoPaused);
      await set(page, { holding: ["account resume"] });
      await press(resume("alex-morgan-consulting"));
      await expect.poll(() => heldReplies(page)).toBe(1);
      await settle(page);
      await expect(row("alex-morgan-consulting")).toHaveText("LinkedInalex-morgan-consultingThis devicePausedResume");
      await release(page);
      await expect(row("alex-morgan-consulting")).toHaveText("LinkedInalex-morgan-consultingThis deviceConnected");
      await expect(row("alex-morgan")).toHaveText("LinkedInalex-morganThis devicePausedResume");
      const before = await lists(page);
      await reread(page);
      await expect.poll(() => lists(page)).toBeGreaterThan(before);
      expect(await resumes(page)).toEqual(["linkedin-2"]);
    });
  }

  test("shows an account without a usable sign-in as signed out", async ({ page }) => {
    const { row, resume } = await open(page, twoPaused);
    await set(page, { resume: { state: "signedOut" } });
    await resume("alex-morgan").click();
    await expect(row("alex-morgan")).toHaveText("LinkedInalex-morganThis deviceSigned out");
  });

  test("that fails keeps the row paused, names the account and says why until the next good try", async ({ page }) => {
    const { row, resume, failure } = await open(page, twoPaused);
    await set(page, { resume: { refused: { _tag: "StoreLocked" } } });
    await resume("alex-morgan").click();
    await expect(failure).toHaveText("Resuming alex-morgan did not finish. OwnMCP cannot open your data. Quit OwnMCP and open it again.");
    await expect(row("alex-morgan")).toContainText("Paused");
    await reread(page);
    await settle(page);
    await expect(failure).toHaveCount(1);
    await set(page, { resume: { state: "active" } });
    await resume("alex-morgan").click();
    await expect(row("alex-morgan")).toContainText("Connected");
    await expect(failure).toHaveCount(0);
  });

  test("that got no answer loses its text once a later read shows the account connected", async ({ page }) => {
    const { row, resume, failure } = await open(page, twoPaused);
    await set(page, { resume: { refused: { _tag: "OutcomeUnknown" } } });
    await resume("alex-morgan").click();
    await expect(failure).toHaveText("Resuming alex-morgan did not finish. OwnMCP did not get an answer. The account may already be active again. This page shows its real state within a minute.");
    await enroll(page, [account("linkedin-1", "alex-morgan", "linkedin", "active")]);
    await reread(page);
    await expect(row("alex-morgan")).toContainText("Connected");
    await expect(failure).toHaveCount(0);
  });

  test("waits while the engine restarts", async ({ page }) => {
    const { resume } = await open(page, twoPaused);
    await expect(resume("alex-morgan")).toBeEnabled();
    await enter(page, "restarting");
    await expect(resume("alex-morgan")).toBeDisabled();
    await running(page);
    await expect(resume("alex-morgan")).toBeEnabled();
  });
});

test.describe("the empty page", () => {
  test("appears after a good read of an empty list, and neither while the engine starts nor after a failed read", async ({ page }) => {
    await page.goto("/accounts");
    await enroll(page, []);
    await set(page, { accountsFailing: { _tag: "StoreLocked" } });
    const { empty, failure } = view(page);
    await expect(page.getByText("Starting OwnMCP", { exact: true })).toBeVisible();
    await expect(empty).toHaveCount(0);
    await running(page);
    await expect(failure).toHaveText("Your accounts could not be loaded. OwnMCP cannot open your data. Quit OwnMCP and open it again.");
    await expect(empty).toHaveCount(0);
    await set(page, { accountsFailing: null });
    await reread(page);
    await expect(empty).toBeVisible();
    await expect(page.getByText("OwnMCP lets your AI assistant read and reply on LinkedIn for you. Your connected accounts on this device show up here.", { exact: true })).toBeVisible();
    await expect(failure).toHaveCount(0);
    await expect(page.locator("[data-location]").getByRole("button")).toHaveCount(0);
  });
});

test.describe("the way to the page", () => {
  test("Accounts is the first entry of the sidebar, opens the page with focus on its heading and is marked as the open page", async ({ page }) => {
    const links = page.getByRole("navigation", { name: "Sections" }).getByRole("link");
    await expect(links.first()).toHaveText("Accounts");
    await links.first().click();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts");
    await expect(page.getByRole("heading", { level: 1, name: "Accounts" })).toBeFocused();
    await expect(page.locator('nav [aria-current="page"]')).toHaveText("Accounts");
  });
});

test.describe("the keyboard", () => {
  test("Tab reaches Resume, Enter sends it, and focus stays in the row when the button leaves", async ({ page }) => {
    const { row, link, resume } = await open(page, twoPaused);
    await expect(resume("alex-morgan")).toBeEnabled();
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(link("alex-morgan")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(resume("alex-morgan")).toBeFocused();
    await set(page, { holding: ["account resume"] });
    await page.keyboard.press("Enter");
    await expect.poll(() => heldReplies(page)).toBe(1);
    await expect(resume("alex-morgan")).toBeDisabled();
    await expect(resume("alex-morgan")).toBeFocused();
    await release(page);
    await expect(row("alex-morgan")).toContainText("Connected");
    await expect(link("alex-morgan")).toBeFocused();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts");
    await page.keyboard.press("Tab");
    await expect(link("alex-morgan-consulting")).toBeFocused();
  });

  test("focus stays on Resume after a failure, and in the row when a read finds the account resumed elsewhere", async ({ page }) => {
    const { row, link, resume, failure } = await open(page, twoPaused);
    await set(page, { resume: { refused: { _tag: "StoreLocked" } } });
    await resume("alex-morgan").focus();
    await page.keyboard.press("Enter");
    await expect(failure).toBeVisible();
    await expect(resume("alex-morgan")).toBeFocused();
    await enroll(page, [account("linkedin-1", "alex-morgan", "linkedin", "active")]);
    await reread(page);
    await expect(row("alex-morgan")).toContainText("Connected");
    await expect(link("alex-morgan")).toBeFocused();
  });

  test("focus stays where a person moved it before the answer", async ({ page }) => {
    const { row, link, resume } = await open(page, twoPaused);
    await resume("alex-morgan").focus();
    await set(page, { holding: ["account resume"] });
    await page.keyboard.press("Enter");
    await expect.poll(() => heldReplies(page)).toBe(1);
    await page.keyboard.press("Tab");
    await release(page);
    await expect(row("alex-morgan")).toContainText("Connected");
    await expect(link("alex-morgan-consulting")).toBeFocused();
  });
});
