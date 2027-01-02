import type { Locator, Page } from "@playwright/test";
import { account, enroll, reread, set } from "./accounts.ts";
import { expect, resize, running, settle, test } from "./fixture.ts";
import { closing } from "./shell.ts";

const wide = { width: 1120, height: 720 };
const narrow = { width: 600, height: 720 };
const curve = "cubic-bezier(0.32, 0.72, 0, 1)";
const panelLeft = [
  ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2" }],
  ["path", { d: "M9 3v18" }],
];

const shell = (page: Page) => ({
  opener: page.getByRole("button", { name: "Sidebar" }),
  sidebar: page.locator('[data-slot="sidebar"]'),
  container: page.locator('[data-slot="sidebar-container"]'),
  controlled: page.locator("#sidebar"),
  link: page.locator('nav[aria-label="Sections"] a').first(),
  inset: page.locator('[data-slot="sidebar-inset"]'),
  panel: page.locator('[data-slot="sidebar-panel"]'),
  header: page.locator('[data-slot="sidebar-panel"] header'),
  divider: page.locator('[data-slot="sidebar-panel"] header [data-slot="separator"]'),
  title: page.locator('[data-slot="sidebar-panel"] header h1'),
  edge: page.getByRole("separator", { name: "Sidebar width" }),
  backdrop: page.locator('[data-slot="sidebar-backdrop"]'),
  dot: page.locator('[data-slot="sidebar-attention"]'),
  count: page.locator('[data-slot="sidebar-menu-badge"]'),
  accounts: page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Integrations", exact: true }),
});

const toggle = async (page: Page) => {
  await shell(page).opener.click();
  await settle(page);
};

const box = async (locator: Locator) => {
  const found = await locator.boundingBox();
  if (found === null) throw new Error("The element has no box.");
  return found;
};

const shellAnimations = (page: Page) =>
  page.evaluate(
    () =>
      document.getAnimations().filter((animation) => {
        const target = animation.effect instanceof KeyframeEffect ? animation.effect.target : null;
        return target instanceof HTMLElement && ["sidebar-container", "sidebar-gap", "sidebar-inset", "sidebar"].includes(target.dataset["slot"] ?? "");
      }).length,
  );

const style = (locator: Locator, property: string) => locator.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

const shadows = async (locator: Locator) => (await style(locator, "box-shadow")).split(/,\s*(?=rgba?\()/).filter((layer) => !layer.startsWith("rgba(0, 0, 0, 0)"));

const separate = async (page: Page) => {
  const { sidebar, panel } = shell(page);
  const [side, main] = [await box(sidebar), await box(panel)];
  return side.x + side.width <= main.x;
};

const focusInsideSidebar = (page: Page) => page.evaluate(() => document.activeElement?.closest('[data-slot="sidebar"]') != null);

const travelReachesSidebar = async (page: Page, key: "Tab" | "Shift+Tab") => {
  const reached: boolean[] = [];
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press(key);
    reached.push(await focusInsideSidebar(page));
  }
  return reached.some(Boolean);
};

const travelReachesInset = async (page: Page) => {
  const reached: boolean[] = [];
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press("Tab");
    reached.push(await page.evaluate(() => document.activeElement?.closest('[data-slot="sidebar-inset"]') != null));
  }
  return reached.some(Boolean);
};

const expectClosedForReaders = async (page: Page) => {
  const { opener } = shell(page);
  expect(await page.locator("nav a").evaluateAll((links) => links.filter((link) => link.closest("[inert]") === null && link.checkVisibility({ visibilityProperty: true })).length)).toBe(0);
  await expect(opener).toHaveAccessibleName("Sidebar");
  await expect(opener).toHaveAttribute("aria-expanded", "false");
  await expect(opener).toHaveAttribute("aria-controls", "sidebar");
};

const openFloating = async (page: Page) => {
  await resize(page, narrow);
  await toggle(page);
  await expect(page.getByRole("dialog", { name: "Sidebar" })).toBeVisible();
};

