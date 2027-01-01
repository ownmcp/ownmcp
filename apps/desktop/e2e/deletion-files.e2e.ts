import type { Page } from "@playwright/test";
import type { AccountFiles, ClassResult, FilesHeld } from "@ownmcp.dev/contracts/account-data";
import type { AccountState } from "@ownmcp.dev/contracts/grant";
import { account, enroll, enter, heldReplies, release, reread, set } from "./accounts.ts";
import { expect, running, settle, test } from "./fixture.ts";

const folder = "/Volumes/Archive/OwnMCP/linkedin-1";

const name = "IMG-20261204-WA0007.jpg";

type Saved = Omit<AccountFiles, "account">;

const none: Saved = { folder, files: 0, bytes: 0, others: "none", choice: null, deletion: null };

const many: Saved = { ...none, files: 214, bytes: 1_840_000_000 };

const folderHeld: FilesHeld = { held: "folder", folder, files: 214, bytes: 1_840_000_000 };

const fileHeld = (files: number, bytes: number): FilesHeld => ({ held: "file", name, folder, files, bytes });

const erased: ReadonlyArray<ClassResult> = [{ name: "browser", result: "erased" }, { name: "mirror", result: "erased" }];

const locked: ReadonlyArray<ClassResult> = [{ name: "browser", result: "erased" }, { name: "mirror", result: "held", cause: "locked" }];

const lost = { _tag: "OutcomeUnknown" } as const;

const away = "If your files are on an external drive, connect it before you delete the data.";

const view = (page: Page) => {
  const dialog = page.getByRole("dialog");
  const button = (label: string) => dialog.getByRole("button", { name: label, exact: true });
  return {
    dialog,
    button,
    body: dialog.locator("[data-slot=scroll-area]"),
    confirm: dialog.getByRole("button", { name: /^(Remove and delete|Delete) data$/ }),
    open: button("Open folder"),
    keep: dialog.getByRole("checkbox", { name: "Keep the files in this folder", exact: true }),
    use: page.locator("[data-location] [data-part=use]"),
    show: page.locator("[data-part=use]").getByRole("button", { name: "Show files", exact: true }),
    again: page.locator("[data-part=use]").getByRole("button", { name: "Try again", exact: true }),
    done: page.getByRole("group", { name: "Account deleted from this device. alex-morgan on LinkedIn", exact: true }),
    notice: page.locator("[data-part=done]"),
  };
};

const load = async (page: Page, state: AccountState, files: Saved) => {
  await page.goto("/accounts/linkedin-1");
  await set(page, { files });
  await enroll(page, [account("linkedin-1", "alex-morgan", "linkedin", state)]);
  await running(page);
  await expect(page.locator("[data-location] [data-slot=badge]")).toBeVisible();
  return view(page);
};

const pick = async (page: Page) => {
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete data on this device", exact: true }).click();
  await expect(view(page).dialog).toBeVisible();
};

const ask = async (page: Page, state: AccountState, files: Saved) => {
  const shown = await load(page, state, files);
  await pick(page);
  return shown;
};

const sent = (page: Page) => page.evaluate(() => window.ownmcpShell.deletions);

const request = (files: "delete" | "keep") => ({ account: "linkedin-1", files });

const asked = (page: Page, tag: string) => page.evaluate((wanted) => window.ownmcpShell.requests.filter((other) => other === wanted).length, tag);

const press = async (page: Page, files: Saved, held: FilesHeld, classes = erased) => {
  const shown = await ask(page, "disconnected", files);
  await expect(shown.confirm).toBeEnabled();
  await settle(page);
  await set(page, { deletion: { state: "deleting", classes, files: held } });
  await shown.confirm.click();
  await expect.poll(() => sent(page)).toHaveLength(1);
  return shown;
};

