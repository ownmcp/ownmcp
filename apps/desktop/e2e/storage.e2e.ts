import type { Page } from "@playwright/test";
import { expect, running, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";
import { both, device, drive, inUse, megabytes, prepare, selectionId, stored, temporary, unreadable } from "./storage.ts";

const view = (page: Page) => ({
  total: page.getByText(/^OwnMCP uses /),
  accounts: page.getByRole("region", { name: "Your accounts" }).getByRole("listitem"),
  others: page.getByRole("region", { name: "Other" }).getByRole("listitem"),
  temporary: page.getByRole("listitem").filter({ hasText: "Temporary files" }),
  status: page.getByRole("status"),
  clear: page.getByRole("button", { name: "Clear temporary files" }),
  empty: page.getByText("No account data yet", { exact: true }),
  unread: page.getByText("Storage cannot be read right now", { exact: true }),
});

const open = async (page: Page, storage: Partial<MockedShell["storage"]>, enrolled = true) => {
  await page.goto("/settings/storage");
  await prepare(page, storage, enrolled);
  await running(page);
  return view(page);
};

const reclaims = (page: Page) => page.evaluate(() => window.ownmcpShell.reclaims);

const hold = (page: Page, ...tags: ReadonlyArray<string>) =>
  page.evaluate((held) => {
    window.ownmcpShell.holding = held;
  }, tags);

const heldReplies = (page: Page) => page.evaluate(() => window.ownmcpShell.held());

const release = (page: Page) => page.evaluate(() => window.ownmcpShell.release());

const reread = (page: Page, storage: Partial<MockedShell["storage"]>) =>
  page.evaluate((change) => {
    window.ownmcpShell.storage = { ...window.ownmcpShell.storage, ...change };
    window.dispatchEvent(new Event("focus"));
  }, storage);

const leaves = "Clearing them leaves your accounts as they are";
const clearing = "Clearing now. Your accounts stay as they are.";
const nothing = "Nothing to clear right now";
const later = "Some files are still in use. You can clear them later.";
const partly = "Some files could not be cleared.";

test.describe("what the page shows", () => {
  for (const [name, shown] of [
    ["before the device has a store", null],
    ["while the store holds no file", stored({})],
  ] as const) {
    test(`without an account, ${name}, it says that there is no account data yet`, async ({ page }) => {
      const { empty, accounts, others, total } = await open(page, { shown }, false);
      await expect(empty).toBeVisible();
      await expect(page.getByText("Your connected accounts show up here with their size.", { exact: true })).toBeVisible();
      await expect(accounts.or(others).or(total)).toHaveCount(0);
    });
  }

  test("an account added before the device has a store has an unknown size, and no total shows", async ({ page }) => {
    const { accounts, others, total, empty } = await open(page, { shown: null });
    await expect(accounts).toHaveText([/^LinkedIn.*Size unknown$/, /^WhatsApp.*Size unknown$/]);
    await expect(others).toHaveText([/^Other files.*Size unknown$/, `Temporary files${nothing}`]);
    await expect(total.or(empty)).toHaveCount(0);
  });

  test("an unreadable folder without an account is no empty page", async ({ page }) => {
    const { others, empty, total } = await open(page, { shown: stored({ other: unreadable }) }, false);
    await expect(others).toHaveText([/^Other files.*Size unknown$/, `Temporary files${nothing}`]);
    await expect(empty.or(total).or(page.getByText("Your accounts"))).toHaveCount(0);
  });

  test("stored data without temporary files shows each account with its size and offers nothing to clear", async ({ page }) => {
    const { total, accounts, others, clear } = await open(page, { shown: stored(both) });
    await expect(total).toHaveText("OwnMCP uses 310 MB on this device.");
    await expect(accounts).toHaveText(["LinkedInalex-morgan-consulting180 MB", "WhatsApp+1 415 555 0132130 MB"]);
    await expect(others).toHaveText([`Temporary files${nothing}`]);
    await expect(clear).toHaveCount(0);
    await expect(accounts.getByRole("link")).toHaveCount(2);
    await accounts.getByRole("link", { name: /^LinkedIn/ }).click();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts/linkedin-1");
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  });

  test("a disconnected account keeps its row and its size", async ({ page }) => {
    const { accounts } = await open(page, { shown: stored(both) });
    await page.evaluate(() => {
      const access = window.ownmcpShell.access;
      window.ownmcpShell.access = { ...access, accounts: access.accounts.map((held) => (held.selector === "linkedin-1" ? { ...held, label: "LinkedIn 1", state: "disconnected" as const } : held)) };
      window.dispatchEvent(new Event("focus"));
    });
    await expect(accounts).toHaveText(["LinkedInLinkedIn 1180 MB", "WhatsApp+1 415 555 0132130 MB"]);
  });

  for (const state of ["active", "disconnected"] as const)
    test(`an account whose integration is not installed keeps its row while it is ${state}, with the id of the integration and no logo, beside the other account`, async ({ page }) => {
      await page.goto("/settings/storage");
      await prepare(page, { shown: stored(both) });
      await page.evaluate((state) => {
        const access = window.ownmcpShell.access;
        const { linkedin } = access.integrations;
        window.ownmcpShell.access = { ...access, accounts: access.accounts.map((held) => (held.selector === "whatsapp-1" ? { ...held, state } : held)), integrations: linkedin === undefined ? {} : { linkedin } };
      }, state);
      await running(page);
      const { accounts, unread } = view(page);
      await expect(accounts).toHaveText(["LinkedInalex-morgan-consulting180 MB", "whatsapp+1 415 555 0132130 MB"]);
      await expect(accounts.first().locator("[data-slot=integration-logo]")).toHaveCount(1);
      await expect(accounts.last().locator("[data-slot=integration-logo]")).toHaveCount(0);
      await expect(unread).toHaveCount(0);
    });

  test("an account of unknown size makes the total a lower bound", async ({ page }) => {
    const { total, accounts } = await open(page, { shown: stored({ ...both, linkedin: unreadable, selections: temporary }) });
    await expect(accounts).toHaveText([/^LinkedIn.*Size unknown$/, /^WhatsApp.*130 MB$/]);
    await expect(total).toHaveText("OwnMCP uses at least 172 MB on this device.");
  });

  test("a temporary file of unknown size makes its row unknown, stays clearable and keeps the total a lower bound", async ({ page }) => {
    const { total, temporary: row, clear } = await open(page, { shown: stored({ ...both, selections: [...temporary, { id: selectionId("c"), apparent: unreadable }] }) });
    await expect(row).toContainText("Size unknown");
    await expect(total).toHaveText("OwnMCP uses at least 352 MB on this device.");
    await expect(clear).toBeEnabled();
  });

  test("files outside the accounts have a row without a button", async ({ page }) => {
    const { total, others } = await open(page, { shown: stored({ ...both, other: megabytes(60), selections: temporary }) });
    await expect(total).toHaveText("OwnMCP uses 412 MB on this device.");
    await expect(others).toHaveText(["Other filesSuch as files left from accounts you removed60 MB", `Temporary files${leaves}42 MBClear`]);
    await expect(others.first().getByRole("button")).toHaveCount(0);
  });
});

test.describe("Clear", () => {
  test("clears every temporary file, reads the sizes again and leaves with the last file", async ({ page }) => {
    const { total, status, clear, temporary: row } = await open(page, { shown: stored({ ...both, selections: temporary }) });
    await expect(total).toHaveText("OwnMCP uses 352 MB on this device.");
    await clear.click();
    await expect(status).toHaveText(nothing);
    await expect(total).toHaveText("OwnMCP uses 310 MB on this device.");
    await expect(row).toHaveText(`Temporary files${nothing}`);
    await expect(clear).toHaveCount(0);
    expect(await reclaims(page)).toEqual([{ selections: temporary.map(({ id }) => id) }]);
  });

  test("while it runs, the row says so and a second press sends nothing", async ({ page }) => {
    const { total, status, clear } = await open(page, { shown: stored({ ...both, selections: temporary }) });
    await hold(page, "storage reclaim");
    await clear.click();
    await expect(status).toHaveText(clearing);
    await expect(clear).toBeDisabled();
    await expect(total).toHaveText("OwnMCP uses 352 MB on this device.");
    await clear.click({ force: true });
    await clear.dispatchEvent("click");
    await clear.press("Enter");
    await release(page);
    await expect(status).toHaveText(nothing);
    expect(await reclaims(page)).toHaveLength(1);
  });

  test("sends the files of each destination in a call of their own, the second after the reply to the first", async ({ page }) => {
    const [first, second, third] = [selectionId("a"), selectionId("b"), selectionId("c")];
    const selections = [{ id: first, apparent: megabytes(30) }, { id: second, apparent: megabytes(8), destination: drive }, { id: third, apparent: megabytes(4) }];
    const { status, clear, temporary: row } = await open(page, { shown: stored({ ...both, selections }) });
    await expect(row).toContainText("42 MB");
    await hold(page, "storage reclaim");
    await clear.click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    expect(await reclaims(page)).toEqual([{ selections: [first, third] }]);
    await release(page);
    await expect(status).toHaveText(nothing);
    expect(await reclaims(page)).toEqual([{ selections: [first, third] }, { selections: [second] }]);
  });

  for (const [name, kept, text] of [
    ["a file in use can be cleared later", "Leased", later],
    ["a file that stays for another reason could not be cleared", "Replaced", partly],
    ["a file the engine could not finish could not be cleared", "remaining", partly],
  ] as const) {
    test(`${name}, and the button follows what is left`, async ({ page }) => {
      const { total, status, clear, temporary: row } = await open(page, { shown: stored({ ...both, selections: temporary }), keeps: { [inUse]: kept } });
      await clear.click();
      await expect(status).toHaveText(text);
      await expect(row).toContainText("12 MB");
      await expect(total).toHaveText("OwnMCP uses 322 MB on this device.");
      await expect(clear).toBeEnabled();
      await clear.click();
      await expect.poll(() => reclaims(page)).toEqual([{ selections: temporary.map(({ id }) => id) }, { selections: [inUse] }]);
    });
  }

  test("a destination that refuses after another one was cleared leaves a partial result", async ({ page }) => {
    const selections = [{ id: selectionId("a"), apparent: megabytes(30) }, { id: inUse, apparent: megabytes(12), destination: drive }];
    const { status, clear, temporary: row } = await open(page, { shown: stored({ ...both, selections }), refusals: { [drive]: { _tag: "GrantDenied" } } });
    await clear.click();
    await expect(status).toHaveText(partly);
    await expect(row).toContainText("12 MB");
    await expect(clear).toBeEnabled();
  });

  test("a refused call says why, and the button stays usable", async ({ page }) => {
    const { status, clear, total } = await open(page, { shown: stored({ ...both, selections: temporary }), refusals: { [device]: { _tag: "GrantDenied" } } });
    await clear.click();
    await expect(status).toHaveText('Clearing temporary files did not finish. OwnMCP itself is not allowed to do this. You can change this in Settings on the "App access" page.');
    await expect(total).toHaveText("OwnMCP uses 352 MB on this device.");
    await expect(clear).toBeEnabled();
    await page.evaluate(() => {
      window.ownmcpShell.storage = { ...window.ownmcpShell.storage, refusals: {} };
    });
    await clear.click();
    await expect(status).toHaveText(nothing);
  });

  test("a store that is locked on Clear keeps the sizes and disables the button until the store can be read", async ({ page }) => {
    const shown = stored({ ...both, selections: temporary });
    const { status, clear, total, unread } = await open(page, { shown, refusals: { [device]: { _tag: "StoreLocked" } } });
    await expect(clear).toBeEnabled();
    await page.evaluate(() => {
      window.ownmcpShell.storage = { ...window.ownmcpShell.storage, unread: { _tag: "StoreLocked" } };
    });
    await clear.click();
    await expect(status).toHaveText("Nothing was cleared. OwnMCP cannot open your data. Quit OwnMCP and open it again.");
    await expect(clear).toBeDisabled();
    await expect(total).toHaveText("OwnMCP uses 352 MB on this device.");
    await expect(unread).toHaveCount(0);
    await reread(page, { unread: null, refusals: {} });
    await expect(clear).toBeEnabled();
    await expect(status).toHaveText(leaves);
  });

  test("a locked keyring on Clear keeps the sizes and the button, and the next Clear works after the unlock", async ({ page }) => {
    const { status, clear, total, unread } = await open(page, { shown: stored({ ...both, selections: temporary }), refusals: { [device]: { _tag: "StoreLocked", keyringLocked: true } } });
    await clear.click();
    await expect(status).toHaveText('Nothing was cleared. Your device\'s keychain or keyring is locked, so unlock it first. You can select "Clear" to try again.');
    await expect(total).toHaveText("OwnMCP uses 352 MB on this device.");
    await expect(unread).toHaveCount(0);
    await expect(clear).toBeEnabled();
    await page.evaluate(() => {
      window.ownmcpShell.storage = { ...window.ownmcpShell.storage, refusals: {} };
    });
    await clear.click();
    await expect(status).toHaveText(nothing);
  });

  test("a partial result stays through a reread of the same files and leaves once the files change", async ({ page }) => {
    const { status, clear, total } = await open(page, { shown: stored({ ...both, selections: temporary }), keeps: { [inUse]: "Leased" } });
    await clear.click();
    await expect(status).toHaveText(later);
    await reread(page, { shown: stored({ ...both, linkedin: megabytes(200), selections: temporary.slice(1) }) });
    await expect(total).toHaveText("OwnMCP uses 342 MB on this device.");
    await expect(status).toHaveText(later);
    await reread(page, { shown: stored({ ...both, selections: temporary.slice(0, 1) }) });
    await expect(status).toHaveText(leaves);
  });
});

test.describe("a page that cannot be read", () => {
  for (const [name, error, text] of [
    ["a locked store", { _tag: "StoreLocked" }, "OwnMCP cannot open your data. Quit OwnMCP and open it again."],
    ["a locked keyring", { _tag: "StoreLocked", keyringLocked: true }, "Your device's keychain or keyring is locked, so unlock it first. This page loads again every minute and when you return to the window."],
    ["another error", { _tag: "CarrierUnavailable" }, "A part of OwnMCP is missing. Install OwnMCP again on your device."],
  ] as const) {
    test(`${name} shows its text in place of the sizes`, async ({ page }) => {
      const { unread, accounts, others, total } = await open(page, { shown: stored(both), unread: error });
      await expect(unread).toBeVisible();
      await expect(page.getByText(text, { exact: true })).toBeVisible();
      await expect(accounts.or(others).or(total)).toHaveCount(0);
      await reread(page, { unread: null });
      await expect(total).toHaveText("OwnMCP uses 310 MB on this device.");
      await expect(unread).toHaveCount(0);
    });
  }

  test("a locked keyring is named once", async ({ page }) => {
    const { unread } = await open(page, { shown: stored(both), unread: { _tag: "StoreLocked", keyringLocked: true } });
    await expect(unread).toBeVisible();
    expect((await page.locator("body").innerText()).split("keychain or keyring").length - 1).toBe(1);
  });

  test("a read that fails after a clear replaces the old sizes", async ({ page }) => {
    const { clear, unread, total, status } = await open(page, { shown: stored({ ...both, selections: temporary }) });
    await hold(page, "storage reclaim");
    await clear.click();
    await expect(status).toHaveText(clearing);
    await page.evaluate(() => {
      window.ownmcpShell.storage = { ...window.ownmcpShell.storage, unread: { _tag: "CarrierUnavailable" } };
    });
    await release(page);
    await expect(unread).toBeVisible();
    await expect(total).toHaveCount(0);
  });
});

test.describe("the engine", () => {
  const phase = (page: Page, next: string) => page.evaluate((to) => window.ownmcpShell.phase({ phase: to, since: Date.now(), episode: 1, version: "0.1.0" }), next);

  test("a page opened while the engine starts shows no sizes and no failure until the first answer", async ({ page }) => {
    await page.goto("/settings/storage");
    await prepare(page, { shown: stored(both) });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const { unread, empty, total } = view(page);
    await expect(unread.or(empty).or(total)).toHaveCount(0);
    expect(await page.evaluate(() => window.ownmcpShell.refused())).toBe(0);
    await running(page);
    await expect(total).toHaveText("OwnMCP uses 310 MB on this device.");
  });

  test("a page opened while the engine is stopped says that storage cannot be read", async ({ page }) => {
    await page.goto("/settings/storage");
    await phase(page, "stopped");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(view(page).unread).toBeVisible();
    await expect(page.getByRole("alert")).toHaveText("Storage cannot be read right nowThis page cannot load while the engine is stopped. Open Settings to restart it.");
  });

  for (const next of ["stopped", "restarting"]) {
    test(`an engine that goes ${next} keeps the sizes, disables Clear and reads again once it runs`, async ({ page }) => {
      const { clear, total, unread } = await open(page, { shown: stored({ ...both, selections: temporary }) });
      await expect(clear).toBeEnabled();
      await expect.poll(() => page.evaluate(() => window.ownmcpShell.requests)).toContain("integration list");
      await phase(page, next);
      await expect(clear).toBeDisabled();
      const before = await page.evaluate(() => {
        window.ownmcpShell.answering = false;
        window.dispatchEvent(new Event("focus"));
        return window.ownmcpShell.refused();
      });
      await settle(page);
      await expect.poll(() => page.evaluate(() => window.ownmcpShell.refused())).toBe(before);
      await expect(total).toHaveText("OwnMCP uses 352 MB on this device.");
      await expect(unread).toHaveCount(0);
      await prepare(page, { shown: stored({ ...both, selections: temporary.slice(1) }) });
      await running(page);
      await expect(total).toHaveText("OwnMCP uses 322 MB on this device.");
      await expect(clear).toBeEnabled();
    });
  }
});

test.describe("the way to the page", () => {
  test("Settings links to it, its header links back, and the sidebar keeps Settings selected", async ({ page }) => {
    await page.goto("/settings");
    const row = page.getByRole("link", { name: "Storage What OwnMCP keeps on this device" });
    await row.click();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings/storage");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Storage");
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    await expect(page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
    await page.getByRole("banner").or(page.locator("header")).getByRole("link", { name: "Settings" }).click();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  });

  test("the app opens it again as the saved place", async ({ page }) => {
    await page.goto("/settings");
    await page.getByRole("link", { name: "Storage What OwnMCP keeps on this device" }).click();
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("ownmcp.view") ?? "{}").location)).toBe("/settings/storage");
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Storage");
  });

  test("an ownmcp link opens it", async ({ page }) => {
    await page.addInitScript(() => {
      window.ownmcpShell.links = [[1, "ownmcp://settings/storage"]];
    });
    await page.goto("/");
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings/storage");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Storage");
  });
});

