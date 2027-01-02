import type { Page } from "@playwright/test";
import { desktopCopy } from "../src/effect/access/copy.ts";
import { heldReplies, release, set } from "./accounts.ts";
import { expect, running, settle, test } from "./fixture.ts";
import { workplace } from "./workplace.ts";

test.use({ given: workplace });

test("Assistants lists each client profile as a link to its page", async ({ page }) => {
  await page.goto("/assistants");
  await running(page);
  const row = page.getByRole("link", { name: /Claude/ });
  await expect(row).toContainText("Not used yet");
  await expect(row).toContainText("This device");
  await row.click();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/assistant/claude-desktop");
  await expect(page.getByRole("heading", { level: 1, name: "Claude" })).toBeFocused();
  await expect(page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Assistants" })).toHaveAttribute("aria-current", "page");
});

test("an assistant's switch turns desktop control on through the engine", async ({ page }) => {
  await page.goto("/assistant/claude-desktop");
  await running(page);
  const control = page.getByRole("switch", { name: "Change OwnMCP settings" });
  await expect(control).not.toBeChecked();
  await expect(page.getByText("On this device, not used yet", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "In OwnMCP, Claude can" })).toBeVisible();
  await control.click();
  await expect(control).toBeChecked();
});

test("an assistant's switch keeps the focus and takes no second press until the change is saved", async ({ page }) => {
  await page.goto("/assistant/claude-desktop");
  await running(page);
  const control = page.getByRole("switch", { name: "Change OwnMCP settings" });
  await expect(control).not.toBeChecked();
  await set(page, { holding: ["client group"] });
  await control.focus();
  await page.keyboard.press("Space");
  await expect.poll(() => heldReplies(page)).toBe(1);
  await settle(page);
  await expect(control).toBeFocused();
  await expect(control).toHaveAttribute("aria-readonly", "true");
  await page.keyboard.press("Space");
  await settle(page);
  expect(await heldReplies(page)).toBe(1);
  await release(page);
  await expect(control).toBeChecked();
  await expect(control).not.toHaveAttribute("aria-readonly");
  await expect(control).toBeFocused();
});

for (const width of [390, 600, 1280])
  test(`at ${width} px a person reads in full what the switch of an assistant allows`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await page.goto("/assistant/claude-desktop");
    await running(page);
    const line = page.getByText("Start sign-ins, pause or remove accounts, and set limits or active times at any time. OwnMCP does not ask you first.", { exact: true });
    await expect(line).toBeVisible();
    await settle(page);
    expect(await line.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    await line.scrollIntoViewIfNeeded();
    await expect(line).toBeInViewport({ ratio: 1 });
  });

test("an assistant's heading keeps its name when a later read fails", async ({ page }) => {
  await page.goto("/assistant/claude-desktop");
  await running(page);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Claude");
  await page.evaluate(() => {
    window.ownmcpShell.answering = false;
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Claude");
});

test("a switch change the engine never answers leaves the Assistants list readable", async ({ page }) => {
  await page.goto("/assistant/claude-desktop");
  await running(page);
  const control = page.getByRole("switch", { name: "Change OwnMCP settings" });
  await expect(control).not.toBeChecked();
  await page.evaluate(() => {
    window.ownmcpShell.holding = ["client group"];
  });
  await control.click();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.held())).toBe(1);
  await page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Assistants" }).click();
  await expect(page.getByRole("link", { name: /Claude/ })).toContainText("Not used yet");
});

test("a read the engine never answers leaves the Assistants list readable", async ({ page }) => {
  await page.goto("/assistant/claude-desktop");
  await page.evaluate(() => {
    window.ownmcpShell.holding = ["client list"];
  });
  await running(page);
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.held())).toBeGreaterThan(0);
  await page.evaluate(() => {
    window.ownmcpShell.holding = [];
  });
  await page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Assistants" }).click();
  await expect(page.getByRole("link", { name: /Claude/ })).toContainText("Not used yet");
});

test("an unknown assistant says that it is no longer on the device", async ({ page }) => {
  await page.goto("/assistant/nobody");
  await running(page);
  await expect(page.getByRole("alert")).toHaveText("This assistant or what it can use did not load. This assistant is no longer on your device. You can choose another assistant in Assistants.");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Assistant");
});