test.describe("the design width", () => {
  test("768 px keeps the docked sidebar and 767 px closes it", async ({ page }) => {
    const { sidebar, panel, header } = shell(page);
    await resize(page, { width: 768, height: 720 });
    await expect(sidebar).toHaveAttribute("data-mode", "docked");
    expect(await box(sidebar)).toMatchObject({ x: 0, width: 288 });
    expect(await separate(page)).toBe(true);
    await resize(page, { width: 767, height: 720 });
    await expect(page.getByRole("dialog", { name: "Sidebar" })).toBeHidden();
    await expect(sidebar).toHaveAttribute("data-mode", "floating");
    expect(await box(panel)).toEqual({ x: 0, y: 0, width: 767, height: 720 });
    expect(await box(header)).toEqual({ x: 0, y: 0, width: 767, height: 48 });
  });

  test("a sidebar open before the window narrows is open again at 1120 px", async ({ page }) => {
    await resize(page, narrow);
    await resize(page, wide);
    await expect(shell(page).opener).toHaveAttribute("aria-expanded", "true");
    expect(await separate(page)).toBe(true);
  });

  test("a sidebar closed before the window narrows stays closed after a floating open", async ({ page }) => {
    await toggle(page);
    await openFloating(page);
    await page.keyboard.press("Escape");
    await settle(page);
    await resize(page, wide);
    await expect(shell(page).opener).toHaveAttribute("aria-expanded", "false");
    expect(await box(shell(page).panel)).toEqual({ x: 0, y: 0, ...wide });
  });

  test("below 768 px the open sidebar floats above a dimming backdrop without blur, and the panel keeps the window", async ({ page }) => {
    await openFloating(page);
    const { controlled, panel, backdrop } = shell(page);
    const area = await box(controlled);
    expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest("#sidebar") != null, [area.x + area.width / 2, area.y + area.height / 2] as const)).toBe(true);
    expect(await page.evaluate(() => document.elementFromPoint(innerWidth - 20, innerHeight / 2)?.closest('[data-slot="sidebar-backdrop"]') != null)).toBe(true);
    expect(await box(panel)).toEqual({ x: 0, y: 0, ...narrow });
    expect(await style(backdrop, "backdrop-filter")).toBe("none");
    const scrim = (await style(backdrop, "background-color")).match(/[\d.]+/g)?.map(Number) ?? [];
    expect(scrim[3] ?? 1).toBeGreaterThan(0);
  });

  test("a click aimed at the page behind the floating sidebar reaches nothing", async ({ page }) => {
    await openFloating(page);
    await shell(page).panel.evaluate((panel) => panel.addEventListener("click", () => panel.setAttribute("data-hit", "")));
    await page.mouse.click(520, 300);
    await expect(shell(page).panel).not.toHaveAttribute("data-hit");
  });

  test("a Tab aimed at the page behind the floating sidebar reaches nothing", async ({ page }) => {
    await openFloating(page);
    expect(await travelReachesInset(page)).toBe(false);
  });

  test("a click on the backdrop closes the floating sidebar and returns focus to the opener", async ({ page }) => {
    await openFloating(page);
    await page.mouse.click(520, 300);
    await settle(page);
    await expect(page.getByRole("dialog", { name: "Sidebar" })).toBeHidden();
    await expect(shell(page).opener).toBeFocused();
  });

  for (const [way, close] of [
    ["Escape", (page: Page) => page.keyboard.press("Escape")],
    ["a backdrop click", (page: Page) => page.mouse.click(520, 300)],
  ] as const) {
    test(`${way} after a click on the empty floating sidebar returns focus to the opener`, async ({ page }) => {
      await openFloating(page);
      const area = await box(shell(page).controlled);
      await page.mouse.click(area.x + area.width / 2, area.y + area.height / 2);
      await close(page);
      await settle(page);
      await expect(page.getByRole("dialog", { name: "Sidebar" })).toBeHidden();
      await expect(shell(page).opener).toBeFocused();
    });
  }
});

