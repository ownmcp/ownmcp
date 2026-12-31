import type { Page } from "@playwright/test";
import { footerOf, journeys } from "./dialogs.ts";
import { expect, expectUncovered, holdMotion, lowWindows, placeOf, resize, settle, test } from "./fixture.ts";

const windows = [["1120 by 720", { width: 1120, height: 720 }], ["600 by 480", { width: 600, height: 480 }], ...lowWindows] as const;

const buttonsOf = (page: Page) => footerOf(page).getByRole("button");

const lowerEdge = async (page: Page) => {
  const box = await page.getByRole("dialog").boundingBox();
  return box === null ? null : Math.round(box.y + box.height);
};

for (const { name, moves, steps } of journeys)
  for (const [size, viewport] of windows)
    test(`the dialog "${name}" keeps its lower edge and its buttons in view in a window of ${size}`, async ({ page }) => {
      const [first, ...later] = steps;
      const seen = async ({ leave, tells }: (typeof steps)[number]) => {
        await expect(buttonsOf(page).first()).toHaveText(leave);
        await settle(page);
        await expect(page.getByRole("dialog")).toBeInViewport({ ratio: 1 });
        for (const button of await buttonsOf(page).all()) await expect(button).toBeInViewport({ ratio: 1 });
        await expectUncovered(buttonsOf(page).first());
        if (tells !== undefined) await expect(page.getByRole("dialog").getByRole(tells)).toBeInViewport();
        return { edge: await lowerEdge(page), leaves: moves === true ? null : await placeOf(buttonsOf(page).first()) };
      };
      await first.go(page);
      await expect(buttonsOf(page).first()).toBeVisible();
      await resize(page, viewport);
      const place = await seen(first);
      for (const step of later) {
        await step.go(page);
        expect({ name: step.name, ...(await seen(step)) }).toEqual({ name: step.name, ...place });
      }
    });

for (const at of [0, 40, 80])
  test(`a growing dialog shows its text only below its logo, ${at} ms after it starts to grow`, async ({ page }) => {
    const [looks, shows] = journeys.find(({ name }) => name === "Delete the data of an account")!.steps;
    const seen = () =>
      page.getByRole("dialog").evaluate((dialog) => {
        const text = dialog.querySelector("[data-slot=scroll-area]")!;
        const { left, top, bottom } = text.getBoundingClientRect();
        const logo = dialog.querySelector("[data-slot=dialog-logo]")!.getBoundingClientRect().bottom;
        const shown = Array.from({ length: Math.floor(bottom - top) }, (_, line) => top + line).filter((y) => text.contains(document.elementFromPoint(left + 60, y)));
        return { moves: logo > top + 1, above: shown.filter((y) => y < logo - 1).length, below: shown.length > 0 };
      });
    await looks.go(page);
    await expect(buttonsOf(page).first()).toBeVisible();
    await settle(page);
    await holdMotion(page, at);
    await shows!.go(page);
    await expect.poll(seen).toEqual({ moves: true, above: 0, below: true });
    await page.evaluate(() => document.getAnimations().forEach((motion) => motion.finish()));
    await expectUncovered(page.getByRole("dialog").getByRole("heading"));
  });