test("Activity and an integration show their placeholder text", async ({ page }) => {
  await page.goto("/activity");
  await running(page);
  await expect(page.getByText("Nothing yet", { exact: true })).toBeVisible();
  await expect(page.getByText("When an assistant changes something, it shows up here.", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Activity" })).toHaveAttribute("aria-current", "page");
  await page.goto("/integration/mail%20box");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("mail box");
  await expect(page.getByText("Integration", { exact: true })).toBeVisible();
});

test("a tool page fills one labelled field per input, in the order of its query", async ({ page }) => {
  await page.goto("/tool/mail/send?to=a%40b.example&to=c%40d.example&sum=1%2B1&note=hi+there");
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/tool/mail/send?to=a%40b.example&to=c%40d.example&sum=1%2B1&note=hi+there");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("send");
  await expect(page.getByText("mail", { exact: true })).toBeVisible();
  const fields = page.locator("form input");
  await expect(fields).toHaveCount(4);
  expect(await fields.evaluateAll((inputs: HTMLInputElement[]) => inputs.map((input) => [input.name, input.value, input.labels?.[0]?.textContent]))).toEqual([
    ["to", "a@b.example", "to"],
    ["to", "c@d.example", "to"],
    ["sum", "1+1", "sum"],
    ["note", "hi there", "note"],
  ]);
});

test("a tool draft survives an edit, a section visit and a return", async ({ page }) => {
  await page.goto("/tool/mail/send?to=a%40b.example&subject=Hi");
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  const subject = page.getByRole("textbox", { name: "subject" });
  await subject.fill("Hello again");
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings");
  await page.goBack();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/tool/mail/send?to=a%40b.example&subject=Hi");
  await expect(page.getByRole("textbox", { name: "subject" })).toHaveValue("Hello again");
  await expect(page.getByRole("textbox", { name: "to" })).toHaveValue("a@b.example");
});

const useSettings = async (page: Page) => {
  await page.getByRole("link", { name: "Settings" }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("ownmcp.view") ?? "{}").location)).toBe("/settings");
};

for (const path of ["/nowhere", "/tool/mail/send?to=%GG"]) {
  test(`${path} opens the last page in place of the unknown page`, async ({ page }) => {
    await useSettings(page);
    const entries = await page.evaluate(() => history.length);
    await page.goto(path);
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
    expect(await page.evaluate(() => history.length)).toBe(entries + 1);
  });

  test(`${path} opens Integrations while no page is remembered`, async ({ page }) => {
    await page.addInitScript(() => localStorage.clear());
    await page.goto(path);
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/accounts");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Integrations");
  });
}

test("the saved place of a tool page keeps no input value", async ({ page }) => {
  await page.goto("/tool/mail/send?to=a%40b.example");
  await page.getByRole("link", { name: "Activity" }).click();
  await page.goBack();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/tool/mail/send?to=a%40b.example");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("ownmcp.view") ?? "{}").location)).toBe("/tool/mail/send");
});

test("a history entry with a malformed path opens the last page in its place", async ({ page }) => {
  await useSettings(page);
  await page.evaluate(() => {
    history.pushState(null, "", "/integration/%GG");
    history.pushState(null, "", "/settings");
  });
  await page.goBack();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
});

test("an assistant page opened while the engine runs reads its profile once", async ({ page }) => {
  await page.addInitScript(() => {
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (command: string, payload?: unknown, ...rest: unknown[]) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    const reads: string[] = [];
    (window as unknown as { reads: string[] }).reads = reads;
    internals.invoke = (command, payload, ...rest) => {
      if (command === "rpc_send" && payload instanceof Uint8Array) reads.push(...new TextDecoder().decode(payload).split("\n").filter((line) => line.includes('"tag":"client list"') && line.includes('"profilesOnly":true')));
      return invoke(command, payload, ...rest);
    };
    window.ownmcpShell.answering = true;
    window.ownmcpShell.phase({ phase: "running", since: Date.now(), episode: 1, version: "0.1.0" });
  });
  await page.goto("/assistant/claude-desktop");
  await expect(page.getByRole("heading", { level: 1, name: "Claude" })).toBeVisible();
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
  expect(await page.evaluate(() => (window as unknown as { reads: string[] }).reads.length)).toBe(1);
});

test("an Assistants row keeps its open button inside the row in the narrowest docked window", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 720 });
  await page.goto("/assistants");
  await running(page);
  await expect(page.getByRole("button", { name: "Sidebar" })).toHaveAttribute("aria-expanded", "true");
  const row = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: /Claude/ }) });
  await expect(row.getByText("This device", { exact: true })).toBeHidden();
  const [outer, open] = await Promise.all([row.boundingBox(), row.locator("svg").last().boundingBox()]);
  expect((open?.x ?? Infinity) + (open?.width ?? 0)).toBeLessThanOrEqual((outer?.x ?? 0) + (outer?.width ?? 0));
});

const openAssistant = async (page: Page) => {
  await page.goto("/assistant/claude-desktop");
  await running(page);
};

const accountRow = (page: Page, account: string) => page.locator(`[data-account="linkedin/${account}"]`);

const newAccounts = (page: Page) => page.locator("[data-slot=dropdown-menu-trigger]");

const changeAccess = (page: Page, changes: ReadonlyArray<{ readonly account: string; readonly level: "none" | "read" | "readWrite" }>, revision: string) =>
  page.evaluate(
    ({ changes, revision }) => {
      const access = window.ownmcpShell.access;
      const changed = changes.reduce(
        (entries, { account, level }) =>
          entries.some((held) => held.kind === "account" && held.account === account)
            ? entries.map((held) => (held.kind === "account" && held.account === account ? { ...held, level } : held))
            : [...entries, { kind: "account" as const, account, integration: "linkedin", level, exceptions: [] }],
        access.grant.entries,
      );
      window.ownmcpShell.access = { ...access, revision, grant: { ...access.grant, entries: changed } };
    },
    { changes, revision },
  );