test.describe("the dialog before the press", () => {
  const all = "Saved messages, profiles and files, and the sign-in. This cannot be undone.";

  for (const [title, files, first, deleted, forgets] of [
    ["many files", many, "214 saved files1.8 GB", all, "OwnMCP no longer knows them after this."],
    ["one file", { ...none, files: 1, bytes: 2_400_000 }, "1 saved file2 MB", all, "OwnMCP no longer knows them after this."],
    ["files that only the person put there", { ...none, others: "some" }, "Folder of this account", "Saved messages and profiles, the files in this folder, and the sign-in. This cannot be undone.", "Only you can delete them after this."],
  ] as const) {
    for (const [state, terms] of [
      ["active", ["Ends", "Deleted", "Stays", "Later"]],
      ["disconnected", ["Deleted", "Stays", "Later"]],
    ] as const) {
      test(`names ${title} of an account that is ${state}, and its button deletes them`, async ({ page }) => {
        const { dialog, body, confirm, done } = await ask(page, state, files);
        await expect(body).toContainText(`${first}Open folderKeep the files in this folderFiles you put in this folder are deleted too.Move out what you want to keep.${away}`);
        await expect(dialog.getByRole("term")).toHaveText([...terms]);
        await expect(dialog.getByRole("definition").nth(terms.length - 3)).toHaveText(deleted);
        await confirm.click();
        await expect(done).toBeVisible();
        expect(await sent(page)).toEqual([request("delete")]);
        expect(await asked(page, "account delete-data")).toBe(0);
      });

      test(`with the tick keeps ${title} of an account that is ${state}, and says so`, async ({ page }) => {
        const { dialog, body, keep, confirm, done } = await ask(page, state, files);
        await expect(keep).not.toBeChecked();
        await page.getByText("Keep the files in this folder", { exact: true }).click();
        await expect(keep).toBeChecked();
        await expect(dialog.getByRole("status").filter({ hasText: "stay" })).toHaveText(`All files in this folder stay.${forgets}`);
        await expect(body).not.toContainText("are deleted too");
        await expect(body).not.toContainText("external drive");
        await expect(dialog.getByRole("definition").nth(terms.length - 3)).toHaveText("Saved messages and profiles, and the sign-in. This cannot be undone.");
        await expect(dialog.getByRole("definition").nth(terms.length - 2)).toHaveText("The files, and your account on LinkedIn. OwnMCP also keeps the limits, the active times, a record of changes, and which assistants could use it.");
        await set(page, { deletion: { state: "erased", classes: erased, files: folderHeld } });
        await confirm.click();
        await expect(done).toBeVisible();
        await expect(dialog).toHaveCount(0);
        expect(await sent(page)).toEqual([request("keep")]);
      });
    }
  }

  for (const [title, leave] of [
    ["Cancel", (page: Page) => page.getByRole("button", { name: "Cancel", exact: true }).click()],
    ["Escape", (page: Page) => page.keyboard.press("Escape")],
    [
      "a list that closed it",
      async (page: Page) => {
        await enroll(page, [account("linkedin-1", "alex-morgan", "linkedin", "active")]);
        await reread(page);
      },
    ],
  ] as const) {
    test(`has an empty checkbox again after ${title}, and its button deletes the files`, async ({ page }) => {
      const { dialog, keep, confirm, done } = await ask(page, "disconnected", many);
      await keep.focus();
      await page.keyboard.press("Space");
      await expect(keep).toBeChecked();
      await leave(page);
      await expect(dialog).toHaveCount(0);
      await pick(page);
      await expect(keep).not.toBeChecked();
      await confirm.click();
      await expect(done).toBeVisible();
      expect(await sent(page)).toEqual([request("delete")]);
    });
  }

  test("keeps the tick when the window gets the focus back", async ({ page }) => {
    const { body, keep, confirm, done } = await ask(page, "disconnected", many);
    await keep.click();
    await set(page, { files: { ...none, files: 3, bytes: 7_100_000 } });
    await reread(page);
    await expect(body).toContainText("3 saved files7 MB");
    await expect(keep).toBeChecked();
    await confirm.click();
    await expect(done).toBeVisible();
    expect(await sent(page)).toEqual([request("keep")]);
  });

  test("keeps the tick while OwnMCP cannot see the files for a moment", async ({ page }) => {
    const { body, keep, confirm, done } = await ask(page, "disconnected", many);
    await keep.click();
    await set(page, { filesFailing: lost });
    await reread(page);
    await expect(body).toContainText("OwnMCP cannot see if this folder has files.");
    await set(page, { filesFailing: null });
    await reread(page);
    await expect(keep).toBeChecked();
    await confirm.click();
    await expect(done).toBeVisible();
    expect(await sent(page)).toEqual([request("keep")]);
  });

  test("takes the tick away together with the box, and names later files without it", async ({ page }) => {
    const { keep, confirm, done } = await ask(page, "disconnected", many);
    await keep.click();
    await expect(keep).toBeChecked();
    await set(page, { files: none });
    await reread(page);
    await expect(keep).toHaveCount(0);
    await set(page, { files: many });
    await reread(page);
    await expect(keep).not.toBeChecked();
    await confirm.click();
    await expect(done).toBeVisible();
    expect(await sent(page)).toEqual([request("delete")]);
  });

  test("names recordings beside the files", async ({ page }) => {
    const { dialog, keep } = await load(page, "disconnected", many);
    await set(page, { recorded: [{ account: "linkedin-1", bytes: 640, opens: true }] });
    await pick(page);
    await expect(dialog).toContainText("Saved messages, profiles, recordings and files, and the sign-in. This cannot be undone.");
    await keep.click();
    await expect(dialog).toContainText("Saved messages and profiles, recordings, and the sign-in. This cannot be undone.");
    await set(page, { files: { ...none, others: "some" } });
    await reread(page);
    await expect(keep).toBeChecked();
    await keep.click();
    await expect(dialog).toContainText("Saved messages and profiles, recordings, the files in this folder, and the sign-in. This cannot be undone.");
  });

  test("of an account without files has no box, and its button keeps what may come later", async ({ page }) => {
    const { body, open, confirm, done } = await ask(page, "disconnected", none);
    await expect(confirm).toBeEnabled();
    await expect(open).toHaveCount(0);
    await expect(body).toHaveText(/^Delete the data of this account\?alex-morgan on LinkedInDeletedSaved messages and profiles, and the sign-in\. This cannot be undone\./);
    await confirm.click();
    await expect(done).toBeVisible();
    expect(await sent(page)).toEqual([request("keep")]);
  });

  test("looks for files before anyone can delete", async ({ page }) => {
    const { dialog, open, confirm } = await load(page, "disconnected", many);
    await set(page, { holding: ["account files"] });
    await pick(page);
    await expect(dialog.getByRole("status")).toHaveText("Looking for saved files");
    await expect(confirm).toBeDisabled();
    await release(page);
    await expect(open).toBeVisible();
    await expect(confirm).toBeEnabled();
    await expect(dialog).not.toContainText("Looking for saved files");
  });

  for (const [title, change, path] of [
    ["the folder cannot be read", { files: { ...none, others: "unknown" } }, folder],
    ["the question fails", { files: many, filesFailing: lost }, ""],
    ["the answer stays out", { files: many, holding: ["account files"] }, ""],
  ] as const) {
    test(`says that it cannot see the files when ${title}, and its button keeps them`, async ({ page }) => {
      const { body, confirm, done } = await load(page, "disconnected", none);
      await set(page, change);
      await pick(page);
      await expect(body).toContainText(`Folder of this account${path}Open folderOwnMCP cannot see if this folder has files.Files in it stay there.${away}`);
      await expect(body).toContainText("Saved messages and profiles, and the sign-in. This cannot be undone.");
      await expect(confirm).toBeEnabled();
      await confirm.click();
      await expect(done).toBeVisible();
      expect(await sent(page)).toEqual([request("keep")]);
    });
  }

  test("says that the files stay when an open deletion already keeps them, and its button keeps them", async ({ page }) => {
    const { body, keep, confirm, done } = await ask(page, "disconnected", { ...none, others: "some", choice: "keep" });
    await expect(keep).toHaveCount(0);
    await expect(body).toContainText("Open folderAll files in this folder stay.Deleted");
    await confirm.click();
    await expect(done).toBeVisible();
    expect(await sent(page)).toEqual([request("keep")]);
  });

  test("reads number and size again when the window gets the focus back", async ({ page }) => {
    const { body, open } = await ask(page, "active", many);
    await expect(body).toContainText("214 saved files1.8 GB");
    await set(page, { files: { ...none, files: 3, bytes: 7_100_000 } });
    await reread(page);
    await expect(body).toContainText("3 saved files7 MB");
    await set(page, { files: none });
    await reread(page);
    await expect(open).toHaveCount(0);
  });

  for (const [title, hold, let_go] of [
    ["the mouse", (page: Page) => page.mouse.down(), (page: Page) => page.mouse.up()],
    ["Space", (page: Page) => page.keyboard.down("Space"), (page: Page) => page.keyboard.up("Space")],
  ] as const) {
    test(`that begins to name files under a button that ${title} holds deletes nothing on the release`, async ({ page }) => {
      const { dialog, confirm, open } = await ask(page, "disconnected", none);
      await expect(confirm).toBeEnabled();
      await settle(page);
      await confirm.hover();
      await confirm.focus();
      await hold(page);
      await page.addStyleTag({ content: "[data-slot=dialog-footer] { position: fixed; inset: auto 0 0 }" });
      await confirm.hover();
      await set(page, { files: many });
      await reread(page);
      await expect(open).toBeVisible();
      await let_go(page);
      await settle(page);
      await expect(dialog).toBeVisible();
      await expect(dialog).toBeFocused();
      expect(await sent(page)).toEqual([]);
    });
  }

  for (const [title, before] of [
    ["an empty folder", { files: none }],
    ["a folder that it could not see", { files: many, filesFailing: lost }],
  ] as const) {
    test(`that begins to name files after ${title} takes no press on its button for a second`, async ({ page }) => {
      await page.clock.install();
      const { confirm, keep, done } = await load(page, "disconnected", none);
      await set(page, before);
      await pick(page);
      await expect(confirm).toBeEnabled();
      await settle(page);
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
      await set(page, { files: many, filesFailing: null });
      await reread(page);
      await expect
        .poll(
          async () => {
            await page.clock.runFor(10);
            return keep.isVisible();
          },
          { intervals: [20] },
        )
        .toBe(true);
      await expect(confirm).toBeDisabled();
      await page.clock.runFor(800);
      await confirm.focus();
      await page.keyboard.press("Enter");
      await expect(confirm).toBeDisabled();
      expect(await sent(page)).toEqual([]);
      await page.clock.runFor(300);
      await expect(confirm).toBeEnabled();
      await keep.click();
      await keep.click();
      await expect(confirm).toBeEnabled();
      await page.clock.resume();
      await confirm.click();
      await expect(done).toBeVisible();
      expect(await sent(page)).toEqual([request("delete")]);
    });
  }

  test("opens the folder with the account alone, once for a double click, and stays open", async ({ page }) => {
    const { dialog, open } = await ask(page, "active", many);
    await settle(page);
    await set(page, { holding: ["account open-folder"] });
    await open.dblclick();
    await expect(open).toBeDisabled();
    await release(page);
    await expect(open).toBeEnabled();
    await expect(dialog).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.ownmcpShell.folderRequests)).toEqual([{ account: "linkedin-1" }]);
  });

  for (const [title, answer, line] of [
    ["cannot be reached", { result: "unreachable" }, "OwnMCP cannot reach this folder."],
    ["does not open", { result: "failed" }, "This folder did not open."],
    ["gets no answer", { refused: lost }, "This folder did not open."],
  ] as const) {
    test(`says in one line that the folder ${title}, and a new press takes the line back`, async ({ page }) => {
      const { dialog, body, open } = await ask(page, "active", many);
      await set(page, { folder: answer });
      await open.click();
      await expect(dialog.getByRole("status").filter({ hasText: line })).toHaveText(line);
      await expect(body).toContainText(`Keep the files in this folder${line}Files you put in this folder are deleted too.`);
      await set(page, { folder: { result: "opened" } });
      await open.click();
      await expect(dialog).not.toContainText(line);
    });
  }

  test("is asked of the engine only for an account whose data someone wants to delete", async ({ page }) => {
    const { confirm } = await load(page, "active", many);
    await settle(page);
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Remove account", exact: true }).click();
    await settle(page);
    expect(await asked(page, "account files")).toBe(0);
    await page.keyboard.press("Escape");
    await pick(page);
    await expect(confirm).toBeEnabled();
    expect(await asked(page, "account files")).toBe(1);
  });
});

