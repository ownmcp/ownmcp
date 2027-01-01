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
    links: rows.getByRole("link"),
    link: (label: string) => row(label).getByRole("link"),
    resume: (label: string) => row(label).getByRole("button", { name: `Resume ${label}`, exact: true }),
    more: (label: string) => row(label).getByRole("button", { name: `More for ${label}`, exact: true }),
    failure: page.getByRole("alert"),
    empty: page.getByText("Add your first integration", { exact: true }),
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
    const { rows, links } = await open(page, everyState);
    await expect(links).toHaveText([
      "WhatsApp+1 415 555 0177This deviceNot supported",
      "LinkedInalex-morganThis deviceConnected",
      "LinkedInalex-morgan-consultingThis devicePaused",
      "WhatsApp+1 415 555 0132This deviceSigned out",
      "LinkedInsam-leeThis deviceDisconnected",
      "LinkedInsam-lee-studioThis deviceNot deleted yet",
    ]);
    await expect(rows.getByRole("button", { name: /^Resume/ })).toHaveAccessibleName("Resume alex-morgan-consulting");
    expect(await Promise.all((await rows.all()).map(dotColour))).toEqual(["grey", "green", "grey", "red", "grey", "red"]);
  });

  test("a site that cannot be read costs its own rows the name and the logo and leaves the others complete", async ({ page }) => {
    await page.goto("/accounts");
    await enroll(page, everyState);
    await set(page, { unreadableSites: ["whatsapp"] });
    await running(page);
    const { rows, links, failure } = view(page);
    await expect(links).toHaveText([
      "+1 415 555 0177This deviceNot supported",
      "LinkedInalex-morganThis deviceConnected",
      "LinkedInalex-morgan-consultingThis devicePaused",
      "+1 415 555 0132This deviceSigned out",
      "LinkedInsam-leeThis deviceDisconnected",
      "LinkedInsam-lee-studioThis deviceNot deleted yet",
    ]);
    expect(await Promise.all((await rows.all()).map((row) => row.locator("[data-slot=integration-logo]").count()))).toEqual([0, 1, 1, 0, 1, 1]);
    await expect(failure).toHaveCount(0);
  });

  test("an engine that pauses between the accounts and their sites leaves each name and logo in place", async ({ page }) => {
    const { rows, links } = await open(page, twoPaused.slice(0, 1));
    await expect(links).toHaveText(["LinkedInalex-morganThis devicePaused"]);
    await set(page, { holding: ["account list"] });
    await reread(page);
    await expect.poll(() => heldReplies(page)).toBe(1);
    const refused = await page.evaluate(() => window.ownmcpShell.refused());
    await enter(page, "paused");
    await release(page);
    await expect.poll(() => page.evaluate(() => window.ownmcpShell.refused())).toBeGreaterThan(refused);
    await settle(page);
    await expect(links).toHaveText(["LinkedInalex-morganThis devicePaused"]);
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

  test.describe("a row with a long label", () => {
    const label = "alexandra-catherine-morgan-consulting-and-advisory-services";

    const placed = async (part: Locator) => {
      const box = await part.boundingBox();
      if (box === null) throw new Error("This part of the row is not on the screen.");
      return { left: box.x, right: box.x + box.width, top: box.y, bottom: box.y + box.height };
    };

    const rowAt = async (page: Page, window: number, list: number) => {
      await page.setViewportSize({ width: window, height: 720 });
      const { row, rows, resume, more } = await open(page, [account("linkedin-1", label, "linkedin", "paused")]);
      await expect(rows).toHaveCount(1);
      expect(await page.locator("[data-location]").getByRole("list").evaluate((element: HTMLElement) => element.offsetWidth)).toBe(list);
      const text = row(label).getByText(label, { exact: true });
      const [name, badge, button, menu] = await Promise.all([placed(text), placed(row(label).locator("[data-slot=badge]")), placed(resume(label)), placed(more(label))]);
      return { text, place: row(label).getByText("This device", { exact: true }), name, badge, button, menu, height: (await placed(rows)).bottom - (await placed(rows)).top };
    };

    test("keeps name, state, button and menu side by side in a list of 632 px, and the label ends in an ellipsis", async ({ page }) => {
      const { text, place, name, badge, button, menu, height } = await rowAt(page, 680, 632);
      for (const [before, after] of [[name, badge], [badge, button], [button, menu]] as const) expect(after.left).toBeGreaterThanOrEqual(before.right);
      for (const part of [badge, button, menu]) expect(Math.abs((part.top + part.bottom) / 2 - (button.top + button.bottom) / 2)).toBeLessThanOrEqual(1);
      expect(height).toBeLessThan(70);
      expect(await text.evaluate((element) => [element.scrollWidth > element.clientWidth, getComputedStyle(element).textOverflow])).toEqual([true, "ellipsis"]);
      await expect(place).toBeHidden();
    });

    test("puts the state below the name and the button below the menu in a list of 560 px", async ({ page }) => {
      const { name, badge, button, menu } = await rowAt(page, 608, 560);
      expect(badge.top).toBeGreaterThanOrEqual(name.bottom);
      expect(button.top).toBeGreaterThanOrEqual(menu.bottom);
    });
  });
});