const pickNewAccounts = async (page: Page, level: string) => {
  await newAccounts(page).click();
  await page.getByRole("menuitem", { name: level }).click();
  await expect(newAccounts(page)).toHaveText(level);
};

test("an account row shows its level, and the actions off only while it has exceptions of its integration", async ({ page }) => {
  await page.goto("/assistant/claude-desktop");
  await page.evaluate(() => {
    const access = window.ownmcpShell.access;
    const entries = access.grant.entries.map((held) => ({ ...held, exceptions: [...held.exceptions, "send_whatsapp_message"] }));
    window.ownmcpShell.access = { ...access, grant: { ...access.grant, entries } };
  });
  await running(page);
  await expect(accountRow(page, "alex-morgan-consulting")).toContainText("Read only");
  await expect(accountRow(page, "alex-morgan-consulting")).toContainText("1 action off");
  await expect(accountRow(page, "alex-morgan")).toContainText("Read and write");
  await expect(accountRow(page, "alex-morgan")).not.toContainText("off");
});

test("New accounts at No access saves named accounts and keeps each account at its shown level", async ({ page }) => {
  await openAssistant(page);
  await expect(accountRow(page, "alex-morgan")).toContainText("Read and write");
  await pickNewAccounts(page, "No access");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: "Save" })).toBeHidden();
  expect(await page.evaluate(() => window.ownmcpShell.saves)).toEqual([
    {
      grant: {
        principal: { entry: "stdio", profile: "claude-desktop" },
        selection: { kind: "namedAccounts" },
        newTools: "level",
        known: [],
        entries: [
          { kind: "account", account: "alex-morgan-consulting", integration: "linkedin", level: "read", exceptions: ["send_message"] },
          { kind: "account", account: "alex-morgan", integration: "linkedin", level: "readWrite", exceptions: [] },
        ],
      },
      expectedRevision: "r1",
      edit: { accepted: [], removed: [] },
    },
  ]);
  await expect(accountRow(page, "alex-morgan")).toContainText("Read and write");
  await expect(accountRow(page, "alex-morgan-consulting")).toContainText("Read only");
  await expect(newAccounts(page)).toHaveText("No access");
});

for (const name of ["Save", "Cancel"])
  test(`${name} with the keyboard on the page of an assistant leaves the focus on the heading`, async ({ page }) => {
    await openAssistant(page);
    await pickNewAccounts(page, "No access");
    await page.getByRole("button", { name }).press("Enter");
    await expect(page.getByRole("button", { name })).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  });

test("New actions start off shows only while the grant starts new actions off", async ({ page }) => {
  await openAssistant(page);
  await expect(accountRow(page, "alex-morgan")).toContainText("Read and write");
  await expect(page.getByText("New actions start off", { exact: true })).toHaveCount(0);
  await page.evaluate(() => {
    const access = window.ownmcpShell.access;
    window.ownmcpShell.access = { ...access, revision: "r2", grant: { ...access.grant, newTools: "off" } };
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.getByText("New actions start off", { exact: true })).toBeVisible();
});

test("a draft keeps its edit through a focus reread and a 60 s reread and names each account changed meanwhile", async ({ page }) => {
  await page.clock.install();
  await openAssistant(page);
  await expect(accountRow(page, "alex-morgan")).toContainText("Read and write");
  await pickNewAccounts(page, "No access");
  await changeAccess(page, [{ account: "alex-morgan-consulting", level: "readWrite" }], "r8");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("status")).toHaveText("alex-morgan-consulting changed outside this page.");
  await expect(accountRow(page, "alex-morgan-consulting")).toContainText("Read and write");
  await expect(newAccounts(page)).toHaveText("No access");
  await changeAccess(page, [{ account: "alex-morgan", level: "read" }], "r9");
  await page.clock.fastForward("01:00");
  await expect(page.getByRole("status")).toHaveText("alex-morgan-consulting, alex-morgan changed outside this page.");
  await expect(accountRow(page, "alex-morgan")).toContainText("Read only");
  await expect(newAccounts(page)).toHaveText("No access");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: "Save" })).toBeHidden();
  expect(await page.evaluate(() => window.ownmcpShell.saves.map((save) => JSON.parse(JSON.stringify(save))))).toMatchObject([
    {
      expectedRevision: "r9",
      grant: {
        selection: { kind: "namedAccounts" },
        entries: [
          { account: "alex-morgan-consulting", level: "readWrite" },
          { account: "alex-morgan", level: "read" },
        ],
      },
    },
  ]);
  await expect(page.getByRole("status")).toHaveCount(0);
});