test.describe("a folder that cannot be reached", () => {
  test("opens the dialog with its path after the press, and Keep waiting leaves a way back", async ({ page }) => {
    const { dialog, body, button, show, use } = await press(page, many, folderHeld);
    await expect(dialog).toHaveAccessibleName("The files are not deleted yet");
    await expect(dialog).toHaveAccessibleDescription("alex-morgan on LinkedIn");
    await expect(dialog).toBeFocused();
    await expect(body).toHaveText(
      `The files are not deleted yetalex-morgan on LinkedIn214 saved files${folder}Try againOwnMCP cannot reach this folder.The deletion goes on by itself once the folder is back. If it is on another drive, connect the drive.DeletedSaved messages and profiles, and the sign-in.`,
    );
    await button("Keep waiting").click();
    await expect(dialog).toHaveCount(0);
    await expect(use).toHaveText("The files are not deleted yetOwnMCP cannot reach their folder.Show files");
    await expect(show).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveAccessibleName("The files are not deleted yet");
    expect(await sent(page)).toEqual([request("delete")]);
  });

  test("with one file speaks of one file", async ({ page }) => {
    const { dialog, body, button } = await press(page, { ...none, files: 1, bytes: 2_400_000 }, { ...folderHeld, files: 1, bytes: 2_400_000 });
    await expect(dialog).toHaveAccessibleName("The file is not deleted yet");
    await expect(body).toContainText(`1 saved file${folder}Try again`);
    await button("Delete without the file").click();
    await expect(dialog).toHaveAccessibleName("Delete this account without its file?");
    await expect(body).toHaveText(`Delete this account without its file?alex-morgan on LinkedInOwnMCP will not delete 1 saved file${folder}OwnMCP no longer knows it after this. If it still exists, only you can delete it.`);
  });

  test("with files of the person alone gives no number", async ({ page }) => {
    const { body, button } = await press(page, { ...none, others: "some" }, { ...folderHeld, files: 0, bytes: 0 });
    await expect(body).toContainText(`Folder of this account${folder}Try again`);
    await button("Delete without the files").click();
    await expect(body).toContainText(`OwnMCP will not delete files in this folder${folder}`);
  });

  test("names under Deleted only what the engine reports as deleted", async ({ page }) => {
    const { dialog } = await press(page, many, folderHeld, locked);
    await expect(dialog.getByRole("definition")).toHaveText(["The sign-in."]);
  });

  test("tries again in the open dialog, says so, and ends with the account gone", async ({ page }) => {
    const { dialog, button, done } = await press(page, many, folderHeld);
    await expect(button("Try again")).toBeEnabled();
    await settle(page);
    await set(page, { holding: ["account delete"] });
    await button("Try again").focus();
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("status").filter({ hasText: "Trying again now." })).toBeVisible();
    await expect(button("Try again")).toBeDisabled();
    await expect(button("Try again")).toBeFocused();
    await expect(button("Delete without the files")).toBeDisabled();
    await release(page);
    await expect(dialog.getByRole("status").filter({ hasText: "OwnMCP cannot reach this folder." })).toBeVisible();
    await expect(button("Try again")).toBeEnabled();
    expect(await sent(page)).toEqual([request("delete"), request("delete")]);
    await set(page, { deletion: { state: "erased", classes: erased } });
    await button("Try again").click();
    await expect(done).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(done).toBeFocused();
    expect(await sent(page)).toEqual([request("delete"), request("delete"), request("delete")]);
  });

  test("closes the dialog when a new try fails, and the page says why", async ({ page }) => {
    const { dialog, button, use } = await press(page, many, folderHeld);
    await expect(button("Try again")).toBeEnabled();
    await set(page, { files: { ...many, choice: "delete", deletion: folderHeld }, deletion: { refused: { _tag: "StorageFull", store: "accounts", limit: "volume" } } });
    const reads = await asked(page, "account files");
    await reread(page);
    await expect.poll(() => asked(page, "account files")).toBeGreaterThan(reads);
    await settle(page);
    await button("Try again").click();
    await expect(dialog).toHaveCount(0);
    await expect(use).toContainText("Deleting its data did not finish");
  });

  test("closes the dialog once the folder is back and the engine went on by itself", async ({ page }) => {
    const { dialog } = await press(page, many, folderHeld, locked);
    await expect(dialog).toBeVisible();
    await set(page, { files: { ...none, choice: "delete" } });
    await reread(page);
    await expect(dialog).toHaveCount(0);
    await expect(view(page).use).toContainText("Your keyring is locked");
  });

  test("closes the dialog when the folder was back in the millisecond of the answer", async ({ page }) => {
    const { dialog, confirm } = await ask(page, "disconnected", many);
    await expect(confirm).toBeEnabled();
    await settle(page);
    await set(page, { deletion: { state: "deleting", classes: locked, files: folderHeld }, holding: ["account delete"] });
    await confirm.click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await set(page, { files: { ...none, choice: "delete" } });
    await page.evaluate(() => {
      const still = performance.now();
      performance.now = () => still;
    });
    await release(page);
    await expect(dialog).toHaveCount(0);
    await expect(view(page).use).toContainText("Your keyring is locked");
  });

  test("offers no press while the engine restarts", async ({ page }) => {
    const { button } = await press(page, many, folderHeld);
    await expect(button("Try again")).toBeEnabled();
    await enter(page, "restarting");
    await expect(button("Try again")).toBeDisabled();
    await expect(button("Delete without the files")).toBeDisabled();
    await running(page);
    await expect(button("Try again")).toBeEnabled();
  });

  test("opens no dialog on a page that the person left and came back to", async ({ page }) => {
    const { dialog, confirm, show } = await ask(page, "disconnected", many);
    await set(page, { deletion: { state: "deleting", classes: erased, files: folderHeld }, holding: ["account delete"] });
    await confirm.click();
    await expect.poll(() => heldReplies(page)).toBe(1);
    await page.locator("header").getByRole("link", { name: "Integrations" }).click();
    await release(page);
    await page.getByRole("link", { name: /alex-morgan/ }).click();
    await expect(show).toBeVisible();
    await settle(page);
    await expect(dialog).toHaveCount(0);
  });
});