test.describe("the manual close", () => {
  test("Tab and Shift+Tab reach no nav link after the keyboard close", async ({ page }) => {
    await shell(page).link.focus();
    await page.keyboard.press("ControlOrMeta+b");
    await settle(page);
    expect(await travelReachesSidebar(page, "Tab")).toBe(false);
    await shell(page).opener.focus();
    expect(await travelReachesSidebar(page, "Shift+Tab")).toBe(false);
  });

  test("readers find the opener and no nav entry after the keyboard close", async ({ page }) => {
    await shell(page).link.focus();
    await page.keyboard.press("ControlOrMeta+b");
    await settle(page);
    await expectClosedForReaders(page);
  });

  test("the opener names the sidebar it controls, docked and floating", async ({ page }) => {
    const { opener, controlled } = shell(page);
    await expect(controlled).toHaveAttribute("data-slot", "sidebar-inner");
    await expect(opener).toHaveAttribute("aria-controls", "sidebar");
    await expect(opener).toHaveAttribute("aria-expanded", "true");
    await openFloating(page);
    await expect(controlled).toHaveAttribute("role", "dialog");
    await expect(opener).toHaveAttribute("aria-controls", "sidebar");
    await expect(opener).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await settle(page);
    await expect(opener).toHaveAttribute("aria-expanded", "false");
  });

  test("the opener toggles on Enter and on Space", async ({ page }) => {
    const { opener, sidebar } = shell(page);
    await opener.focus();
    await page.keyboard.press("Enter");
    await settle(page);
    await expect(opener).toHaveAttribute("aria-expanded", "false");
    await expect(sidebar).toHaveAttribute("data-state", "collapsed");
    await page.keyboard.press("Space");
    await settle(page);
    await expect(opener).toHaveAttribute("aria-expanded", "true");
    await expect(sidebar).toHaveAttribute("data-state", "expanded");
  });
});

test.describe("the resize close", () => {
  test("Tab and Shift+Tab reach no nav link after the resize close", async ({ page }) => {
    await shell(page).link.focus();
    await resize(page, { width: 767, height: 720 });
    expect(await travelReachesSidebar(page, "Tab")).toBe(false);
    await shell(page).opener.focus();
    expect(await travelReachesSidebar(page, "Shift+Tab")).toBe(false);
  });

  test("readers find the opener and no nav entry after the resize close", async ({ page }) => {
    await shell(page).link.focus();
    await resize(page, { width: 767, height: 720 });
    await expectClosedForReaders(page);
  });
});


test.describe("the panel", () => {
  test.use({ pageShadow: true });

  for (const width of [208, 288, 384]) {
    test(`the open panel starts right of a ${width} px sidebar and never covers it`, async ({ page }) => {
      const { edge, panel } = shell(page);
      await edge.focus();
      if (width !== 288) await page.keyboard.press(width === 208 ? "Home" : "End");
      await expect(edge).toHaveAttribute("aria-valuenow", String(width));
      await settle(page);
      expect(await separate(page)).toBe(true);
      expect((await box(panel)).x).toBe(width);
    });
  }

  test("the closed panel fills the window without corners or shadow", async ({ page }) => {
    await toggle(page);
    const { panel, inset, header } = shell(page);
    expect(await box(panel)).toEqual({ x: 0, y: 0, ...wide });
    expect(await box(header)).toEqual({ x: 0, y: 0, width: 1120, height: 48 });
    expect(await style(inset, "border-top-left-radius")).toBe("0px");
    expect(await shadows(inset)).toEqual([]);
  });

  test("the opener, divider and title keep their order and move left by the sidebar's width", async ({ page }) => {
    const { opener, divider, title } = shell(page);
    const places = async () => [(await box(opener)).x, (await box(divider)).x, (await box(title)).x];
    const open = await places();
    expect(open).toEqual([...open].sort((a, b) => a - b));
    await toggle(page);
    expect((await places()).map((place, index) => (open[index] ?? 0) - place)).toEqual([288, 288, 288]);
  });
});

