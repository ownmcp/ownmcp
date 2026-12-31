import type { Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, running, settle, test } from "../fixture.ts";
import { painted } from "./painted.ts";
import { now, type View, views } from "./views.ts";

type Wanted = { readonly names: ReadonlyArray<keyof typeof views>; readonly width: number; readonly height: number; readonly macos: boolean; readonly out: string };

const { names, width, height, macos, out }: Wanted = JSON.parse(process.env["PICTURES"] ?? "");

const userAgent = `Mozilla/5.0 (${macos ? "Macintosh; Intel Mac OS X 10_15_7" : "X11; Linux x86_64"}) AppleWebKit/605.1.15 (KHTML, like Gecko)`;

const windowButtons = () =>
  document.body.insertAdjacentHTML("beforeend", `<div style="position:fixed;left:17px;top:17px;z-index:2147483647;display:flex;gap:9px">${["#ff5f57", "#febc2e", "#28c840"].map((color) => `<i style="width:14px;height:14px;border-radius:50%;background:${color}"></i>`).join("")}</div>`);

const open = async (page: Page, { path, shows, accounts, change = {}, go }: View) => {
  await page.clock.setFixedTime(now);
  await page.goto(path);
  await page.evaluate(({ accounts, change }) => Object.assign(window.ownmcpShell, change, { access: { ...window.ownmcpShell.access, accounts } }), { accounts, change });
  await running(page);
  await go?.(page);
  await expect(page.getByText(shows, { exact: true }).first()).toBeVisible();
};

test.use({ viewport: { width, height }, userAgent, pageShadow: true });

for (const name of names)
  for (const colorScheme of ["light", "dark"] as const)
    test.describe(colorScheme, () => {
      test.use({ colorScheme });
      test(name, async ({ page }, { project }) => {
        await open(page, views[name]);
        if (macos) await page.evaluate(windowButtons);
        await page.evaluate(() => document.fonts.ready.then(() => document.activeElement instanceof HTMLElement && document.activeElement.blur()));
        await page.mouse.move(0, height - 1);
        await settle(page);
        const picture = await painted(page, await page.screenshot());
        mkdirSync(out, { recursive: true });
        const file = path.join(out, `${name}-${colorScheme}-${project.name}.png`);
        writeFileSync(file, picture);
        console.log(file);
      });
    });