test.describe("the data that the page lists while other data holds the deletion", () => {
  const stays = "Saved messages and profilesStill on this deviceSign-in and browserDeleted";

  const answered = async (page: Page, files: Saved, { keeps = false, held }: { readonly keeps?: boolean; readonly held?: FilesHeld } = {}) => {
    const shown = await ask(page, "disconnected", files);
    await expect(shown.confirm).toBeEnabled();
    if (keeps) await shown.keep.click();
    await set(page, { deletion: { state: "deleting", classes: locked, kept: keeps, ...(held === undefined ? {} : { files: held }) } });
    await shown.confirm.click();
    return { ...shown, data: page.getByRole("region", { name: "Data on this device" }) };
  };

  for (const [title, files, keeps, row] of [
    ["names deleted files", many, false, "FilesDeleted"],
    ["names kept files", many, true, "FilesKept"],
    ["names no files where there were none", none, false, ""],
  ] as const) {
    test(title, async ({ page }) => {
      const { data } = await answered(page, files, { keeps });
      await expect(data).toHaveText(`Data on this device${stays}${row}OwnMCP also tries again by itself every 30 seconds.`);
    });
  }

  for (const [title, files, row] of [
    ["names saved files", many, "FilesStill on this device"],
    ["names files that only the person put there", { ...none, others: "some" }, "FilesStill on this device"],
    ["names no files of an account without any", none, ""],
  ] as const) {
    test(`${title} when an open key change let nothing be deleted`, async ({ page }) => {
      const { confirm } = await ask(page, "disconnected", files);
      await expect(confirm).toBeEnabled();
      await set(page, { deletion: { state: "disconnected", classes: [{ name: "browser", result: "held", cause: "rotationOpen" }, { name: "mirror", result: "held", cause: "rotationOpen" }] } });
      await confirm.click();
      await expect(page.getByRole("region", { name: "Data on this device" })).toHaveText(`Data on this deviceSaved messages and profilesStill on this deviceSign-in and browserStill on this device${row}`);
    });
  }

  test("names files that are still there, and gives their reason once", async ({ page }) => {
    const { data, use } = await answered(page, many, { held: fileHeld(1, 2_400_000) });
    await expect(data).toContainText(`${stays}FilesStill on this device`);
    await expect(use.getByRole("status")).toHaveText(["Your device did not let OwnMCP delete it.", /./]);
  });

  test("never says that it deletes files which the person decided to leave", async ({ page }) => {
    const { data, button } = await answered(page, many, { held: fileHeld(1, 2_400_000) });
    await button("Delete without the file").click();
    await set(page, { holding: ["account delete"] });
    await button("Delete anyway").click();
    await expect(data).toHaveText("Data on this deviceSaved messages and profilesDeletingSign-in and browserDeletedFilesStill on this device");
  });

  test("keeps its row of files during another try", async ({ page }) => {
    const { data, again } = await answered(page, many, { keeps: true });
    await expect(data).toContainText("FilesKept");
    await set(page, { holding: ["account delete"] });
    await again.click();
    await expect(data).toHaveText("Data on this deviceSaved messages and profilesDeletingSign-in and browserDeletedFilesKept");
  });
});

