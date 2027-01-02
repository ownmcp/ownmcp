import type { Page } from "@playwright/test";
import type { IntegrationAction } from "@ownmcp.dev/contracts/grant";
import { heldReplies, release, reread } from "./accounts.ts";
import { expect, running, settle, test } from "./fixture.ts";
import { workplace } from "./workplace.ts";

test.use({ given: workplace });

const site = "https://www.linkedin.com";

const actions = [
  { name: "view_profile", effect: "read", origins: [site], group: "People", entities: [{ id: "profile", label: "Profiles" }] },
  { name: "read_inbox", effect: "read", origins: [site], group: "Messages", entities: [{ id: "conversation", label: "Conversations" }] },
  { name: "search_messages", effect: "read", origins: [site], group: "Messages", entities: [{ id: "conversation", label: "Conversations" }] },
  { name: "send_message", effect: "write", origins: [site], group: "Messages", entities: [{ id: "message", label: "Messages" }, { id: "conversation", label: "Conversations" }] },
  { name: "save_job", effect: "write", origins: [site], group: "Jobs", entities: [{ id: "saved_job", label: "Saved jobs" }] },
  { name: "follow_company", effect: "write", origins: [site], entities: [{ id: "company" }] },
] as const;

const longest = { name: "send_or_accept_a_connection_request", effect: "write", origins: [site], group: "People", entities: [{ id: "invitation", label: "Invitations" }] } as const;

const selectors = ["alex-morgan", "alex-morgan-consulting", "alex-recruiting", "morgan-sales", "alex-ventures", "morgan-talent", "alex-research", "morgan-media"];

type Setup = { readonly accounts?: number; readonly newTools?: "level" | "off"; readonly known?: ReadonlyArray<string>; readonly labelled?: boolean; readonly inboxOff?: boolean; readonly more?: ReadonlyArray<IntegrationAction> };

const labelled = (selector: string) => selector.split("-").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");

const start = async (page: Page, path: string, { accounts = 8, newTools = "level", known = [], labelled: named = false, inboxOff = false, more = [] }: Setup = {}) => {
  await page.goto(path);
  await page.evaluate(
    ({ held, actions, newTools, known, inboxOff }) => {
      const access = window.ownmcpShell.access;
      const entries = inboxOff ? access.grant.entries.map((entry) => ({ ...entry, exceptions: [...entry.exceptions, "read_inbox"] })) : access.grant.entries;
      window.ownmcpShell.access = {
        ...access,
        accounts: held.map(([selector, label]) => ({ selector, label, integration: "linkedin", state: "active" as const })),
        grant: { ...access.grant, newTools, known: [...known], entries },
        integrations: { linkedin: { label: "LinkedIn", logo: "<svg/>", actions } },
      };
    },
    { held: selectors.slice(0, accounts).map((selector) => [selector, named ? labelled(selector) : selector] as const), actions: [...actions, ...more], newTools, known, inboxOff },
  );
  await running(page);
};

const note = (page: Page) => page.locator("[data-slot=save-note]").filter({ visible: true });