test.describe("the keyboard and a screen reader", () => {
  test("each group has the name of its heading, each size is part of its row, and the button names what it clears", async ({ page }) => {
    const { clear } = await open(page, { shown: stored({ ...both, other: megabytes(60), selections: temporary }) });
    await expect(clear).toHaveText("Clear");
    await expect(page.locator("[data-location]")).toMatchAriaSnapshot(`
      - paragraph: OwnMCP uses 412 MB on this device.
      - region "Your accounts":
        - heading "Your accounts" [level=2]
        - list:
          - listitem:
            - link "LinkedIn alex-morgan-consulting 180 MB":
              - paragraph: LinkedIn
              - paragraph: alex-morgan-consulting
              - text: 180 MB
          - listitem:
            - link "WhatsApp +1 415 555 0132 130 MB":
              - paragraph: WhatsApp
              - paragraph: +1 415 555 0132
              - text: 130 MB
      - region "Other":
        - heading "Other" [level=2]
        - list:
          - listitem:
            - paragraph: Other files
            - paragraph: Such as files left from accounts you removed
            - text: 60 MB
          - listitem:
            - paragraph: Temporary files
            - status: Clearing them leaves your accounts as they are
            - text: 42 MB
            - button "Clear temporary files"
    `);
  });

  test("the text under Temporary files changes inside one live region", async ({ page }) => {
    const { clear, status } = await open(page, { shown: stored({ ...both, selections: temporary }), keeps: { [inUse]: "Leased" } });
    await expect(status).toHaveText(leaves);
    const said = await status.evaluateHandle((region) => {
      const texts: string[] = [];
      new MutationObserver(() => texts.push(region.textContent ?? "")).observe(region, { childList: true, characterData: true, subtree: true });
      return texts;
    });
    await clear.click();
    await expect(status).toHaveText(later);
    expect(await said.jsonValue()).toEqual([clearing, later]);
  });

  test("after a press, focus stays on the disabled button, on the button of a partial result, and in the row once the button leaves", async ({ page }) => {
    const { clear, status, temporary: row } = await open(page, { shown: stored({ ...both, selections: temporary }), keeps: { [inUse]: "Leased" } });
    await clear.focus();
    await hold(page, "storage reclaim");
    await page.keyboard.press("Enter");
    await expect(status).toHaveText(clearing);
    await expect(clear).toBeDisabled();
    await expect(clear).toBeFocused();
    await release(page);
    await expect(status).toHaveText(later);
    await expect(clear).toBeFocused();
    await page.evaluate(() => {
      window.ownmcpShell.storage = { ...window.ownmcpShell.storage, keeps: {} };
    });
    await page.keyboard.press("Space");
    await expect(status).toHaveText(nothing);
    await expect(clear).toHaveCount(0);
    await expect(row).toBeFocused();
  });

  test("a read that fails while a clear waits for its turn leaves the row and its focus in place", async ({ page }) => {
    const { clear, status, unread, temporary: row } = await open(page, { shown: stored({ ...both, selections: temporary }) });
    await clear.focus();
    await hold(page, "storage show");
    await reread(page, { unread: { _tag: "CarrierUnavailable" } });
    await expect.poll(() => heldReplies(page)).toBe(1);
    await page.keyboard.press("Enter");
    await expect(status).toHaveText(clearing);
    await page.evaluate(() => {
      window.ownmcpShell.storage = { ...window.ownmcpShell.storage, unread: null };
      window.ownmcpShell.release();
      window.ownmcpShell.holding = ["storage reclaim"];
    });
    await expect.poll(() => heldReplies(page)).toBe(1);
    await expect(unread).toHaveCount(0);
    await expect(status).toHaveText(clearing);
    await expect(clear).toBeFocused();
    await release(page);
    await expect(status).toHaveText(nothing);
    await expect(row).toBeFocused();
  });

  test("a clear leaves focus alone once the user moved it out of the row", async ({ page }) => {
    const { clear, status } = await open(page, { shown: stored({ ...both, selections: temporary }) });
    await clear.focus();
    await hold(page, "storage reclaim");
    await page.keyboard.press("Enter");
    await expect(status).toHaveText(clearing);
    const back = page.locator("header").getByRole("link", { name: "Settings" });
    await back.focus();
    await release(page);
    await expect(status).toHaveText(nothing);
    await expect(back).toBeFocused();
  });

  test("clearing the last stored file moves focus from its row to the text that replaces the rows", async ({ page }) => {
    const { clear, empty } = await open(page, { shown: stored({ selections: temporary }) }, false);
    await clear.focus();
    await page.keyboard.press("Enter");
    await expect(empty).toBeVisible();
    await expect(page.locator(":focus")).toContainText("No account data yet");
  });
});