test.describe("a file that cannot be deleted", () => {
  test("is named with its size and the way to its folder", async ({ page }) => {
    const { dialog, body, button, use } = await press(page, many, fileHeld(1, 2_400_000));
    await expect(dialog).toHaveAccessibleName("One file is not deleted yet");
    await expect(body).toHaveText(`One file is not deleted yetalex-morgan on LinkedIn${name}2 MBOpen folderYour device did not let OwnMCP delete it.Quit programs that may use it, then try again.DeletedThe other 213 files, saved messages and profiles, and the sign-in.`);
    await expect(use).toContainText("One file is not deleted yetYour device did not let OwnMCP delete it.");
    await button("Open folder").click();
    await expect.poll(() => page.evaluate(() => window.ownmcpShell.folderRequests)).toEqual([{ account: "linkedin-1" }]);
    await set(page, { deletion: { state: "deleting", classes: erased, files: folderHeld } });
    await button("Try again").click();
    await expect(dialog).toHaveAccessibleName("The files are not deleted yet");
    expect(await sent(page)).toEqual([request("delete"), request("delete")]);
  });

  test("stands first for all files that stayed", async ({ page }) => {
    const { dialog, body, button } = await press(page, many, fileHeld(3, 7_100_000));
    await expect(dialog).toHaveAccessibleName("3 files are not deleted yet");
    await expect(body).toHaveText(`3 files are not deleted yetalex-morgan on LinkedIn${name}and 2 more, 7 MBOpen folderYour device did not let OwnMCP delete them.Quit programs that may use them, then try again.DeletedThe other 211 files, saved messages and profiles, and the sign-in.`);
    await button("Delete without the files").click();
    await expect(body).toContainText(`3 saved files stay${folder}OwnMCP no longer knows them after this. Only you can delete them then.`);
  });

  for (const [count, box, title, rest, stays] of [
    [1, "1 saved file", "One file is not deleted yet", "", "1 saved file stays"],
    [3, "3 saved files", "3 files are not deleted yet", "and 2 more", "3 saved files stay"],
  ] as const) {
    test(`of ${count} without a known size gives the number alone`, async ({ page }) => {
      const { dialog, body, confirm, button } = await ask(page, "disconnected", { ...none, files: count });
      await expect(body).toContainText(`${box}Open folder`);
      await expect(confirm).toBeEnabled();
      await settle(page);
      await set(page, { deletion: { state: "deleting", classes: erased, files: fileHeld(count, 0) } });
      await confirm.click();
      await expect(dialog).toHaveAccessibleName(title);
      await expect(body).toContainText(`${name}${rest}Open folder`);
      await button(count === 1 ? "Delete without the file" : "Delete without the files").click();
      await expect(body).toContainText(`${stays}${folder}`);
    });
  }

  test("starts one deletion for a double click whose answer comes at once", async ({ page }) => {
    const { confirm, button } = await ask(page, "disconnected", many);
    await expect(confirm).toBeEnabled();
    await settle(page);
    await set(page, { deletion: { state: "deleting", classes: erased, files: fileHeld(1, 2_400_000) } });
    await confirm.dblclick();
    await expect(button("Try again")).toBeEnabled();
    await settle(page);
    expect(await sent(page)).toEqual([request("delete")]);
  });

  test("tries once for a double click whose answer comes between its presses", async ({ page }) => {
    const { button } = await press(page, many, fileHeld(1, 2_400_000));
    const again = button("Try again");
    await expect(again).toBeEnabled();
    await settle(page);
    await again.click();
    await expect.poll(() => sent(page)).toEqual([request("delete"), request("delete")]);
    await expect(again).toBeEnabled();
    await settle(page);
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await settle(page);
    expect(await sent(page)).toEqual([request("delete"), request("delete")]);
  });
});