test.describe("the opener icon", () => {
  test("the opener draws lucide panel-left open and closed", async ({ page }) => {
    const drawn = () =>
      shell(page).opener.evaluate((opener) =>
        [...(opener.querySelector("svg")?.children ?? [])].map((child) => [
          child.tagName,
          Object.fromEntries(child.getAttributeNames().filter((name) => name !== "class").map((name) => [name, child.getAttribute(name)])),
        ]),
      );
    expect(await drawn()).toEqual(panelLeft);
    await toggle(page);
    expect(await drawn()).toEqual(panelLeft);
  });
});

test.describe("the motion", () => {
  test("the sidebar opens in 380 ms and closes in 320 ms on the starter's curve", async ({ page }) => {
    const { container, inset } = shell(page);
    const gap = page.locator('[data-slot="sidebar-gap"]');
    for (const open of [true, false]) {
      for (const part of [container, gap, inset]) {
        expect(await style(part, "transition-duration")).toBe(open ? "0.38s" : "0.32s");
        expect(await style(part, "transition-timing-function")).toBe(curve);
      }
      if (open) await toggle(page);
    }
  });

  for (const drawing of ["every frame", "no frame during the motion"]) {
    test(`the closing panel lies between its open and closed place halfway through on a computer that draws ${drawing}`, async ({ page }) => {
      if (drawing !== "every frame")
        await page.evaluate(() => {
          const block = () => {
            const end = performance.now() + 400;
            while (performance.now() < end);
          };
          const stall = () => {
            setTimeout(block);
            requestAnimationFrame(stall);
          };
          requestAnimationFrame(stall);
        });
      const trace = await closing(page);
      expect(trace).toMatchObject({ sidebar: 288, open: { x: 288 }, closed: { x: 0, y: 0, width: 1120 } });
      expect(trace["between"]).toBe(1);
    });
  }

  test("under reduced motion the sidebar closes and opens in one step", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    for (const slot of ["sidebar-container", "sidebar-gap", "sidebar-inset"]) expect(await style(page.locator(`[data-slot="${slot}"]`), "transition-duration")).toBe("0s");
    expect((await closing(page))["between"]).toBe(0);
  });

  test("under reduced motion the floating sidebar opens and closes without a transition", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await resize(page, narrow);
    await page.evaluate(() => {
      const root = document.documentElement;
      root.dataset["sheetRuns"] = "0";
      document.addEventListener("transitionrun", (event) => {
        if (event.target instanceof HTMLElement && event.target.id === "sidebar") root.dataset["sheetRuns"] = String(Number(root.dataset["sheetRuns"]) + 1);
      });
    });
    await toggle(page);
    await expect(page.getByRole("dialog", { name: "Sidebar" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Sidebar" })).toBeHidden();
    await settle(page);
    await expect(page.locator("html")).toHaveAttribute("data-sheet-runs", "0");
  });

  test("no shell animation runs at rest after a toggle in either motion mode", async ({ page }) => {
    await toggle(page);
    await toggle(page);
    expect(await shellAnimations(page)).toBe(0);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await toggle(page);
    expect(await shellAnimations(page)).toBe(0);
  });
});

test.describe("the edge", () => {
  test("the sidebar opens at 288 px on a fresh start", async ({ page }) => {
    const { sidebar, edge } = shell(page);
    expect((await box(sidebar)).width).toBe(288);
    await expect(edge).toHaveAttribute("aria-valuenow", "288");
    await expect(edge).toHaveAttribute("aria-valuemin", "208");
    await expect(edge).toHaveAttribute("aria-valuemax", "384");
  });

  test("a drag on the edge stops at 384 and 208 px, and the width survives a reload", async ({ page }) => {
    const { sidebar, edge } = shell(page);
    const grip = await box(edge);
    await page.mouse.move(grip.x + grip.width / 2, 300);
    await page.mouse.down();
    await page.mouse.move(700, 300, { steps: 4 });
    await expect(edge).toHaveAttribute("aria-valuenow", "384");
    expect((await box(sidebar)).width).toBe(384);
    expect(await style(shell(page).container, "transition-duration")).toBe("0s");
    await page.mouse.move(40, 300, { steps: 4 });
    await expect(edge).toHaveAttribute("aria-valuenow", "208");
    expect((await box(sidebar)).width).toBe(208);
    await page.mouse.move(272, 300, { steps: 4 });
    await page.mouse.up();
    await expect(edge).toHaveAttribute("aria-valuenow", "272");
    await settle(page);
    expect((await box(sidebar)).width).toBe(272);
    await page.reload();
    await settle(page);
    expect((await box(sidebar)).width).toBe(272);
    expect((await box(shell(page).panel)).x).toBe(272);
  });

  test("the line around the corners of the page leaves the page to the pointer", async ({ page }) => {
    const { edge, panel } = shell(page);
    const grip = await box(edge);
    const { x, height } = await box(panel);
    await page.mouse.move(grip.x + grip.width / 2, height / 2);
    const reached = await page.evaluate(
      ({ x, y }) => Array.from({ length: 16 }, (_, at) => document.elementFromPoint(x + at, y)?.getAttribute("role") === "separator").lastIndexOf(true) + 1,
      { x, y: height / 2 },
    );
    expect(reached).toBe(grip.x + grip.width - x);
  });

  test("arrow keys move the edge by 16 px, and Home and End stop at 208 and 384 px", async ({ page }) => {
    const { sidebar, edge } = shell(page);
    await edge.focus();
    for (const [key, width] of [["ArrowLeft", 272], ["Home", 208], ["ArrowLeft", 208], ["End", 384], ["ArrowRight", 384]] as const) {
      await page.keyboard.press(key);
      await expect(edge).toHaveAttribute("aria-valuenow", String(width));
      await settle(page);
      expect((await box(sidebar)).width).toBe(width);
    }
  });

  test("a close during a drag keeps the width and the next open and close move at full length", async ({ page }) => {
    const { sidebar, edge, container } = shell(page);
    const grip = await box(edge);
    await page.mouse.move(grip.x + grip.width / 2, 300);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2 + 16, 300, { steps: 2 });
    await page.keyboard.press("ControlOrMeta+b");
    await page.mouse.up();
    await settle(page);
    await toggle(page);
    expect((await box(sidebar)).width).toBe(304);
    expect(await style(container, "transition-duration")).toBe("0.38s");
    await toggle(page);
    expect(await style(container, "transition-duration")).toBe("0.32s");
  });

  test("a drag that a narrowing window ends without a pointer release keeps the full motion once the window is wide again", async ({ page }) => {
    const { edge, container } = shell(page);
    const grip = await box(edge);
    await page.evaluate(() => {
      for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) window.addEventListener(type, (event) => event.stopImmediatePropagation(), { capture: true });
    });
    await page.mouse.move(grip.x + grip.width / 2, 300);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2 + 16, 300, { steps: 2 });
    await resize(page, narrow);
    await expect(shell(page).sidebar).toHaveAttribute("data-mode", "floating");
    await page.mouse.up();
    await resize(page, wide);
    await expect(shell(page).opener).toHaveAttribute("aria-expanded", "true");
    expect(await style(container, "transition-duration")).toBe("0.38s");
  });

  test("the shortcut moves focus from the edge to the opener when it closes the sidebar", async ({ page }) => {
    await shell(page).edge.focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ControlOrMeta+b");
    await settle(page);
    await expect(shell(page).opener).toBeFocused();
  });

  test("the shortcut moves focus to the opener for a person who reached the edge while the page opened", async ({ page }) => {
    await page.addInitScript(() => {
      const insertBefore = Node.prototype.insertBefore;
      Node.prototype.insertBefore = function <T extends Node>(this: Node, node: T, before: Node | null) {
        const inserted = insertBefore.call(this, node, before);
        const edge = document.querySelector<HTMLElement>('[data-slot="sidebar-edge"]');
        if (edge !== null) {
          Node.prototype.insertBefore = insertBefore;
          edge.focus();
        }
        return inserted as T;
      };
    });
    await page.goto("/");
    const { edge, opener } = shell(page);
    await expect(page.getByText("MacBook Pro")).toBeVisible();
    await expect(edge).toBeFocused();
    await page.keyboard.press("ControlOrMeta+b");
    await expect(opener).toHaveAttribute("aria-expanded", "false");
    await expect(opener).toBeFocused();
  });

  for (const { does, key, control, name, value } of [
    { does: "End widens the sidebar", key: "End", control: "edge", name: "aria-valuenow", value: "384" },
    { does: "the shortcut closes the sidebar", key: "b", control: "opener", name: "aria-expanded", value: "false" },
  ] as const) {
    test(`${does} for a person who presses it as soon as the page shows`, async ({ page }) => {
      await page.addInitScript((pressed) => {
        const insertBefore = Node.prototype.insertBefore;
        const now = performance.now.bind(performance);
        let ahead = 0;
        performance.now = () => now() + (ahead += 10);
        Node.prototype.insertBefore = function <T extends Node>(this: Node, node: T, before: Node | null) {
          const inserted = insertBefore.call(this, node, before);
          const edge = document.querySelector<HTMLElement>('[data-slot="sidebar-edge"]');
          if (edge !== null) {
            Node.prototype.insertBefore = insertBefore;
            edge.focus();
            queueMicrotask(() => {
              performance.now = now;
              edge.dispatchEvent(new KeyboardEvent("keydown", { key: pressed, ctrlKey: pressed === "b", bubbles: true }));
            });
          }
          return inserted as T;
        };
      }, key);
      await page.goto("/");
      await expect(shell(page)[control]).toHaveAttribute(name, value);
    });
  }

  for (const { way, close } of [
    { way: "the shortcut", close: (page: Page) => page.keyboard.press("ControlOrMeta+b") },
    { way: "a narrow window", close: (page: Page) => page.setViewportSize(narrow) },
  ]) {
    test(`${way} moves focus from a link to the opener when many frames pass before the sidebar closes`, async ({ page }) => {
      const { link, opener } = shell(page);
      await link.focus();
      await page.evaluate(() => {
        const draw = window.requestAnimationFrame.bind(window);
        let early = 30;
        window.requestAnimationFrame = (callback) => {
          if (early === 0) return draw(callback);
          early -= 1;
          queueMicrotask(() => callback(performance.now()));
          return 0;
        };
        draw(function next() {
          draw(next);
        });
      });
      await close(page);
      await expect(opener).toHaveAttribute("aria-expanded", "false");
      await settle(page);
      await expect(opener).toBeFocused();
    });
  }

  test("the opener still closes the sidebar after a resize, and the closed sidebar has no edge", async ({ page }) => {
    const { opener, edge, sidebar } = shell(page);
    await edge.focus();
    await page.keyboard.press("End");
    await toggle(page);
    await expect(opener).toHaveAttribute("aria-expanded", "false");
    await expect(sidebar).toHaveAttribute("data-state", "collapsed");
    await expect(edge).toHaveCount(0);
    expect(await box(shell(page).panel)).toEqual({ x: 0, y: 0, ...wide });
  });
});