const open = async (page: Page, path: string, setup: Setup = {}) => {
  await start(page, path, setup);
  await expect(page.getByRole("heading", { level: 2, name: "LinkedIn" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("LinkedIn");
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
};

const chip = (page: Page, name: string) => page.locator("[data-slot=account-chip]").getByText(name, { exact: true }).locator("xpath=..");

const tabTo = async (page: Page, name: string) => {
  const target = chip(page, name);
  await chip(page, "All").focus();
  for (let step = 0; step < 12 && !(await target.evaluate((element) => element === document.activeElement)); step += 1) await page.keyboard.press("Tab");
  await expect(target).toBeFocused();
  await settle(page);
};

const chips = (page: Page) => page.locator("[aria-labelledby=settings-for] [data-slot=scroll-area-viewport]");

const row = (page: Page, name: string) => page.locator(`[data-action="${name}"]`);

const section = (page: Page, side: "read" | "write") => page.locator(`section[aria-labelledby="${side}-heading"]`);

const search = (page: Page) => page.getByRole("textbox", { name: "Search actions" });

const saves = (page: Page) => page.evaluate(() => window.ownmcpShell.saves.map((save) => JSON.parse(JSON.stringify(save))));

const unknownOne = actions.map((action) => action.name).filter((name) => name !== "search_messages");

const journeys = "Microsoft Dynamics 365 Customer Insights Journeys";

const dynamics = [
  { name: "list_journeys", effect: "read", origins: ["https://dynamics.microsoft.com"], group: "Journeys", entities: [{ id: "journey", label: "Journeys" }] },
  { name: "publish_journey", effect: "write", origins: ["https://dynamics.microsoft.com"], group: "Journeys", entities: [{ id: "journey", label: "Journeys" }] },
  { name: "stop_journey", effect: "write", origins: ["https://dynamics.microsoft.com"], group: "Journeys", entities: [{ id: "journey", label: "Journeys" }] },
] as const;

const openJourneys = async (page: Page) => {
  await page.goto("/assistant/claude-desktop/dynamics");
  await page.evaluate(
    ({ label, actions }) => {
      window.ownmcpShell.access = {
        ...window.ownmcpShell.access,
        accounts: [{ selector: "contoso", label: "contoso", integration: "dynamics", state: "active" }],
        integrations: { dynamics: { label, logo: "<svg/>", actions } },
      };
    },
    { label: journeys, actions: dynamics },
  );
  await running(page);
  await expect(page.getByRole("heading", { level: 2, name: journeys })).toBeVisible();
};

const edges = async (page: Page, name: string) => {
  const box = await chip(page, name).boundingBox();
  if (box === null) throw new Error(`The chip ${name} has no box.`);
  return { top: box.y, bottom: box.y + box.height };
};

for (const width of [820, 390]) {
  test.describe(`the chip row at ${width} px`, () => {
    test.use({ viewport: { width, height: 720 } });

    for (const accounts of [8, 2]) {
      test(`with ${accounts} accounts, All and the first account chip share their top and bottom edges`, async ({ page }) => {
        await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan", { accounts });
        await settle(page);
        const [all, first] = await Promise.all([edges(page, "All"), edges(page, "alex-morgan")]);
        expect(all.top).toBeCloseTo(first.top, 0);
        expect(all.bottom).toBeCloseTo(first.bottom, 0);
      });
    }

    for (const name of ["alex-morgan", "alex-recruiting", "morgan-media"]) {
      test(`the scroll area leaves room for the whole focus ring of ${name}`, async ({ page }) => {
        await open(page, "/assistant/claude-desktop/linkedin");
        await tabTo(page, name);
        const ring = await chip(page, name).evaluate((element) => Math.max(...[...getComputedStyle(element).boxShadow.matchAll(/ 0px 0px 0px ([\d.]+)px/g)].map(([, spread]) => Number(spread))));
        const [area, box] = await Promise.all([chips(page).boundingBox(), chip(page, name).boundingBox()]);
        if (area === null || box === null) throw new Error("The chip row has no box.");
        expect(ring).toBeGreaterThan(0);
        expect(box.y - area.y).toBeGreaterThanOrEqual(ring);
        expect(area.y + area.height - box.y - box.height).toBeGreaterThanOrEqual(ring);
        expect(box.x - area.x).toBeGreaterThanOrEqual(ring);
        expect(area.x + area.width - box.x - box.width).toBeGreaterThanOrEqual(ring);
      });
    }
  });
}

for (const width of [1120, 390]) {
  test.describe(`the integration page at ${width} px`, () => {
    test.use({ viewport: { width, height: 720 } });

    test("one account shows no Settings for row", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin", { accounts: 1 });
      await expect(page.getByText("1 account, all actions on linkedin.com", { exact: true })).toBeVisible();
      await expect(page.getByText("Settings for")).toHaveCount(0);
      await expect(page.locator("[data-slot=account-chip]")).toHaveCount(0);
    });

    test("eight accounts with three checked count the checked ones once the row overflows, Tab shows the last chip and the page keeps its width", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan");
      await chip(page, "alex-morgan-consulting").click();
      await chip(page, "alex-recruiting").click();
      await expect(page.locator("#settings-for")).toHaveText("Settings for 3 of 8 accounts");
      await expect(page.locator("[data-slot=chips-count]")).toBeVisible();
      const last = chip(page, "morgan-media");
      await tabTo(page, "morgan-media");
      const [area, box] = await Promise.all([chips(page).boundingBox(), last.boundingBox()]);
      expect(box?.x ?? -1).toBeGreaterThanOrEqual(area?.x ?? 0);
      expect((box?.x ?? 0) + (box?.width ?? Infinity)).toBeLessThanOrEqual((area?.x ?? 0) + (area?.width ?? 0) + 0.5);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      const fades = await page.locator("[aria-labelledby=settings-for] [data-slot=scroll-area]").evaluate((root) =>
        (["::before", "::after"] as const).map((part) => {
          const style = getComputedStyle(root, part);
          return { display: style.display, animation: style.animationName, transition: style.transitionDuration };
        }),
      );
      expect(fades).toEqual([
        { display: "block", animation: "none", transition: "0s" },
        { display: "none", animation: "none", transition: "0s" },
      ]);
    });

    test("the last checked account stays checked, and All off keeps the first account", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan");
      await chip(page, "alex-morgan").click();
      await expect(chip(page, "alex-morgan")).toHaveAttribute("aria-checked", "true");
      await chip(page, "All").click();
      await expect(chip(page, "All")).toHaveAttribute("aria-checked", "true");
      await expect(chip(page, "morgan-media")).toHaveAttribute("aria-checked", "true");
      await chip(page, "All").click();
      await expect(chip(page, "All")).toHaveAttribute("aria-checked", "mixed");
      await expect(chip(page, "alex-morgan")).toHaveAttribute("aria-checked", "true");
      await expect(chip(page, "alex-morgan-consulting")).toHaveAttribute("aria-checked", "false");
      await expect(page.locator("#settings-for")).toHaveText("Settings for 1 of 8 accounts");
    });

    test("a touch swipe scrolls only the chip row", async ({ page, browserName }) => {
      test.skip(browserName !== "chromium", "Chromium alone takes a touch gesture over CDP.");
      await open(page, "/assistant/claude-desktop/linkedin");
      const box = await chips(page).boundingBox();
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      const x = Math.round((box?.x ?? 0) + (box?.width ?? 0) * 0.8);
      const y = Math.round((box?.y ?? 0) + (box?.height ?? 0) / 2);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (let step = 1; step <= 10; step += 1) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x - step * 25, y }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect.poll(() => chips(page).evaluate((viewport) => viewport.scrollLeft)).toBeGreaterThan(0);
      expect(await page.evaluate(() => window.scrollX)).toBe(0);
    });

    test("the chevron on an account row opens the integration page with that account checked", async ({ page }) => {
      await page.goto("/assistant/claude-desktop");
      await running(page);
      await page.locator('[data-account="linkedin/alex-morgan-consulting"] a').click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("LinkedIn");
      await expect(chip(page, "alex-morgan-consulting")).toHaveAttribute("aria-checked", "true");
      await expect(chip(page, "alex-morgan")).toHaveAttribute("aria-checked", "false");
      await expect(page.getByLabel("Sections").locator('a[href="/assistants"]')).toHaveAttribute("aria-current", "page");
    });

    test("Writes Not allowed keeps every write listed and disabled under the lock line, with no All writes box", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan-consulting");
      const writes = section(page, "write");
      await expect(writes.locator("[data-slot=select-trigger]")).toHaveText("Not allowed");
      await expect(writes.getByText("Writes are not allowed, so these stay off. Set Writes to Allowed to use them.", { exact: true })).toBeVisible();
      for (const name of ["send_message", "save_job", "follow_company"]) {
        await expect(row(page, name).getByRole("checkbox")).toBeDisabled();
        await expect(row(page, name)).toContainText("Writes not allowed");
      }
      await expect(page.getByText("All 3 writes")).toHaveCount(0);
      await expect(page.getByText("All 3 reads", { exact: true })).toBeVisible();
    });

    test("a section with one action has no All box, and a section with two keeps it", async ({ page }) => {
      await openJourneys(page);
      await expect(section(page, "read").getByRole("checkbox")).toHaveCount(1);
      await expect(row(page, "list_journeys").getByRole("checkbox")).toBeChecked();
      await expect(page.getByRole("checkbox", { name: /^All 1 / })).toHaveCount(0);
      await expect(section(page, "write").getByRole("checkbox", { name: "All 2 writes" })).toBeVisible();
    });

    test("the title shows a long integration name whole and keeps the page's width", async ({ page }) => {
      await openJourneys(page);
      const title = page.getByRole("heading", { level: 2, name: journeys });
      const fit = await title.evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth }));
      expect(fit.scroll).toBeLessThanOrEqual(fit.client);
      const box = await title.boundingBox();
      expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? Infinity)).toBeLessThanOrEqual(width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    });

    test("a search for a write while Writes is Not allowed finds it disabled in its section and group", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan-consulting");
      await search(page).fill("send");
      await expect(page.getByText("1 action matches", { exact: true })).toBeVisible();
      const hit = section(page, "write").locator('[data-action="send_message"]');
      await expect(hit.getByRole("checkbox")).toBeDisabled();
      await expect(hit).toContainText("Writes not allowed");
      await expect(section(page, "write").getByRole("heading", { level: 4, name: "Messages" })).toBeVisible();
      await expect(section(page, "read")).toHaveCount(0);
    });

    test("different write levels show Differs and the level line", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan");
      await chip(page, "alex-morgan-consulting").click();
      await expect(section(page, "write").locator("[data-slot=select-trigger]")).toHaveText("Differs");
      await expect(section(page, "write").locator("[data-slot=level-line]")).toHaveText("alex-morgan has Read and write, alex-morgan-consulting has Read only.");
      await expect(section(page, "read").locator("[data-slot=select-trigger]")).toHaveText("Allowed");
    });

    test("an edit marks the added action New, shows Cancel, Save and the change note, and Cancel restores the saved state", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan-consulting", { newTools: "off", known: unknownOne });
      const added = row(page, "search_messages");
      await expect(added.getByText("New", { exact: true })).toBeVisible();
      await expect(added.getByRole("checkbox")).not.toBeChecked();
      await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
      await added.getByRole("checkbox").click();
      await expect(added.getByRole("checkbox")).toBeChecked();
      await expect(added.getByText("New", { exact: true })).toBeVisible();
      await expect(note(page)).toHaveText("1 change on alex-morgan-consulting");
      await page.getByRole("button", { name: "Cancel" }).click();
      await expect(added.getByRole("checkbox")).not.toBeChecked();
      await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
    });

    test("allowing writes marks the actions it adds New until the change is saved", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan-consulting");
      const fresh = page.locator("[data-action]").filter({ has: page.getByText("New", { exact: true }) });
      const named = () => fresh.evaluateAll((rows) => rows.map((each) => each.getAttribute("data-action")).sort());
      await expect(row(page, "save_job")).toBeVisible();
      await expect(fresh).toHaveCount(0);
      await section(page, "write").locator("[data-slot=select-trigger]").press("Enter");
      await page.getByRole("option", { name: "Allowed", exact: true }).click();
      await expect.poll(named).toEqual(["follow_company", "save_job"]);
      await page.getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
      await expect(row(page, "save_job").getByRole("checkbox")).toBeChecked();
      await expect(fresh).toHaveCount(0);
    });

    test("the list of Writes stays open after a click in a scrolled page", async ({ page }) => {
      await page.setViewportSize({ width, height: 480 });
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan-consulting");
      const level = section(page, "write").locator("[data-slot=select-trigger]");
      await level.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await settle(page);
      const place = await level.boundingBox();
      await level.click({ delay: 60 });
      await settle(page);
      expect(await level.boundingBox()).toEqual(place);
      await page.getByRole("option", { name: "Allowed", exact: true }).click();
      await expect(level).toHaveText("Allowed");
    });

    test("New stands before Writes and leaves every row as it is", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan-consulting", { more: [longest] });
      const list = section(page, "write").locator("[data-action]");
      const fresh = list.filter({ has: page.getByText("New", { exact: true }) });
      const columns = () =>
        list.evaluateAll((rows) =>
          rows.map((each) => {
            const { left, height } = each.getBoundingClientRect();
            return [each.getAttribute("data-action"), height, ...Array.from(each.querySelectorAll("label, p, [data-variant=outline]")).filter((part) => part.textContent !== "New").map((part) => part.getBoundingClientRect().left - left)];
          }),
        );
      await section(page, "write").locator("[data-slot=select-trigger]").press("Enter");
      await page.getByRole("option", { name: "Allowed", exact: true }).click();
      await expect(fresh).toHaveCount(3);
      await expect(row(page, longest.name).getByRole("checkbox", { name: "Send or accept a connection request New", exact: true })).toBeChecked();
      const gaps = await fresh.evaluateAll((rows) =>
        rows.map((each) => {
          const [mark, effect] = Array.from(each.querySelectorAll("[data-slot=badge]"), (badge) => badge.getBoundingClientRect());
          return mark === undefined || effect === undefined ? null : { down: mark.top - effect.top, apart: Math.sign(effect.left - mark.right) };
        }),
      );
      expect(gaps).toEqual(Array.from({ length: 3 }, () => ({ down: 0, apart: 1 })));
      await expect(page.getByRole("listbox")).toHaveCount(0);
      const marked = await columns();
      await page.getByRole("button", { name: "Save" }).click();
      await expect(fresh).toHaveCount(0);
      expect(await columns()).toEqual(marked);
    });

    test("Save sends one client grant with the read revision and the accepted action per checked account", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan", { newTools: "off", known: unknownOne });
      await chip(page, "All").click();
      await row(page, "search_messages").getByRole("checkbox").click();
      await expect(note(page)).toHaveText("8 changes on 8 accounts");
      await page.getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
      const sent = await saves(page);
      expect(sent).toHaveLength(1);
      expect(await page.evaluate(() => window.ownmcpShell.attempts())).toBe(1);
      expect(sent[0]).toMatchObject({ expectedRevision: "r1", grant: { known: [...unknownOne, "search_messages"] }, edit: { removed: [] } });
      expect(sent[0].edit.accepted).toEqual(selectors.map((account) => ({ resource: { kind: "account", account, integration: "linkedin" }, names: ["search_messages"] })));
    });

    test("Cancel and Save stay in reach at the last action, and a second change can be saved", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan");
      for (const name of ["read_inbox", "view_profile"]) {
        await row(page, name).getByRole("checkbox").click();
        await page.locator("[data-action]").last().scrollIntoViewIfNeeded();
        for (const button of ["Cancel", "Save"]) await expect(page.getByRole("button", { name: button })).toBeInViewport({ ratio: 1 });
        await expect(page.getByRole("heading", { level: 1 })).toBeInViewport({ ratio: 1 });
        await page.getByRole("button", { name: "Save" }).click();
        await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
      }
      expect(await saves(page)).toHaveLength(2);
    });

    test("the page before has no Save when the user goes back during an edit", async ({ page }) => {
      await start(page, "/assistant/claude-desktop");
      await page.getByRole("main").getByRole("link", { name: /LinkedIn/ }).first().click();
      await row(page, "read_inbox").getByRole("checkbox").click();
      await expect(page.getByRole("button", { name: "Save" })).toBeVisible();
      await page.goBack();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Claude");
      await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
    });

    for (const name of ["Save", "Cancel"]) {
      test(`${name} with the keyboard leaves the focus on the heading`, async ({ page }) => {
        await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan");
        await row(page, "read_inbox").getByRole("checkbox").click();
        await page.getByRole("button", { name }).press("Enter");
        await expect(page.getByRole("button", { name })).toHaveCount(0);
        await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
      });
    }

    test("a Save that is refused keeps the focus on its button", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan");
      await row(page, "read_inbox").getByRole("checkbox").click();
      await page.evaluate(() => void Object.assign(window.ownmcpShell, { refusing: { _tag: "OutcomeUnknown" }, holding: ["client grant"] }));
      const button = page.getByRole("button", { name: "Save" });
      await button.press("Enter");
      await expect(button).toBeDisabled();
      await settle(page);
      await page.evaluate(() => window.ownmcpShell.release());
      await expect(page.getByRole("alert")).toBeVisible();
      await expect(button).toBeEnabled();
      await expect(button).toBeFocused();
    });

    test("a Save against a changed revision rebases, names the changed account and the next Save succeeds", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan");
      await row(page, "read_inbox").getByRole("checkbox").click();
      await expect(row(page, "read_inbox").getByRole("checkbox")).not.toBeChecked();
      await page.evaluate(() => {
        const access = window.ownmcpShell.access;
        const entries = access.grant.entries.map((held) => (held.kind === "account" && held.account === "alex-morgan-consulting" ? { ...held, level: "none" as const } : held));
        window.ownmcpShell.access = { ...access, revision: "r2", grant: { ...access.grant, entries } };
      });
      await page.getByRole("button", { name: "Save" }).click();
      await expect(page.getByText("alex-morgan-consulting changed outside this page.", { exact: true })).toBeVisible();
      await expect(page.getByRole("alert")).toHaveCount(0);
      await expect(row(page, "read_inbox").getByRole("checkbox")).not.toBeChecked();
      expect(await saves(page)).toEqual([]);
      await page.getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
      const sent = await saves(page);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ expectedRevision: "r2" });
      expect(sent[0].grant.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ account: "alex-morgan-consulting", level: "none" }),
          expect.objectContaining({ account: "alex-morgan", exceptions: ["read_inbox"] }),
        ]),
      );
    });

    test("messages name accounts by their label", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan", { labelled: true, inboxOff: true });
      await row(page, "view_profile").getByRole("checkbox").click();
      await expect(note(page)).toHaveText("1 change on Alex Morgan");
      await chip(page, "Alex Morgan Consulting").click();
      await expect(row(page, "read_inbox")).toContainText("On for Alex Morgan only");
      await expect(section(page, "write").locator("[data-slot=level-line]")).toHaveText("Alex Morgan has Read and write, Alex Morgan Consulting has Read only.");
      await page.evaluate(() => {
        const access = window.ownmcpShell.access;
        const entries = access.grant.entries.map((held) => (held.kind === "account" && held.account === "alex-morgan-consulting" ? { ...held, level: "none" as const } : held));
        window.ownmcpShell.access = { ...access, revision: "r2", grant: { ...access.grant, entries } };
        window.dispatchEvent(new Event("focus"));
      });
      await expect(page.getByText("Alex Morgan Consulting changed outside this page.", { exact: true })).toBeVisible();
    });

    test("the line of outside changes keeps the label of an account that is then disconnected", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan", { labelled: true });
      await row(page, "view_profile").getByRole("checkbox").click();
      await page.evaluate(() => {
        const access = window.ownmcpShell.access;
        const entries = access.grant.entries.map((held) => (held.kind === "account" && held.account === "alex-morgan-consulting" ? { ...held, level: "none" as const } : held));
        window.ownmcpShell.access = { ...access, revision: "r2", grant: { ...access.grant, entries } };
        window.dispatchEvent(new Event("focus"));
      });
      const line = page.getByText(/ changed outside this page\.$/);
      await expect(line).toHaveText("Alex Morgan Consulting changed outside this page.");
      await page.evaluate(() => {
        const access = window.ownmcpShell.access;
        window.ownmcpShell.access = { ...access, accounts: access.accounts.filter(({ selector }) => selector !== "alex-morgan-consulting") };
        window.dispatchEvent(new Event("focus"));
      });
      await expect(chip(page, "Alex Morgan Consulting")).toHaveCount(0);
      await expect(line).toHaveText("Alex Morgan Consulting changed outside this page.");
    });

    test("an edit on an account that is then disconnected leaves nothing to save", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan-consulting", { accounts: 2 });
      await row(page, "view_profile").getByRole("checkbox").click();
      await expect(note(page)).toHaveText("1 change on alex-morgan-consulting");
      await page.evaluate(() => {
        const access = window.ownmcpShell.access;
        window.ownmcpShell.access = { ...access, accounts: access.accounts.map((held) => (held.selector === "alex-morgan-consulting" ? { ...held, state: "disconnected" as const } : held)) };
        window.dispatchEvent(new Event("focus"));
      });
      await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
      await expect(page.getByText("alex-morgan-consulting", { exact: true })).toHaveCount(0);
    });

    test("turning an action off and on again leaves nothing to save", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan");
      const box = row(page, "read_inbox").getByRole("checkbox");
      await box.click();
      await expect(page.getByRole("button", { name: "Save" })).toBeVisible();
      await box.click();
      await expect(box).toBeChecked();
      await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
    });

    test("the third click restores the mix after a reread in between", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin?account=alex-morgan", { inboxOff: true });
      await chip(page, "alex-morgan-consulting").click();
      const box = row(page, "read_inbox").getByRole("checkbox");
      await expect(box).toHaveAttribute("aria-checked", "mixed");
      await box.click();
      await expect(box).toHaveAttribute("aria-checked", "true");
      await box.click();
      await expect(box).toHaveAttribute("aria-checked", "false");
      await page.evaluate(() => {
        const access = window.ownmcpShell.access;
        const linkedin = access.integrations["linkedin"];
        if (linkedin !== undefined) window.ownmcpShell.access = { ...access, integrations: { linkedin: { ...linkedin, label: "LinkedIn Pages" } } };
        window.dispatchEvent(new Event("focus"));
      });
      await expect(page.getByRole("heading", { level: 2, name: "LinkedIn Pages" })).toBeVisible();
      await box.click();
      await expect(box).toHaveAttribute("aria-checked", "mixed");
    });

    test("the heading stays busy until the integration's name arrives", async ({ page }) => {
      await page.goto("/assistant/claude-desktop");
      await running(page);
      await expect(page.locator('[data-account="linkedin/alex-morgan"]')).toContainText("Read and write");
      await page.evaluate(() => {
        window.ownmcpShell.holding = ["integration actions"];
      });
      await page.locator('[data-account="linkedin/alex-morgan"] a').click();
      await expect(page.locator("[data-location]")).toHaveAttribute("data-location", /^\/assistant\/claude-desktop\/linkedin/);
      await expect.poll(() => page.evaluate(() => window.ownmcpShell.held())).toBeGreaterThan(0);
      await expect(page.getByRole("heading", { level: 1 })).toHaveAttribute("aria-busy", "true");
      await page.evaluate(() => window.ownmcpShell.release());
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("LinkedIn");
      await expect(page.getByRole("heading", { level: 1 })).not.toHaveAttribute("aria-busy", "true");
    });

    test("the search matches names and what an action touches, and keeps sections and groups", async ({ page }) => {
      await open(page, "/assistant/claude-desktop/linkedin");
      await search(page).fill("conversations");
      await expect(page.getByText("3 actions match", { exact: true })).toBeVisible();
      await expect(section(page, "read").getByRole("heading", { level: 4, name: "Messages" })).toBeVisible();
      await expect(section(page, "write").getByRole("heading", { level: 4, name: "Messages" })).toBeVisible();
      for (const name of ["read_inbox", "search_messages", "send_message"]) await expect(row(page, name)).toBeVisible();
      await expect(row(page, "view_profile")).toHaveCount(0);
      await search(page).fill("save_job");
      await expect(page.getByText("1 action matches", { exact: true })).toBeVisible();
      await expect(section(page, "write").getByRole("heading", { level: 4, name: "Jobs" })).toBeVisible();
      await expect(row(page, "save_job")).toBeVisible();
    });
  });
}