test("the line of outside changes keeps the label of an account that is then disconnected, and leaves out one that changed and went in the same read", async ({ page }) => {
  await openAssistant(page);
  await page.evaluate(() => {
    const access = window.ownmcpShell.access;
    window.ownmcpShell.access = {
      ...access,
      accounts: [
        { selector: "alex-morgan", label: "Alex Morgan", integration: "linkedin", state: "active" },
        { selector: "alex-morgan-consulting", label: "Alex Consulting", integration: "linkedin", state: "active" },
        { selector: "casey", label: "Casey Lee", integration: "linkedin", state: "active" },
      ],
    };
    window.dispatchEvent(new Event("focus"));
  });
  await expect(accountRow(page, "alex-morgan-consulting")).toContainText("Alex Consulting");
  await pickNewAccounts(page, "No access");
  const disconnect = (account: string) =>
    page.evaluate((gone) => {
      const access = window.ownmcpShell.access;
      window.ownmcpShell.access = { ...access, accounts: access.accounts.filter(({ selector }) => selector !== gone) };
      window.dispatchEvent(new Event("focus"));
    }, account);
  await changeAccess(page, [{ account: "alex-morgan-consulting", level: "readWrite" }], "r2");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("status")).toHaveText("Alex Consulting changed outside this page.");
  await disconnect("alex-morgan-consulting");
  await expect(accountRow(page, "alex-morgan-consulting")).toHaveCount(0);
  await expect(page.getByRole("status")).toHaveText("Alex Consulting changed outside this page.");
  await changeAccess(page, [{ account: "casey", level: "read" }], "r3");
  await disconnect("casey");
  await expect(accountRow(page, "casey")).toHaveCount(0);
  await expect(page.getByRole("status")).toHaveText("Alex Consulting changed outside this page.");
});

test("a page without a draft shows the grant the engine changed once the window regains focus", async ({ page }) => {
  await openAssistant(page);
  await expect(accountRow(page, "alex-morgan")).toContainText("Read and write");
  await changeAccess(page, [{ account: "alex-morgan", level: "read" }], "r2");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(accountRow(page, "alex-morgan")).toContainText("Read only");
  await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
});

test("an account that appears during a draft keeps its saved level", async ({ page }) => {
  await openAssistant(page);
  await expect(accountRow(page, "alex-morgan")).toContainText("Read and write");
  await pickNewAccounts(page, "Read only");
  await page.evaluate(() => {
    const access = window.ownmcpShell.access;
    window.ownmcpShell.access = { ...access, accounts: [...access.accounts, { selector: "casey", label: "casey", integration: "linkedin", state: "active" }] };
    window.dispatchEvent(new Event("focus"));
  });
  await expect(accountRow(page, "casey")).toContainText("Read and write");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: "Save" })).toBeHidden();
  expect(await page.evaluate(() => window.ownmcpShell.saves.map((save) => JSON.parse(JSON.stringify(save))))).toMatchObject([
    { expectedRevision: "r1", grant: { selection: { kind: "allAccounts", defaultLevel: "read" }, entries: [{ account: "alex-morgan-consulting", level: "read" }, { account: "alex-morgan", level: "readWrite" }, { account: "casey", level: "readWrite" }] } },
  ]);
});

test("a refused Save reads the grant again, keeps the draft on it and saves against the new revision", async ({ page }) => {
  await openAssistant(page);
  await expect(accountRow(page, "alex-morgan")).toContainText("Read and write");
  await pickNewAccounts(page, "No access");
  await changeAccess(page, [{ account: "alex-morgan-consulting", level: "readWrite" }], "r8");
  await page.evaluate(() => {
    window.ownmcpShell.refusing = { _tag: "OutcomeUnknown" };
  });
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toHaveText("alex-morgan-consulting changed outside this page.");
  await expect(page.getByRole("alert")).toHaveText('Saving your access changes did not finish. OwnMCP did not get an answer. Your changes may already be saved. If "Save" is still there, saving again is safe.');
  await expect(accountRow(page, "alex-morgan-consulting")).toContainText("Read and write");
  await expect(newAccounts(page)).toHaveText("No access");
  await page.evaluate(() => {
    window.ownmcpShell.refusing = null;
  });
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: "Save" })).toBeHidden();
  expect(await page.evaluate(() => window.ownmcpShell.saves.map((save) => JSON.parse(JSON.stringify(save))))).toMatchObject([{ expectedRevision: "r8", grant: { selection: { kind: "namedAccounts" } } }]);
});

test("a refused Save keeps its error while the engine restarts", async ({ page }) => {
  await openAssistant(page);
  await expect(accountRow(page, "alex-morgan")).toContainText("Read and write");
  await pickNewAccounts(page, "No access");
  await page.evaluate(() => {
    window.ownmcpShell.refusing = { _tag: "OutcomeUnknown" };
  });
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("alert")).toContainText("Saving your access changes did not finish.");
  await enter(page, "restarting");
  await settle(page);
  await expect(page.getByRole("alert")).toContainText("Saving your access changes did not finish.");
});

test("the page shows the newer one of a refused Save and a failed read, and the Save again once the engine leaves", async ({ page }) => {
  await openAssistant(page);
  await expect(accountRow(page, "alex-morgan")).toContainText("Read and write");
  await pickNewAccounts(page, "No access");
  await page.evaluate(() => {
    window.ownmcpShell.refusing = { _tag: "OutcomeUnknown" };
  });
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("alert")).toContainText("Saving your access changes did not finish.");
  await enter(page, "stopped");
  await expect(page.getByRole("alert")).toHaveText(outdated);
  await enter(page, "restarting");
  await expect(page.getByRole("alert")).toContainText("Saving your access changes did not finish.");
});