test.describe("Resume", () => {
  for (const [name, press] of [
    ["a double click", (button: Locator) => button.dblclick()],
    ["two presses before the page draws again", (button: Locator) => button.evaluate((element: HTMLButtonElement) => [element.click(), element.click()])],
  ] as const) {
    test(`sends the account of its row once after ${name}, and the row changes with the answer`, async ({ page }) => {
      const { link, resume } = await open(page, twoPaused);
      await set(page, { holding: ["account resume"] });
      await press(resume("alex-morgan-consulting"));
      await expect.poll(() => heldReplies(page)).toBe(1);
      await settle(page);
      await expect(link("alex-morgan-consulting")).toHaveText("LinkedInalex-morgan-consultingThis devicePaused");
      await release(page);
      await expect(link("alex-morgan-consulting")).toHaveText("LinkedInalex-morgan-consultingThis deviceConnected");
      await expect(link("alex-morgan")).toHaveText("LinkedInalex-morganThis devicePaused");
      const before = await lists(page);
      await reread(page);
      await expect.poll(() => lists(page)).toBeGreaterThan(before);
      expect(await resumes(page)).toEqual(["linkedin-2"]);
    });
  }

  test("shows an account without a usable sign-in as signed out", async ({ page }) => {
    const { link, resume } = await open(page, twoPaused);
    await set(page, { resume: { state: "signedOut" } });
    await resume("alex-morgan").click();
    await expect(link("alex-morgan")).toHaveText("LinkedInalex-morganThis deviceSigned out");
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
    await expect(failure).toHaveText("Resuming alex-morgan did not finish. OwnMCP did not get an answer. The account may already be resumed. This page shows its real state within a minute.");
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
    await expect(page.getByText("Sign in to a site once to connect your account. Your AI assistant can then read it for you.", { exact: true })).toBeVisible();
    await expect(failure).toHaveCount(0);
    await expect(page.locator("[data-location]").getByRole("button")).toHaveText(["Add integration"]);
  });

  test("greets a person whose OwnMCP is new, and so do Assistants and Settings", async ({ page }) => {
    for (const [path, text] of [
      ["/accounts", "Add your first integration"],
      ["/assistants", "Connect your first assistant"],
      ["/settings", "Not available on this system yet"],
    ] as const) {
      await page.goto(path);
      await running(page);
      await expect(page.locator("[data-location]").getByText(text, { exact: true })).toBeVisible();
    }
  });
});

test.describe("the way to the page", () => {
  test("Integrations is the first entry of the sidebar, opens the page with focus on its heading and is marked as the open page", async ({ page }) => {
    const links = page.getByRole("navigation", { name: "Sections" }).getByRole("link");
    await expect(links.first()).toHaveText("Integrations");
    await links.first().click();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts");
    await expect(page.getByRole("heading", { level: 1, name: "Integrations" })).toBeFocused();
    await expect(page.locator('nav [aria-current="page"]')).toHaveText("Integrations");
  });
});

test.describe("the keyboard", () => {
  test("Tab reaches Resume, Enter sends it, and focus stays in the row when the button leaves", async ({ page }) => {
    const { row, link, resume, more } = await open(page, twoPaused);
    await expect(resume("alex-morgan")).toBeEnabled();
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.locator("header").getByRole("button", { name: "Add integration" })).toBeFocused();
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
    await expect(more("alex-morgan")).toBeFocused();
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
    const { row, resume, more } = await open(page, twoPaused);
    await resume("alex-morgan").focus();
    await set(page, { holding: ["account resume"] });
    await page.keyboard.press("Enter");
    await expect.poll(() => heldReplies(page)).toBe(1);
    await page.keyboard.press("Tab");
    await release(page);
    await expect(row("alex-morgan")).toContainText("Connected");
    await expect(more("alex-morgan")).toBeFocused();
  });
});

for (const width of [1120, 600])
  test(`a row keeps its width while its menu opens and closes at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    const { row, more } = await open(page, everyState);
    const widths = await row("alex-morgan").evaluateHandle((element) => {
      const seen = [element.getBoundingClientRect().width];
      const look = () => {
        const now = element.getBoundingClientRect().width;
        if (now !== seen.at(-1)) seen.push(now);
        requestAnimationFrame(look);
      };
      look();
      return seen;
    });
    await more("alex-morgan").click();
    await expect(page.getByRole("menu")).toBeVisible();
    await settle(page);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await settle(page);
    expect(await widths.jsonValue()).toHaveLength(1);
  });