test.describe("the way out", () => {
  test("names what stays and where, starts with the focus on the dialog, and keeps the files", async ({ page }) => {
    const { dialog, body, button, done } = await press(page, many, folderHeld);
    await expect(button("Delete without the files")).toBeEnabled();
    await settle(page);
    await button("Delete without the files").dblclick();
    await expect(dialog).toHaveAccessibleName("Delete this account without its files?");
    await expect(body).toHaveText(`Delete this account without its files?alex-morgan on LinkedInOwnMCP will not delete 214 saved files${folder}OwnMCP no longer knows them after this. If they still exist, only you can delete them.`);
    await expect(dialog).toBeFocused();
    await page.keyboard.press("Enter");
    await settle(page);
    await expect(dialog).toHaveAccessibleName("Delete this account without its files?");
    expect(await sent(page)).toEqual([request("delete")]);
    await set(page, { deletion: { state: "erased", classes: erased } });
    await page.keyboard.press("Tab");
    await expect(button("Keep waiting")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(button("Delete anyway")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(done).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(await sent(page)).toEqual([request("delete"), request("keep")]);
  });

  test("is gone after Keep waiting, and the dialog starts with the files again", async ({ page }) => {
    const { dialog, button, show } = await press(page, many, folderHeld);
    await button("Delete without the files").click();
    await button("Keep waiting").click();
    await expect(dialog).toHaveCount(0);
    await show.click();
    await expect(dialog).toHaveAccessibleName("The files are not deleted yet");
    expect(await sent(page)).toEqual([request("delete")]);
  });
});

test.describe("after a restart of the window", () => {
  for (const [title, held, name] of [
    ["the folder", folderHeld, "The files are not deleted yet"],
    ["the file", fileHeld(1, 2_400_000), "One file is not deleted yet"],
  ] as const) {
    test(`the page leads to ${title} that is left, and a new try deletes it`, async ({ page }) => {
      const { dialog, show, button, again, done } = await load(page, "deleting", { ...many, choice: "delete", deletion: held });
      await expect(show).toHaveAttribute("aria-haspopup", "dialog");
      await expect(again).toHaveCount(0);
      await expect(dialog).toHaveCount(0);
      await show.click();
      await expect(dialog).toHaveAccessibleName(name);
      await expect(dialog.getByRole("term")).toHaveCount(0);
      await button("Try again").click();
      await expect(done).toBeVisible();
      expect(await sent(page)).toEqual([request("delete")]);
    });
  }
});

test.describe("the notice after the deletion", () => {
  const title = "Account deleted from this device";
  const which = "alex-morgan on LinkedIn";
  const still = "The files are still in their folder.";
  const requests = (page: Page) => page.evaluate(() => window.ownmcpShell.folderRequests);

  const keeps = async (page: Page) => {
    const shown = await ask(page, "disconnected", many);
    await shown.keep.click();
    await set(page, { deletion: { state: "erased", classes: erased, kept: true } });
    await shown.confirm.click();
    await expect(shown.notice).toBeVisible();
    await settle(page);
    return { ...shown, folderButton: shown.notice.getByRole("button", { name: "Open folder", exact: true }), group: (text: string) => page.getByRole("group", { name: `${title}. ${which}. ${text}`, exact: true }) };
  };

  test("leads to the files that stayed, before Close and the list", async ({ page }) => {
    const { notice, folderButton, group } = await keeps(page);
    const next = test.info().project.name.startsWith("webkit") ? "Alt+Tab" : "Tab";
    await expect(notice).toHaveText(`${title}${which}. ${still}Open folder`);
    await expect(group(still)).toBeFocused();
    await page.keyboard.press(next);
    await expect(folderButton).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => requests(page)).toEqual([{ account: "linkedin-1" }]);
    await expect(folderButton).toBeEnabled();
    await expect(folderButton).toBeFocused();
    await expect(notice).toHaveText(`${title}${which}. ${still}Open folder`);
    await page.keyboard.press(next);
    await expect(notice.getByRole("button", { name: "Close", exact: true })).toBeFocused();
    await page.keyboard.press(next);
    await expect(page.getByRole("button", { name: "Add integration", exact: true })).toBeFocused();
    expect(await sent(page)).toEqual([request("keep")]);
  });

  for (const [how, answer, line] of [
    ["cannot be reached", { result: "unreachable" }, "OwnMCP cannot reach this folder."],
    ["does not open", { result: "failed" }, "This folder did not open."],
    ["gets no answer", { refused: lost }, "This folder did not open."],
  ] as const) {
    test(`says that the folder ${how}, and a new press can still open it`, async ({ page }) => {
      const { notice, folderButton, group } = await keeps(page);
      await set(page, { folder: answer });
      await folderButton.click();
      await expect(notice.getByRole("status")).toHaveText(line);
      await expect(group(line)).toHaveText(`${title}${which}. ${line}Open folder`);
      await set(page, { folder: { result: "opened" } });
      await folderButton.click();
      await expect(group(still)).toBeVisible();
    });
  }

  for (const [choice, others, text] of [
    ["keep", "kept", `${which}. ${still}Open folder`],
    ["delete", "deleted", which],
  ] as const) {
    test(`of a deletion that OwnMCP ended later by itself says what it does with files that are ${others}`, async ({ page }) => {
      const { keep, confirm, use, notice } = await ask(page, "disconnected", many);
      if (choice === "keep") await keep.click();
      await set(page, { deletion: { state: "deleting", classes: locked } });
      await confirm.click();
      await expect(use).toContainText("Your keyring is locked");
      await settle(page);
      await set(page, { deletion: { state: "erased", classes: [], kept: true } });
      await enroll(page, []);
      await reread(page);
      await expect(notice).toHaveText(`${title}${text}`);
      expect((await sent(page)).filter(({ files }) => files !== choice)).toEqual([]);
    });
  }

  test("of a deletion that OwnMCP ended later by itself comes without the folder when nobody answers", async ({ page }) => {
    const { keep, confirm, use, notice } = await ask(page, "disconnected", many);
    await keep.click();
    await set(page, { deletion: { state: "deleting", classes: locked } });
    await confirm.click();
    await expect(use).toContainText("Your keyring is locked");
    await settle(page);
    await set(page, { holding: ["account delete"] });
    await enroll(page, []);
    await reread(page);
    await expect(notice).toHaveText(`${title}${which}`);
  });
});

test.describe("Try again", () => {
  const open: Saved = { ...none, others: "some" };

  for (const [title, change, files] of [
    ["deletes the files when the engine stored that choice", { files: { ...open, choice: "delete" } }, "delete"],
    ["keeps the files when the engine stored that choice", { files: { ...open, choice: "keep" } }, "keep"],
    ["keeps what may come later when the engine names neither files nor a choice", { files: none }, "keep"],
  ] as const) {
    test(`on the page ${title}`, async ({ page }) => {
      const { again, done } = await load(page, "disconnected", none);
      await set(page, change);
      await enroll(page, [account("linkedin-1", "alex-morgan", "linkedin", "deleting")]);
      await reread(page);
      await again.click();
      await expect(done).toBeVisible();
      expect(await sent(page)).toEqual([request(files)]);
    });

    test(`after a deletion without an answer ${title}`, async ({ page }) => {
      const { confirm, again, done } = await ask(page, "disconnected", many);
      await set(page, { deletion: { refused: lost } });
      await confirm.click();
      await expect(again).toBeEnabled();
      await settle(page);
      await set(page, { ...change, deletion: { state: "erased", classes: erased } });
      await enroll(page, [account("linkedin-1", "alex-morgan", "linkedin", "deleting")]);
      await again.click();
      await expect(done).toBeVisible();
      expect(await sent(page)).toEqual([request("delete"), request(files)]);
    });
  }

  for (const [title, keeps, files] of [
    ["deletes them", false, "delete"],
    ["keeps them with the tick", true, "keep"],
  ] as const) {
    test(`on the page asks about files that nobody decided about, and the dialog ${title}`, async ({ page }) => {
      const { again, dialog, keep, confirm, done } = await load(page, "disconnected", none);
      await set(page, { files: many });
      await enroll(page, [account("linkedin-1", "alex-morgan", "linkedin", "deleting")]);
      await reread(page);
      await again.click();
      await expect(dialog).toContainText("214 saved files");
      expect(await sent(page)).toEqual([]);
      if (keeps) await keep.click();
      await confirm.click();
      await expect(done).toBeVisible();
      expect(await sent(page)).toEqual([request(files)]);
    });
  }

  test("after a deletion without an answer asks again about files that nobody decided about, and Cancel deletes nothing", async ({ page }) => {
    const { confirm, again, dialog, button } = await ask(page, "disconnected", many);
    await set(page, { deletion: { refused: lost } });
    await confirm.click();
    await expect(again).toBeEnabled();
    await enroll(page, [account("linkedin-1", "alex-morgan", "linkedin", "deleting")]);
    await reread(page);
    await expect(page.locator("[data-location] [data-slot=badge]")).toHaveText("Not deleted yet");
    await again.click();
    await expect(dialog).toContainText("214 saved files");
    await button("Cancel").click();
    await expect(dialog).toHaveCount(0);
    await expect(again).toBeEnabled();
    await expect(again).toBeFocused();
    expect(await sent(page)).toEqual([request("delete")]);
  });

  const unchecked = "OwnMCP cannot check the files of this account right now. Try again in a moment.";

  for (const [title, change] of [
    ["fails", { filesFailing: lost }],
    ["stays out", { holding: ["account files"] }],
  ] as const) {
    test(`on the page deletes nothing while the question for the choice ${title}, says so, and goes on with the stored choice later`, async ({ page }) => {
      const { again, done } = await load(page, "disconnected", none);
      const line = page.getByRole("alert").filter({ hasText: unchecked });
      await set(page, { files: { ...open, choice: "delete" }, ...change });
      await enroll(page, [account("linkedin-1", "alex-morgan", "linkedin", "deleting")]);
      await reread(page);
      await again.click();
      await expect(line).toBeVisible();
      await expect(again).toBeEnabled();
      expect(await sent(page)).toEqual([]);
      await set(page, { filesFailing: null, holding: [] });
      await again.click();
      await expect(done).toBeVisible();
      expect(await sent(page)).toEqual([request("delete")]);
    });

    test(`in the dialog deletes nothing while the question for the choice ${title}, and the way without the files stays open`, async ({ page }) => {
      const { dialog, button, confirm, done } = await ask(page, "disconnected", many);
      const line = dialog.getByRole("status").filter({ hasText: unchecked });
      await expect(confirm).toBeEnabled();
      await set(page, { ...change, deletion: { state: "deleting", classes: erased, files: folderHeld } });
      await confirm.click();
      await expect(button("Try again")).toBeEnabled();
      await expect(line).toHaveCount(0);
      await button("Try again").click();
      await expect(line).toBeVisible();
      await expect(page.getByRole("alert")).toHaveCount(0);
      expect(await sent(page)).toEqual([request("delete")]);
      await set(page, { deletion: { state: "erased", classes: erased } });
      await button("Delete without the files").click();
      await button("Delete anyway").click();
      await expect(done).toBeVisible();
      expect(await sent(page)).toEqual([request("delete"), request("keep")]);
    });
  }

  test("waits on the page until the engine has said what it stored", async ({ page }) => {
    const { again } = await load(page, "disconnected", none);
    await set(page, { files: { ...open, choice: "delete" }, holding: ["account files"] });
    await enroll(page, [account("linkedin-1", "alex-morgan", "linkedin", "deleting")]);
    await reread(page);
    await expect(again).toBeDisabled();
    await release(page);
    await expect(again).toBeEnabled();
  });
});

test.describe("the height", () => {
  test("shows every line at 720 px", async ({ page }) => {
    const { dialog, body } = await ask(page, "active", many);
    await expect(body).toContainText("214 saved files");
    await settle(page);
    await expect(dialog).toBeInViewport({ ratio: 1 });
    expect(await body.locator("[data-slot=scroll-area-viewport]").evaluate((area) => area.scrollHeight - area.clientHeight)).toBe(0);
  });

  test("keeps the buttons in view in the smallest window", async ({ page }) => {
    await page.setViewportSize({ width: 600, height: 480 });
    const { dialog, confirm, button } = await press(page, many, { ...folderHeld, folder: `/Volumes/Archive/${"a-long-name-of-a-folder/".repeat(12)}linkedin-1` });
    await expect(confirm).toHaveCount(0);
    await expect(button("Try again")).toBeEnabled();
    await settle(page);
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await expect(button("Keep waiting")).toBeInViewport({ ratio: 1 });
    await expect(button("Delete without the files")).toBeInViewport({ ratio: 1 });
  });
});