for (const path of ["/assistant/claude-desktop", "/assistant/claude-desktop/linkedin"]) {
  test(`a Save refused for a stale revision clears the error of an older read on ${path}`, async ({ page }) => {
    await page.goto(path);
    await running(page);
    if (path.endsWith("linkedin")) {
      await page.getByRole("combobox", { name: "Writes" }).click();
      await page.getByRole("option", { name: "Not allowed", exact: true }).click();
    } else {
      await expect(accountRow(page, "alex-morgan")).toContainText("Read and write");
      await pickNewAccounts(page, "No access");
    }
    await expect(page.getByRole("button", { name: "Save" })).toBeVisible();
    await page.evaluate(() => {
      window.ownmcpShell.accountsFailing = { _tag: "OutcomeUnknown" };
      window.dispatchEvent(new Event("focus"));
    });
    await expect(page.getByRole("alert")).toContainText("did not load.");
    await changeAccess(page, [{ account: "alex-morgan-consulting", level: "readWrite" }], "r8");
    await page.evaluate(() => {
      window.ownmcpShell.accountsFailing = null;
      window.ownmcpShell.refusing = { _tag: "SettingsConflict", read: "client access" };
    });
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("changed outside this page.")).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });
}

test("a Save refused for a stale revision shows what changed and no error", async ({ page }) => {
  await openAssistant(page);
  await expect(accountRow(page, "alex-morgan")).toContainText("Read and write");
  await pickNewAccounts(page, "No access");
  await changeAccess(page, [{ account: "alex-morgan-consulting", level: "readWrite" }], "r8");
  await page.evaluate(() => {
    const access = window.ownmcpShell.access;
    window.ownmcpShell.access = { ...access, accounts: access.accounts.map((held) => (held.selector === "alex-morgan-consulting" ? { ...held, label: "LinkedIn 2" } : held)) };
    window.ownmcpShell.refusing = { _tag: "SettingsConflict", read: "client access" };
  });
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toHaveText("LinkedIn 2 changed outside this page.");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(newAccounts(page)).toHaveText("No access");
});

test("an account row names a paused or signed-out account", async ({ page }) => {
  await page.goto("/assistant/claude-desktop");
  await page.evaluate(() => {
    const access = window.ownmcpShell.access;
    window.ownmcpShell.access = { ...access, accounts: access.accounts.map((held) => (held.selector === "alex-morgan" ? { ...held, state: "signedOut" as const } : { ...held, state: "paused" as const })) };
  });
  await running(page);
  await expect(accountRow(page, "alex-morgan")).toContainText("Signed out");
  await expect(accountRow(page, "alex-morgan-consulting")).toContainText("Paused");
});

test("an account row at a security check says Check needed beside a red dot", async ({ page }) => {
  await page.goto("/assistant/claude-desktop");
  await page.evaluate(() => {
    const access = window.ownmcpShell.access;
    window.ownmcpShell.access = { ...access, accounts: access.accounts.map((held) => (held.selector === "alex-morgan" ? { ...held, state: "checkpoint" as const } : { ...held, state: "signedOut" as const })) };
  });
  await running(page);
  const colorOf = (account: string, word: string) => accountRow(page, account).getByText(word, { exact: true }).locator("span[aria-hidden]").evaluate((dot) => getComputedStyle(dot).backgroundColor);
  await expect(accountRow(page, "alex-morgan")).toContainText("Check needed");
  expect(await colorOf("alex-morgan", "Check needed")).toBe(await colorOf("alex-morgan-consulting", "Signed out"));
});

test("an account row shows its integration by name and draws the logo as a mask", async ({ page }) => {
  await openAssistant(page);
  const row = accountRow(page, "alex-morgan");
  await expect(row).toContainText("LinkedIn");
  expect(await row.locator("[data-slot=integration-logo]").evaluate((logo) => getComputedStyle(logo).maskImage)).toContain("data:image/svg+xml");
  expect(await row.innerHTML()).not.toContain("M16 8a6 6 0 0 1 6 6v7");
});

const lostEntry = { kind: "account", account: "old-1", integration: "old-site", level: "read", exceptions: ["old_tool"] } as const;

const openWithLost = async (page: Page, state: "active" | "disconnected") => {
  await page.goto("/assistant/claude-desktop");
  await page.evaluate(
    ({ entry, state }) => {
      const access = window.ownmcpShell.access;
      window.ownmcpShell.access = {
        ...access,
        accounts: [{ selector: entry.account, label: "Old account", integration: entry.integration, state }, ...access.accounts],
        grant: { ...access.grant, entries: [...access.grant.entries, { ...entry, exceptions: [...entry.exceptions] }] },
      };
    },
    { entry: lostEntry, state },
  );
  await running(page);
  await expect(accountRow(page, "alex-morgan")).toContainText("LinkedIn");
};

const lostRow = (page: Page) => page.locator('[data-account="old-site/old-1"]');