const states = ["signedOut", "checkpoint"] as const;

const fine = [account("fine", "fine", "linkedin", "active"), account("paused", "paused", "linkedin", "paused"), account("left", "left", "whatsapp", "disconnected")];

const needing = async (page: Page, count: number) => {
  await enroll(page, [...fine, ...Array.from({ length: count }, (_, at) => account(`need-${at}`, `need-${at}`, "linkedin", states[at % 2] ?? "signedOut"))]);
  await reread(page);
};

test.describe("the accounts that need a sign-in", () => {
  test("have their number beside Integrations on every page, as many as Activity has entries", async ({ page }) => {
    const { accounts, count } = shell(page);
    await page.goto("/settings");
    await enroll(page, fine);
    await running(page);
    await needing(page, 2);
    for (const name of ["Settings", "Assistants", "Inbox", "Integrations", "Activity"]) {
      await page.getByRole("link", { name, exact: true }).click();
      await expect(page.locator("h1")).toHaveText(name);
      await expect(count.locator("[aria-hidden=true]")).toHaveText(["", "2"]);
      await expect(accounts).toHaveAccessibleDescription("2 accounts need a sign-in");
    }
    await expect(page.locator("[data-part=needs]").getByRole("listitem")).toHaveCount(2);
  });

  test("lose the number once they are fine again, and while the accounts do not load", async ({ page }) => {
    const { accounts, count } = shell(page);
    await running(page);
    await needing(page, 1);
    await expect(accounts).toHaveAccessibleDescription("1 account needs a sign-in");
    await set(page, { accountsFailing: { _tag: "OutcomeUnknown" } });
    await reread(page);
    await expect(count).toHaveCount(0);
    await set(page, { accountsFailing: null });
    await reread(page);
    await expect(count).toHaveCount(1);
    await needing(page, 0);
    await expect(count).toHaveCount(0);
    await expect(accounts).toHaveAccessibleDescription("");
  });

  test("put a dot on the closed opener, which names the number", async ({ page }) => {
    const { opener, dot } = shell(page);
    await running(page);
    await toggle(page);
    for (const [count, name] of [
      [0, "Sidebar"],
      [1, "Sidebar, 1 account needs a sign-in"],
      [2, "Sidebar, 2 accounts need a sign-in"],
      [0, "Sidebar"],
    ] as const) {
      await needing(page, count);
      await expect(opener).toHaveAccessibleName(name);
      await expect(dot).toHaveCount(count === 0 ? 0 : 1);
    }
  });

  for (const size of [wide, narrow])
    test(`leave the opener with the dot to open the sidebar alone at ${size.width} px`, async ({ page }) => {
      const { opener, dot, count } = shell(page);
      await page.goto("/settings");
      await running(page);
      if (size === wide) await toggle(page);
      else await resize(page, size);
      await needing(page, 1);
      await expect(dot).toBeVisible();
      await toggle(page);
      await expect(opener).toHaveAttribute("aria-expanded", "true");
      await expect(count).toBeVisible();
      await expect(dot).toHaveCount(0);
      await expect(opener).toHaveAttribute("aria-label", "Sidebar");
      await expect(page).toHaveURL(/\/settings$/u);
    });

  test("have the dot on the opener's top right corner", async ({ page }) => {
    await running(page);
    await toggle(page);
    await needing(page, 1);
    await expect(shell(page).dot).toBeVisible();
    await settle(page);
    const [dot, opener] = [await box(shell(page).dot), await box(shell(page).opener)];
    expect(dot.x).toBeGreaterThanOrEqual(opener.x + opener.width / 2);
    expect(dot.x + dot.width).toBeLessThanOrEqual(opener.x + opener.width);
    expect(dot.y).toBeGreaterThanOrEqual(opener.y);
    expect(dot.y + dot.height).toBeLessThanOrEqual(opener.y + opener.height / 2);
  });

  test("fade the dot in once the docked or the floating sidebar has closed", async ({ page }) => {
    const { container, dot, count } = shell(page);
    const sheet = page.locator('[data-slot="sidebar"][data-mobile="true"]');
    await running(page);
    await needing(page, 1);
    await expect(count).toBeVisible();
    await toggle(page);
    expect([await style(dot, "animation-delay"), await style(container, "transition-duration")]).toEqual(["0.32s", "0.32s"]);
    await resize(page, narrow);
    await toggle(page);
    const closes = await style(sheet, "transition-duration");
    await page.keyboard.press("Escape");
    expect([await style(dot, "animation-delay"), closes]).toEqual(["0.2s", "0.2s"]);
  });
});
