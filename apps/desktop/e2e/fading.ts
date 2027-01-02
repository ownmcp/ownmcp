import { expect, type Locator, type Page } from "@playwright/test";

export const fadesOut = async (page: Page, parts: Locator, count: number, close: () => Promise<unknown>) => {
  await expect(parts).toHaveCount(count);
  const nodes = await parts.elementHandles();
  const strengths = await page.evaluateHandle(async (nodes) => {
    await Promise.all(nodes.flatMap((node) => (node instanceof Element ? node.getAnimations().map(({ finished }) => finished) : [])));
    const seen = nodes.map((): number[] => []);
    const look = () => {
      const drawn = nodes.map((node) => node instanceof Element && node.getClientRects().length > 0);
      nodes.forEach((node, index) => {
        if (drawn[index] === true && node instanceof Element) seen[index]?.push(Number(getComputedStyle(node).opacity));
      });
      if (drawn.includes(true)) requestAnimationFrame(look);
    };
    look();
    return seen;
  }, nodes);
  await close();
  await expect(parts).toHaveCount(0);
  for (const seen of await strengths.jsonValue()) {
    expect(seen[0]).toBe(1);
    expect(seen).toEqual(seen.toSorted((a, b) => b - a));
  }
};