test("an account whose integration is not installed keeps its row with the id of the integration and no logo", async ({ page }) => {
  await openWithLost(page, "active");
  await expect(lostRow(page).getByRole("paragraph")).toHaveText(["old-site", "Old account", "Read only"]);
  await expect(lostRow(page).locator("[data-slot=integration-logo]")).toHaveCount(0);
  await expect(accountRow(page, "alex-morgan").locator("[data-slot=integration-logo]")).toHaveCount(1);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

for (const [name, whyAbsent, text] of [
  ["was withdrawn", { _tag: "RecipeRemoved" }, "OwnMCP no longer has this integration, so nothing can run with it."],
  ["needs a newer app", { _tag: "IntegrationUnavailable", reason: "app_outdated" }, "This integration needs a newer version of OwnMCP. Update the app, then try again."],
  ["did not load", { _tag: "IntegrationUnavailable", reason: "not_loaded" }, "OwnMCP could not load this integration. Check your internet connection, then try again."],
  ["was not saved", { _tag: "IntegrationUnavailable", reason: "not_saved" }, "OwnMCP could not save this integration on this device. Check that the disk has free space, then try again."],
] as const)
  test(`the page of an account whose integration ${name} gives that reason`, async ({ page }) => {
    await openWithLost(page, "active");
    await page.evaluate((reason) => void (window.ownmcpShell.whyAbsent = reason), whyAbsent);
    await lostRow(page).getByRole("link").click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("old-site");
    await expect(page.getByRole("alert")).toHaveText(`This assistant or what it can use did not load. ${text}`);
  });

for (const state of ["active", "disconnected"] as const)
  test(`a Save keeps the entry of an account whose integration is not installed as it was, while the account is ${state}`, async ({ page }) => {
    await openWithLost(page, state);
    await expect(lostRow(page)).toHaveCount(state === "active" ? 1 : 0);
    await pickNewAccounts(page, "No access");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("button", { name: "Save" })).toBeHidden();
    const [saved, ...more] = await page.evaluate(() => window.ownmcpShell.saves.map((save): unknown => JSON.parse(JSON.stringify(save))));
    expect(more).toEqual([]);
    expect(saved).toEqual({
      grant: expect.objectContaining({
        selection: { kind: "namedAccounts" },
        entries: [
          { kind: "account", account: "alex-morgan-consulting", integration: "linkedin", level: "read", exceptions: ["send_message"] },
          lostEntry,
          { kind: "account", account: "alex-morgan", integration: "linkedin", level: "readWrite", exceptions: [] },
        ],
      }),
      expectedRevision: "r1",
      edit: { accepted: [], removed: [] },
    });
  });

test("picking the saved New accounts level again leaves nothing to save", async ({ page }) => {
  await openAssistant(page);
  await expect(accountRow(page, "alex-morgan")).toContainText("Read and write");
  await pickNewAccounts(page, "No access");
  await expect(page.getByRole("button", { name: "Save" })).toBeVisible();
  await pickNewAccounts(page, "Read and write");
  await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
});

test("Settings opens the access page of the desktop, and its saves write the desktop row and leave the stdio row as it was", async ({ page }) => {
  await page.goto("/settings");
  await running(page);
  const stdioRow = () => page.evaluate(() => ({ grant: window.ownmcpShell.access.grant, revision: window.ownmcpShell.access.revision }));
  const before = await stdioRow();
  await page.getByRole("link", { name: desktopCopy.title }).click();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings/access");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(desktopCopy.title);
  await expect(page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { level: 2, name: `Accounts ${desktopCopy.name} can use` })).toBeVisible();
  await expect(newAccounts(page)).toHaveText("No access");
  await expect(accountRow(page, "alex-morgan")).toHaveCount(0);
  await expect(page.getByRole("switch", { name: "Change OwnMCP settings" })).toHaveCount(0);
  await pickNewAccounts(page, "Read only");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: "Save" })).toBeHidden();
  await accountRow(page, "alex-morgan").getByRole("link").click();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings/access/linkedin?account=alex-morgan");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("LinkedIn");
  await expect(page.locator("header").getByRole("link")).toHaveText(["Settings", desktopCopy.title]);
  await expect(page.getByText(`${desktopCopy.lead} can look things up. Nothing changes on LinkedIn.`, { exact: true })).toBeVisible();
  await page.getByRole("combobox", { name: "Writes" }).click();
  await page.getByRole("option", { name: "Allowed", exact: true }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: "Save" })).toBeHidden();
  const desktopRow = await page.evaluate(() => window.ownmcpShell.access.desktop);
  expect(desktopRow?.grant.principal).toEqual({ entry: "desktop" });
  expect(await page.evaluate(() => window.ownmcpShell.saves)).toEqual([
    expect.objectContaining({ grant: expect.objectContaining({ principal: { entry: "desktop" }, selection: { kind: "allAccounts", defaultLevel: "read" } }), expectedRevision: "r0" }),
    expect.objectContaining({ grant: desktopRow?.grant }),
  ]);
  expect(await stdioRow()).toEqual(before);
});

