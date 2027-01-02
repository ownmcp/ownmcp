import type { Locator, Page } from "@playwright/test";
import { account, enroll } from "./accounts.ts";
import { expect, running, settle, test } from "./fixture.ts";
import { schedules } from "./schedules.ts";
import { workplace } from "./workplace.ts";

test.use({ given: workplace });

const twelve = Array.from({ length: 12 }, (_, index) => index + 1);

const share = { apparent: 1_000_000, allocated: 1_000_000 };

const fill = async (page: Page) => {
  await enroll(page, twelve.map((index) => account(`linkedin-${index}`, `account-${index}`, "linkedin", "active")));
  await page.evaluate(
    ({ twelve, share, schedule }) => {
      const shell = window.ownmcpShell;
      shell.schedule = schedule;
      const actions = twelve.map((index) => ({ name: `action_${index}`, effect: index % 2 === 0 ? ("write" as const) : ("read" as const), origins: ["https://www.linkedin.com"], entities: [] }));
      shell.profiles = [...twelve.slice(1).map((index) => ({ id: `assistant-${index}`, label: `Assistant ${index}`, desktopControl: false })), { id: "claude-desktop", label: "Claude Desktop", desktopControl: false }];
      shell.access = { ...shell.access, desktop: { grant: { ...shell.access.grant, principal: { entry: "desktop" }, entries: [] }, revision: "d1" }, integrations: { linkedin: { label: "LinkedIn", logo: "", actions } } };
      shell.storage = {
        ...shell.storage,
        shown: { destinations: [{ id: "D".repeat(22), available: 1_000_000, quota: { unknown: "notReported" }, ...share, categories: [] }], selections: [], accounts: twelve.map((index) => ({ selector: `linkedin-${index}`, ...share })), other: share },
      };
    },
    { twelve, share, schedule: schedules.kinds },
  );
  await running(page);
};

const open = async (page: Page, path: string) => {
  await page.goto(path);
  await fill(page);
};

const rows = (page: Page) => page.locator("[data-location]").getByRole("listitem");

const wheel = async (page: Page, by: number) => {
  const box = await page.locator("[data-location]").boundingBox();
  if (box === null) throw new Error("The page has no box.");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, by);
};

const pages: ReadonlyArray<{ readonly path: string; readonly count: number; readonly first?: (page: Page) => Locator; readonly last: (page: Page) => Locator }> = [
  { path: "/accounts", count: 12, last: (page) => rows(page).last() },
  { path: "/accounts/linkedin-1", count: 6, first: (page) => page.getByRole("switch", { name: "Assistants and apps can use this account" }), last: (page) => page.getByRole("button", { name: "Copy sentence" }) },
  { path: "/assistants", count: 12, last: (page) => rows(page).last() },
  { path: "/assistant/claude-desktop", count: 13, last: (page) => page.getByRole("switch", { name: "Change OwnMCP settings" }) },
  { path: "/assistant/claude-desktop/linkedin", count: 12, last: (page) => rows(page).last() },
  { path: "/settings/access", count: 13, last: (page) => rows(page).last() },
  { path: "/settings/access/linkedin", count: 12, last: (page) => rows(page).last() },
  { path: "/settings/storage", count: 14, last: (page) => rows(page).last() },
];

for (const height of [480, 600, 800]) {
  test.describe(`in a window that is ${height} px high`, () => {
    test.use({ viewport: { width: 600, height } });

    for (const { path, count, first, last } of pages) {
      test(`a person scrolls ${path} to its last row`, async ({ page }) => {
        await open(page, path);
        await expect(rows(page)).toHaveCount(count);
        if (first !== undefined) await expect(first(page)).toBeInViewport({ ratio: 0.99 });
        const box = await rows(page).first().boundingBox();
        await expect(last(page)).not.toBeInViewport({ ratio: 0.99 });
        await wheel(page, 5_000);
        await expect(last(page)).toBeInViewport({ ratio: 0.99 });
        expect((await rows(page).first().boundingBox())?.height).toBe(box?.height);
      });
    }

    test("the list of the inbox fills the window and scrolls by itself", async ({ page }) => {
      await page.goto("/inbox");
      const list = page.locator("[data-slot=virtual-list-viewport]");
      await settle(page);
      const box = await list.boundingBox();
      if (box === null) throw new Error("The list has no box.");
      expect(Math.round(height - box.y - box.height)).toBe(24);
      expect(await list.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
      expect(await page.locator("[data-location]").evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);
    });
  });
}

test.describe("after a list that was scrolled down", () => {
  test.use({ viewport: { width: 600, height: 480 } });

  test("a page opens at its top", async ({ page }) => {
    await open(page, "/assistants");
    await expect(rows(page)).toHaveCount(12);
    await wheel(page, 5_000);
    const link = page.getByRole("link", { name: /Claude/ });
    await expect(link).toBeInViewport({ ratio: 0.99 });
    await link.click();
    await expect(rows(page)).toHaveCount(13);
    await settle(page);
    await expect(page.locator("[data-location]").getByText("Claude", { exact: true })).toBeInViewport({ ratio: 0.99 });
  });
});