const pages = [
  {
    name: "an integration",
    path: "/assistant/claude-desktop/linkedin?account=alex-morgan",
    control: (page: Page) => row(page, "read_inbox").getByRole("checkbox"),
    edit: (page: Page) => row(page, "read_inbox").getByRole("checkbox").click(),
    edited: (page: Page) => expect(row(page, "read_inbox").getByRole("checkbox")).not.toBeChecked(),
  },
  {
    name: "an assistant",
    path: "/assistant/claude-desktop",
    control: (page: Page) => page.getByRole("button", { name: "Read and write", exact: true }),
    edit: async (page: Page) => {
      await page.getByRole("button", { name: "Read and write", exact: true }).click();
      await page.getByRole("menuitem", { name: "No access" }).click();
    },
    edited: (page: Page) => expect(page.getByRole("button", { name: "No access", exact: true })).toBeVisible(),
  },
];

for (const { name, path, control, edit, edited } of pages) {
  test.describe(`a Save on the page of ${name}`, () => {
    const save = (page: Page) => page.getByRole("button", { name: "Save" });
    const reads = (page: Page) => page.evaluate(() => window.ownmcpShell.requests.filter((tag) => tag === "client access").length);
    const hold = (page: Page, tag: string) => page.evaluate((held) => void (window.ownmcpShell.holding = [held]), tag);

    test("outlasts a read that was asked before it and is answered after it", async ({ page }) => {
      await start(page, path);
      await expect(control(page)).toBeVisible();
      await hold(page, "client access");
      await reread(page);
      await expect.poll(() => heldReplies(page)).toBe(1);
      await edit(page);
      await save(page).click();
      await expect(save(page)).toHaveCount(0);
      await release(page);
      await settle(page);
      await edited(page);
      await expect(save(page)).toHaveCount(0);
    });

    test("lets the page read on while it waits, and keeps the draft and the locked buttons", async ({ page }) => {
      await start(page, path);
      await edit(page);
      await hold(page, "client grant");
      await save(page).click();
      await expect.poll(() => heldReplies(page)).toBe(1);
      const before = await reads(page);
      await reread(page);
      await expect.poll(() => reads(page)).toBeGreaterThan(before);
      await settle(page);
      await expect(save(page)).toBeDisabled();
      await release(page);
      await expect(save(page)).toHaveCount(0);
      await edited(page);
    });
  });
}