const pages = [
  { name: "Integrations", path: "/accounts", tags: ["account list", "integration list", "limit show", "schedule show"], content: (page: Page) => page.locator("[data-location]").getByText("alex-morgan", { exact: true }) },
  { name: "an account", path: "/accounts/alex-morgan", tags: ["account list", "integration list", "limit show", "schedule show"], content: (page: Page) => page.getByRole("region", { name: "Limits" }) },
  { name: "Assistants", path: "/assistants", tags: ["client list", "account list", "integration list", "client access", "limit show", "schedule show"], content: (page: Page) => page.getByRole("listitem").filter({ has: page.getByRole("link", { name: /Claude/ }) }).getByRole("img", { name: "LinkedIn" }) },
  { name: "an assistant", path: "/assistant/claude-desktop", tags: ["client list", "client access", "limit show", "schedule show"], content: (page: Page) => accountRow(page, "alex-morgan") },
  { name: "an integration of an assistant", path: "/assistant/claude-desktop/linkedin", tags: ["client list", "client access"], content: (page: Page) => page.getByRole("heading", { level: 2, name: "LinkedIn" }) },
  { name: "App access", path: "/settings/access", tags: ["client access", "limit show", "schedule show"], content: (page: Page) => page.getByText("New accounts", { exact: true }) },
  { name: "Storage", path: "/settings/storage", tags: ["storage show", "account list"], content: (page: Page) => page.getByRole("heading", { level: 2, name: "Your accounts" }) },
  { name: "Activity", path: "/activity", tags: ["activity writes", "activity device", "account list"], content: (page: Page) => page.getByText("Nothing yet", { exact: true }) },
  { name: "the activity of an account", path: "/activity/alex-morgan", tags: ["activity writes", "activity device", "account list"], content: (page: Page) => page.getByText("Nothing yet", { exact: true }) },
  { name: "a tool", path: "/tool/linkedin/search_people", tags: ["catalog list", "account list"], content: (page: Page) => page.getByText("Choose an account to run this tool.") },
] as const;

const starting = "Starting OwnMCP";
const stopped = "This page cannot load while the engine is stopped. Open Settings to restart it.";
const outdated = "The engine is stopped, so this page may be out of date and changes do not work. Open Settings to restart the engine.";
const installing = "An update is installing.";

const line = (page: Page) => page.getByText(starting, { exact: true }).or(page.getByText(installing, { exact: true }));

const enter = (page: Page, phase: string) =>
  page.evaluate((phase) => {
    window.ownmcpShell.answering = false;
    window.ownmcpShell.phase({ phase, since: Date.now(), episode: 1, version: "0.1.0" });
  }, phase);

const waited = async (page: Page) => {
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.clock.fastForward("01:00");
  await settle(page);
};

const reads = (page: Page, tags: readonly string[]) =>
  page.evaluate((tags) => ({ refused: window.ownmcpShell.refused(), read: tags.map((tag) => window.ownmcpShell.requests.filter((sent) => sent === tag).length) }), tags);

for (const { name, path, tags, content } of pages) {
  const none = { refused: 0, read: tags.map(() => 0) };
  const each = tags.map((tag) => (tag === "client list" || ((tag === "account list" || tag === "integration list") && !path.startsWith("/accounts")) || ((tag === "limit show" || tag === "schedule show") && name !== "an account") ? 2 : 1));
  const once = { refused: 0, read: each };
  const twice = { refused: 0, read: each.map((count) => 2 * count) };

  for (const [phase, text] of [
    ["starting", starting],
    ["paused", installing],
  ] as const) {
    test(`${name} opened while the engine is ${phase} says "${text}", reads nothing, also after a focus and a minute, and reads once when the engine runs`, async ({ page }) => {
      await page.clock.install();
      await page.goto(path);
      if (phase !== "starting") await enter(page, phase);
      await expect(line(page)).toHaveText(text);
      await waited(page);
      await expect(line(page)).toHaveText(text);
      await expect(page.getByRole("alert")).toHaveCount(0);
      expect(await reads(page, tags)).toEqual(none);
      await running(page);
      await expect(content(page)).toBeVisible();
      await expect(line(page)).toHaveCount(0);
      await expect.poll(() => reads(page, tags)).toEqual(once);
      await settle(page);
      expect(await reads(page, tags)).toEqual(once);
    });
  }

  for (const phase of ["restarting", "paused"]) {
    test(`${name} keeps its content without a line or a failure while the engine is ${phase} and reads again when it runs`, async ({ page }) => {
      await page.clock.install();
      await page.goto(path);
      await running(page);
      await expect(content(page)).toBeVisible();
      await expect.poll(() => reads(page, tags)).toEqual(once);
      await expect.poll(() => reads(page, ["integration list"])).toEqual({ refused: 0, read: [name === "Assistants" || path.startsWith("/activity") ? 2 : 1] });
      await enter(page, phase);
      await waited(page);
      await expect(content(page)).toBeVisible();
      await expect(line(page).or(page.getByRole("alert"))).toHaveCount(0);
      expect(await reads(page, tags)).toEqual(once);
      await running(page);
      await expect.poll(() => reads(page, tags)).toEqual(twice);
      await expect(content(page)).toBeVisible();
    });
  }

  test(`${name} says that the engine is stopped in place of the line, and shows the line again when the engine starts`, async ({ page }) => {
    await page.goto(path);
    await expect(line(page)).toHaveText(starting);
    await enter(page, "stopped");
    await expect(page.getByRole("alert")).toContainText(stopped);
    await expect(line(page)).toHaveCount(0);
    await enter(page, "starting");
    await expect(line(page)).toHaveText(starting);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await page.addInitScript(() => window.ownmcpShell.phase({ phase: "stopped", since: Date.now(), episode: 1, version: "0.1.0" }));
    await page.reload();
    await expect(page.getByRole("alert")).toContainText(stopped);
    await expect(line(page)).toHaveCount(0);
  });

  test(`${name} opened while the engine is stopped asks it for nothing, leads to the restart button, and loads by itself once the engine runs`, async ({ page }) => {
    await page.goto(path);
    await enter(page, "stopped");
    const alert = page.getByRole("alert");
    await expect(alert).toContainText(stopped);
    expect(await reads(page, tags)).toEqual(none);
    await alert.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/settings");
    await expect(page.getByRole("button", { name: "Restart engine" })).toBeVisible();
    await page.goBack();
    await expect(alert).toContainText(stopped);
    await enter(page, "restarting");
    await running(page);
    await expect(content(page)).toBeVisible();
    await expect(alert).toHaveCount(0);
  });

  for (const phase of ["restarting", "paused"]) {
    test(`${name} keeps its content beside the way to the restart button while the engine is stopped, and the content alone when it is ${phase}`, async ({ page }) => {
      await page.goto(path);
      await running(page);
      await expect(content(page)).toBeVisible();
      await expect.poll(() => reads(page, tags)).toEqual(once);
      await enter(page, "stopped");
      await expect(page.getByRole("alert")).toHaveText(outdated);
      await expect(content(page)).toBeVisible();
      await enter(page, phase);
      await expect(page.getByRole("alert")).toHaveCount(0);
      await expect(line(page)).toHaveCount(0);
      await expect(content(page)).toBeVisible();
    });
  }

  test(`${name} shows no old failure between the start of the engine and the next answer`, async ({ page }) => {
    await page.goto(path);
    await enter(page, "stopped");
    await expect(page.getByRole("alert")).toContainText(stopped);
    await enter(page, "starting");
    await expect(line(page)).toHaveText(starting);
    await page.evaluate((tags) => (window.ownmcpShell.holding = tags), tags);
    await running(page);
    await expect.poll(() => page.evaluate(() => window.ownmcpShell.held())).toBeGreaterThan(0);
    await settle(page);
    await expect(line(page).or(page.getByRole("alert"))).toHaveCount(0);
    await page.evaluate(() => window.ownmcpShell.release());
    await expect(content(page)).toBeVisible();
  });

  test(`${name} shows no line while the engine runs and the first read is on its way`, async ({ page }) => {
    await page.goto(path);
    await page.evaluate((tags) => (window.ownmcpShell.holding = tags), tags);
    await running(page);
    await expect.poll(() => page.evaluate(() => window.ownmcpShell.held())).toBeGreaterThan(0);
    await settle(page);
    await expect(line(page).or(page.getByRole("alert"))).toHaveCount(0);
    await page.evaluate(() => window.ownmcpShell.release());
    await expect(content(page)).toBeVisible();
  });
}

for (const { name, path, tags, content } of pages.filter(({ tags }) => tags.some((tag) => tag === "client list") && tags.length > 1)) {
  const facts = tags.filter((tag) => tag === "limit show" || tag === "schedule show");
  const own = tags.filter((tag) => tag !== "limit show" && tag !== "schedule show");

  test(`${name} shows no failure when the engine pauses between its two reads`, async ({ page }) => {
    await page.goto(path);
    await running(page);
    await expect(content(page)).toBeVisible();
    await settle(page);
    await expect.poll(async () => (await reads(page, facts)).read).toEqual(facts.map(() => 2));
    const { refused } = await reads(page, own);
    await page.evaluate((tags) => (window.ownmcpShell.holding = tags), own);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect.poll(() => page.evaluate(() => window.ownmcpShell.held())).toBe(1);
    await expect.poll(async () => (await reads(page, facts)).read).toEqual(facts.map(() => 4));
    await enter(page, "paused");
    await page.evaluate(() => window.ownmcpShell.release());
    await expect.poll(async () => (await reads(page, own)).refused).toBeGreaterThan(refused);
    await settle(page);
    await expect(line(page).or(page.getByRole("alert"))).toHaveCount(0);
    await expect(content(page)).toBeVisible();
  });
}

test("an assistant with its name and without its accounts says why while the engine is paused", async ({ page }) => {
  await page.goto("/assistant/claude-desktop");
  await page.evaluate(() => {
    window.ownmcpShell.accountsFailing = { _tag: "OutcomeUnknown" };
  });
  await running(page);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Claude");
  await expect(page.getByRole("alert")).toContainText("did not load.");
  await enter(page, "paused");
  await expect(line(page)).toHaveText(installing);
  await expect(page.getByRole("alert")).toHaveCount(0);
});
