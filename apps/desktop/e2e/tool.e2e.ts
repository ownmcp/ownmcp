import type { Page } from "@playwright/test";
import type { Level } from "@ownmcp.dev/contracts/grant";
import { expect, running, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";
import { workplace } from "./workplace.ts";

test.use({ given: workplace });

const grantDesktop = (page: Page, levels: Readonly<Record<string, Level>>, exceptions: readonly string[] = []) =>
  page.evaluate(
    ({ levels, exceptions }) => {
      window.ownmcpShell.access = {
        ...window.ownmcpShell.access,
        desktop: {
          grant: {
            principal: { entry: "desktop" },
            selection: { kind: "namedAccounts" },
            newTools: "level",
            known: [],
            entries: Object.entries(levels).map(([account, level]) => ({ kind: "account" as const, account, integration: "linkedin", level, exceptions: [...exceptions] })),
          },
          revision: `d${Date.now()}`,
        },
      };
    },
    { levels, exceptions },
  );

const calls = (page: Page) => page.evaluate(() => window.ownmcpShell.calls.map(({ tool, account, intentId }) => ({ tool, account, intentId })));

const lookFirst = 'OwnMCP cannot tell whether your change arrived on the site. Check there first, and select "Do this again" only if it is missing.';

const unlisted = "OwnMCP cannot use this tool right now. It may not be allowed, or it is no longer installed. Check App access";

const requested = (page: Page) => page.evaluate(() => [...new Set(window.ownmcpShell.requests)]);

const run = (page: Page) => page.getByRole("button", { name: "Run" });

const selector = (page: Page) => page.getByRole("combobox", { name: "Account" });

const choose = async (page: Page, name: string) => {
  await expect(selector(page)).toHaveText("Choose an account");
  await selector(page).click();
  await page.getByRole("option", { name, exact: true }).click();
};

const chip = (page: Page, name: string) => page.locator("[data-slot=account-chip]").getByText(name, { exact: true }).locator("xpath=..");

test("Run shows the result with the desktop grant open, and at none names the tool and account and links to App access for that account", async ({ page }) => {
  await page.goto("/tool/linkedin/search_people?keywords=product+designer&limit=5");
  await grantDesktop(page, { "alex-morgan": "read" });
  await page.evaluate(() => {
    const access = window.ownmcpShell.access;
    window.ownmcpShell.access = { ...access, accounts: access.accounts.map((held) => (held.selector === "alex-morgan" ? { ...held, label: "Alex Morgan" } : held)) };
  });
  await running(page);
  await expect(page.getByRole("combobox", { name: "Account" })).toHaveText("Alex Morgan");
  await run(page).click();
  await expect(page.locator('[data-slot="tool-result"]')).toContainText("Dana Whitfield");
  await grantDesktop(page, { "alex-morgan": "none" });
  await run(page).click();
  const alert = page.getByRole("alert");
  await expect(alert).toHaveText("This app is not allowed to run search_people on Alex Morgan. Change in App access");
  await expect(page.locator('[data-slot="tool-result"]')).toHaveCount(0);
  expect(await page.evaluate(() => window.ownmcpShell.calls.map(({ tool, account, input }) => ({ tool, account, input })))).toEqual([
    { tool: "search_people", account: "alex-morgan", input: { keywords: "product designer", limit: 5 } },
    { tool: "search_people", account: "alex-morgan", input: { keywords: "product designer", limit: 5 } },
  ]);
  expect(await requested(page)).not.toContain("tool call");
  await alert.getByRole("link", { name: "Change in App access" }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/settings/access/linkedin" && url.search === "?account=alex-morgan");
  await expect(page.getByRole("heading", { level: 2, name: "LinkedIn" })).toBeVisible();
  await expect(chip(page, "Alex Morgan")).toHaveAttribute("aria-checked", "true");
  await expect(chip(page, "alex-morgan-consulting")).toHaveAttribute("aria-checked", "false");
});

test("beside an account whose integration is not installed, a tool of another account runs, and a tool of the missing integration opens with its account and says that the app cannot use it", async ({ page }) => {
  await page.goto("/tool/linkedin/search_people?keywords=designer");
  await grantDesktop(page, { "alex-morgan": "read" });
  await page.evaluate(() => {
    const access = window.ownmcpShell.access;
    window.ownmcpShell.access = { ...access, accounts: [{ selector: "old-1", label: "Old account", integration: "old-site", state: "active" }, ...access.accounts.slice(0, 1)] };
  });
  await running(page);
  await expect(selector(page)).toHaveText("alex-morgan");
  await run(page).click();
  await expect(page.locator('[data-slot="tool-result"]')).toContainText("Dana Whitfield");
  await page.evaluate(() => {
    history.pushState(null, "", "/tool/old-site/old_tool?query=x");
    history.pushState(null, "", "/settings");
  });
  await page.goBack();
  await expect(selector(page)).toHaveText("Old account");
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(unlisted);
});

test("Run on a tool the desktop grant hides says that the app cannot use it and links to App access", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, { "alex-morgan": "readWrite" }, ["send_message"]);
  await running(page);
  await choose(page, "alex-morgan");
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(unlisted);
});

test("a retry of a submission keeps its intent id and account, and the next submission takes a new intent id", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, { "alex-morgan": "readWrite" });
  await running(page);
  await choose(page, "alex-morgan");
  await expect(page.getByRole("combobox", { name: "Account" })).toHaveText("alex-morgan");
  await page.evaluate(() => {
    window.ownmcpShell.failing = { _tag: "OutcomeUnknown" };
  });
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(lookFirst);
  await page.evaluate(() => {
    window.ownmcpShell.failing = null;
  });
  await run(page).click();
  await expect(page.locator('[data-slot="tool-result"]')).toContainText('"c-1-m2"');
  await run(page).click();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.calls.length)).toBe(4);
  await page.getByRole("combobox", { name: "Account" }).click();
  await page.getByRole("option", { name: "alex-morgan-consulting" }).click();
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText("This app is not allowed to run send_message on alex-morgan-consulting. Change in App access");
  await run(page).click();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.calls.length)).toBe(6);
  const [lost, , retried, next, moved, again] = await calls(page);
  expect([lost?.account, retried?.account, next?.account, moved?.account, again?.account]).toEqual(["alex-morgan", "alex-morgan", "alex-morgan", "alex-morgan-consulting", "alex-morgan-consulting"]);
  expect(lost?.intentId).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
  expect(retried?.intentId).toBe(lost?.intentId);
  expect(next?.intentId).not.toBe(lost?.intentId);
  expect(moved?.intentId).not.toBe(next?.intentId);
  expect(again?.intentId).toBe(moved?.intentId);
});

const lose = (page: Page) =>
  page.evaluate(() => {
    window.ownmcpShell.failing = { _tag: "OutcomeUnknown" };
  });

const retry = async (page: Page) => {
  await page.evaluate(() => {
    window.ownmcpShell.failing = null;
  });
  await run(page).click();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.calls.length)).toBe(3);
  const [lost, , retried] = await calls(page);
  return { lost, retried };
};

test("a retry after a reread drops the account of the submission sends that account and intent id again", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, { "alex-morgan": "readWrite", "alex-morgan-consulting": "readWrite" });
  await running(page);
  const account = page.getByRole("combobox", { name: "Account" });
  await choose(page, "alex-morgan");
  await expect(account).toHaveText("alex-morgan");
  await lose(page);
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(lookFirst);
  await page.evaluate(() => {
    const access = window.ownmcpShell.access;
    window.ownmcpShell.access = { ...access, accounts: access.accounts.filter(({ selector }) => selector !== "alex-morgan") };
    window.dispatchEvent(new Event("focus"));
  });
  await account.click();
  await expect(page.getByRole("option")).toHaveText(["alex-morgan-consulting", "alex-morgan"]);
  await page.keyboard.press("Escape");
  await expect(account).toHaveText("alex-morgan");
  const { lost, retried } = await retry(page);
  expect(retried).toEqual({ tool: "send_message", account: "alex-morgan", intentId: lost?.intentId });
});

test("a retry after the user leaves and reopens the tool view sends the account and intent id of the open submission", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, { "alex-morgan": "readWrite", "alex-morgan-consulting": "readWrite" });
  await running(page);
  const account = page.getByRole("combobox", { name: "Account" });
  await account.click();
  await page.getByRole("option", { name: "alex-morgan-consulting" }).click();
  await lose(page);
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(lookFirst);
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await page.goBack();
  await expect(account).toHaveText("alex-morgan-consulting");
  const { lost, retried } = await retry(page);
  expect(retried).toEqual({ tool: "send_message", account: "alex-morgan-consulting", intentId: lost?.intentId });
});

const sent = (page: Page) => page.evaluate(() => window.ownmcpShell.calls.map(({ tool, account, input, intentId }) => ({ tool, account, input, intentId })));

const reopen = async (page: Page, account?: string) => {
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await page.goBack();
  if (account !== undefined) await choose(page, account);
  await expect(run(page)).toBeEnabled();
};

test("a retry while the grant hides the tool and after it lists the tool again sends the first press's account, intent id and input", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?text=hi&conversation=c-1");
  await grantDesktop(page, { "alex-morgan": "readWrite" });
  await running(page);
  await choose(page, "alex-morgan");
  await expect(page.getByRole("combobox", { name: "Account" })).toHaveText("alex-morgan");
  await lose(page);
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(lookFirst);
  await page.evaluate(() => {
    window.ownmcpShell.failing = null;
  });
  await grantDesktop(page, { "alex-morgan": "readWrite" }, ["send_message"]);
  await reopen(page);
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(unlisted);
  await grantDesktop(page, { "alex-morgan": "readWrite" });
  await reopen(page);
  await run(page).click();
  await expect(page.locator('[data-slot="tool-result"]')).toBeVisible();
  const [first, ...again] = await sent(page);
  expect(first?.intentId).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
  expect(again).toEqual([first, first, first]);
});

test("a write first pressed while the grant hides the tool takes an intent id once the tool is listed again", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?text=hi&conversation=c-1");
  await grantDesktop(page, { "alex-morgan": "readWrite" }, ["send_message"]);
  await running(page);
  await choose(page, "alex-morgan");
  await expect(run(page)).toBeEnabled();
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(unlisted);
  await grantDesktop(page, { "alex-morgan": "readWrite" });
  await reopen(page, "alex-morgan");
  await run(page).click();
  await expect(page.locator('[data-slot="tool-result"]')).toBeVisible();
  const [hidden, listed] = await sent(page);
  expect(hidden?.intentId).toBeUndefined();
  expect(listed?.intentId).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
});

test("a write with an unknown outcome keeps its intent id while another write of the same tool completes", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, { "alex-morgan": "readWrite" });
  await running(page);
  await choose(page, "alex-morgan");
  const text = page.getByRole("textbox", { name: "text", exact: true });
  await lose(page);
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(lookFirst);
  await page.evaluate(() => {
    window.ownmcpShell.failing = null;
  });
  await text.fill("bye");
  await run(page).click();
  await expect(page.locator('[data-slot="tool-result"]')).toBeVisible();
  await text.fill("hi");
  await run(page).click();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.calls.length)).toBe(4);
  const [lost, , other, retried] = await sent(page);
  expect(other?.input).toEqual({ conversation: "c-1", text: "bye" });
  expect(other?.intentId).not.toBe(lost?.intentId);
  expect(retried).toEqual(lost);
});

const both = { "alex-morgan": "readWrite", "alex-morgan-consulting": "readWrite" } as const;

const connect = (page: Page, labels: Readonly<Record<string, string>>) =>
  page.evaluate((labels) => {
    window.ownmcpShell.access = {
      ...window.ownmcpShell.access,
      accounts: Object.entries(labels).map(([selector, label]) => ({ selector, label, integration: "linkedin", state: "active" as const })),
    };
  }, labels);

const refocus = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("focus")));

const reason = "Choose an account to run this tool.";

test("a write with two accounts asks for one, and each try to run without it leads to the closed selector and sends nothing", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, both);
  await expect(selector(page)).toHaveText("");
  await expect(page.getByText(reason)).toHaveCount(0);
  await running(page);
  await expect(selector(page)).toHaveText("Choose an account");
  await expect(page.getByText(reason)).toBeVisible();
  await expect(run(page)).toHaveAttribute("aria-disabled", "true");
  await expect(run(page)).toHaveAccessibleDescription(reason);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  const text = page.getByRole("textbox", { name: "text", exact: true });
  const tries = [
    () => page.keyboard.press("Enter"),
    ...["Enter", "Space"].map((key) => async () => {
      await run(page).focus();
      await expect(run(page)).toBeFocused();
      await page.keyboard.press(key);
    }),
    () => run(page).click({ force: true }),
  ];
  for (const tryToRun of tries) {
    await text.focus();
    await tryToRun();
    await expect(selector(page)).toBeFocused();
    await expect(selector(page)).toHaveAttribute("aria-expanded", "false");
  }
  expect(await calls(page)).toEqual([]);
  await choose(page, "alex-morgan-consulting");
  await expect(page.getByText(reason)).toHaveCount(0);
  await expect(run(page)).toHaveAccessibleDescription("");
  await text.fill("");
  await text.press("Enter");
  await expect(page.getByRole("alert")).toContainText("missing or unusable values: text");
  await expect(text).toBeFocused();
  await text.fill("hi");
  await text.press("Enter");
  await expect(page.locator('[data-slot="tool-result"]')).toBeVisible();
  expect((await calls(page)).map(({ account }) => account)).toEqual(["alex-morgan-consulting"]);
});

test("a page that asked for an account picks none when one of the two goes away", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, both);
  await running(page);
  await expect(selector(page)).toHaveText("Choose an account");
  await connect(page, { "alex-morgan-consulting": "Alex Consulting" });
  await refocus(page);
  await selector(page).click();
  await expect(page.getByRole("option")).toHaveText(["Alex Consulting"]);
  await page.keyboard.press("Escape");
  await expect(selector(page)).toHaveText("Choose an account");
  await expect(run(page)).toHaveAccessibleDescription(reason);
});

test("a chosen account stays through a failed write, a finished one, a focus reread and a 60 s reread", async ({ page }) => {
  await page.clock.install();
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, both);
  await running(page);
  await choose(page, "alex-morgan-consulting");
  await lose(page);
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(lookFirst);
  await connect(page, { "alex-morgan": "Alex Morgan", "alex-morgan-consulting": "Alex Consulting" });
  await refocus(page);
  await expect(selector(page)).toHaveText("Alex Consulting");
  await retry(page);
  await expect(page.locator('[data-slot="tool-result"]')).toBeVisible();
  await connect(page, { "alex-morgan": "Alex Morgan", "alex-morgan-consulting": "Morgan Consulting" });
  await page.clock.fastForward("01:00");
  await expect(selector(page)).toHaveText("Morgan Consulting");
  await expect(run(page)).toBeEnabled();
});

const two = { "alex-morgan": "Alex Morgan", "alex-morgan-consulting": "Alex Consulting" };

const openOnOnlyAccount = async (page: Page, hidden: ReadonlyArray<string> = []) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, both, hidden);
  await connect(page, { "alex-morgan-consulting": "Alex Consulting" });
  await running(page);
  await expect(selector(page)).toHaveText("Alex Consulting");
  await expect(run(page)).toBeEnabled();
};

test("a write that starts on the only account asks once a second one is connected", async ({ page }) => {
  await openOnOnlyAccount(page);
  await connect(page, two);
  await refocus(page);
  await expect(selector(page)).toHaveText("Choose an account");
  await page.getByRole("textbox", { name: "text", exact: true }).press("Enter");
  await expect(selector(page)).toBeFocused();
  expect(await calls(page)).toEqual([]);
});

test("Run on the only account sends nothing and asks when a second one was connected since the last reread", async ({ page }) => {
  await openOnOnlyAccount(page);
  await connect(page, two);
  await page.getByRole("textbox", { name: "text", exact: true }).press("Enter");
  await expect(selector(page)).toHaveText("Choose an account");
  await expect(run(page)).toHaveAccessibleDescription(reason);
  expect(await calls(page)).toEqual([]);
});

test("the error of a Run that could not read the account list stays while the engine restarts", async ({ page }) => {
  await openOnOnlyAccount(page);
  await page.evaluate(() => {
    window.ownmcpShell.accountsFailing = { _tag: "OutcomeUnknown" };
  });
  await page.getByRole("textbox", { name: "text", exact: true }).press("Enter");
  await expect(page.getByRole("alert")).toContainText("This tool could not be loaded.");
  await page.evaluate(() => window.ownmcpShell.phase({ phase: "restarting", since: Date.now(), episode: 2, version: "0.1.0" }));
  await settle(page);
  await expect(page.getByRole("alert")).toContainText("This tool could not be loaded.");
});

test("Run on the only account sends nothing when the account list cannot be read, and the next Run that sends clears the error", async ({ page }) => {
  await openOnOnlyAccount(page);
  await page.evaluate(() => {
    window.ownmcpShell.accountsFailing = { _tag: "OutcomeUnknown" };
  });
  const text = page.getByRole("textbox", { name: "text", exact: true });
  await text.press("Enter");
  await expect(page.getByRole("alert")).toHaveText("This tool could not be loaded. OwnMCP got no answer. This page loads again every minute and when you return to the window. Quit and reopen OwnMCP if this keeps happening.");
  await expect(run(page)).toBeEnabled();
  expect(await calls(page)).toEqual([]);
  await page.evaluate(() => {
    window.ownmcpShell.accountsFailing = null;
  });
  await text.press("Enter");
  await expect(page.locator('[data-slot="tool-result"]')).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(await calls(page)).toHaveLength(1);
});

test("a lost write on the only account keeps it for its own fields alone once a second one is connected", async ({ page }) => {
  await openOnOnlyAccount(page);
  await lose(page);
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(lookFirst);
  await connect(page, two);
  await refocus(page);
  const text = page.getByRole("textbox", { name: "text", exact: true });
  await text.fill("bye");
  await expect(selector(page)).toHaveText("Choose an account");
  await text.fill("hi");
  await expect(selector(page)).toHaveText("Alex Consulting");
  const { lost, retried } = await retry(page);
  expect(retried).toEqual(lost);
});

const refuse = (page: Page, tag: "AccountPaused" | "AttemptRejected" | "SignedOut" | null) =>
  page.evaluate((tag) => {
    window.ownmcpShell.failing = tag === null ? null : { _tag: tag };
  }, tag);

test("a refused write on the only account does not keep it once a second one is connected", async ({ page }) => {
  await openOnOnlyAccount(page);
  await refuse(page, "SignedOut");
  await run(page).click();
  await expect(page.getByRole("alert")).toContainText("Your account is signed out right now.");
  await refuse(page, null);
  await connect(page, two);
  await refocus(page);
  await expect(selector(page)).toHaveText("Choose an account");
  await page.getByRole("textbox", { name: "text", exact: true }).press("Enter");
  await expect(selector(page)).toBeFocused();
  expect(await calls(page)).toHaveLength(1);
});

test("a refused write asks for its account again after the user leaves the page, and keeps its intent id on that account", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, both);
  await running(page);
  await choose(page, "alex-morgan-consulting");
  await refuse(page, "AccountPaused");
  await run(page).click();
  await expect(page.getByRole("alert")).toContainText("Your account is paused right now.");
  await refuse(page, null);
  await reopen(page, "alex-morgan-consulting");
  await run(page).click();
  await expect(page.locator('[data-slot="tool-result"]')).toBeVisible();
  const [refused, sent] = await calls(page);
  expect(sent).toEqual(refused);
});

test("a refused run of a hidden tool on the only account does not choose it for the next write", async ({ page }) => {
  await openOnOnlyAccount(page, ["send_message"]);
  await run(page).click();
  await expect(page.getByRole("alert")).toHaveText(unlisted);
  await grantDesktop(page, both);
  await connect(page, two);
  await refocus(page);
  await expect(selector(page)).toHaveText("Choose an account");
});

const arrived = "Your change arrived on the site, so nothing more is needed. OwnMCP has no result to show for this run.";

const pausedText = "This tool did not finish running. Your account is paused right now. This tool works again once your account is active.";

const unread = 'This tool did not finish running. OwnMCP could not read the answer, and updating OwnMCP can help if this stays. You can select "Run" to try again.';

const denied = "This tool did not finish running. The site refused what this tool asked for. Check on the site whether your account is allowed to do this.";

const doAgain = (page: Page) => page.getByRole("button", { name: "Do this again" });

const alert = (page: Page) => page.getByRole("alert");

const result = (page: Page) => page.locator('[data-slot="tool-result"]');

const textField = (page: Page) => page.getByRole("textbox", { name: "text", exact: true });

const settling = (page: Page, next: MockedShell["settling"]) =>
  page.evaluate((next) => {
    window.ownmcpShell.settling = next;
  }, next);

const pause = (page: Page, paused: boolean) =>
  page.evaluate((state) => {
    const { access } = window.ownmcpShell;
    window.ownmcpShell.access = { ...access, accounts: access.accounts.map((held) => ({ ...held, state })) };
  }, paused ? ("paused" as const) : ("active" as const));

const hold = (page: Page, tag = "catalog call") =>
  page.evaluate((tag) => {
    window.ownmcpShell.holding = [tag];
  }, tag);

const release = async (page: Page) => {
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.held())).toBe(1);
  await page.evaluate(() => window.ownmcpShell.release());
};

const called = (page: Page, count: number) => expect.poll(() => page.evaluate(() => window.ownmcpShell.calls.length)).toBe(count);

const looked = (page: Page, count: number) => expect.poll(() => page.evaluate(() => window.ownmcpShell.looks.length)).toBe(count);

const writes = (page: Page) => page.evaluate(() => window.ownmcpShell.writes.map(({ account, intentId, repeatOf }) => ({ account, ...(intentId === undefined ? {} : { intentId }), ...(repeatOf === undefined ? {} : { repeatOf }) })));

const openSend = async (page: Page) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, both);
  await running(page);
  await choose(page, "alex-morgan");
};

const committed = { outcome: "committed", error: { _tag: "OutcomeUnknown" } } as const;

const fresh = { outcome: "maybe_committed", error: { _tag: "OutcomeUnknown" } } as const;

const lost = { ...fresh, ago: 60_000 } as const;

const refused = { outcome: "rejected", error: { _tag: "UpstreamChanged" } } as const;

for (const { ending, settled, sentence, looks } of [
  { ending: "that arrived with an unreadable answer", settled: committed, sentence: arrived, looks: [0, 1, 2] },
  { ending: "without an answer", settled: lost, sentence: lookFirst, looks: [1, 2, 3] },
]) {
  test(`a change ${ending} is sent once by Run, Run and Enter in a field, and a second time by "Do this again"`, async ({ page }) => {
    await openSend(page);
    await settling(page, settled);
    const presses = [() => run(page).click(), () => run(page).click(), () => textField(page).press("Enter")];
    for (const [index, press] of presses.entries()) {
      await press();
      await looked(page, looks[index] ?? 0);
      await called(page, 2);
      await expect(alert(page)).toHaveText(sentence);
      await expect(result(page)).toHaveCount(0);
      await expect(run(page)).toBeEnabled();
      await expect(run(page)).toHaveAccessibleDescription("");
      expect(await writes(page)).toHaveLength(1);
    }
    await settling(page, null);
    await doAgain(page).click();
    await expect(result(page)).toContainText('"c-1-m2"');
    await expect(alert(page)).toHaveCount(0);
    await expect(doAgain(page)).toHaveCount(0);
    const [first, second, ...more] = await writes(page);
    expect(first).toEqual({ account: "alex-morgan", intentId: expect.stringMatching(/^[A-Za-z0-9_-]{1,128}$/) });
    expect(second).toEqual({ account: "alex-morgan", repeatOf: expect.any(String) });
    expect(more).toEqual([]);
  });
}

test("a change that the site redirected shows its sentence and the button after one Run", async ({ page }) => {
  await openSend(page);
  await settling(page, { ...lost, error: { _tag: "Redirected" } });
  await run(page).click();
  await expect(alert(page)).toHaveText(lookFirst);
  await expect(doAgain(page)).toBeVisible();
  expect(await writes(page)).toHaveLength(1);
});

test("the next Run after a pause sends the change once and shows its result once the account is active again", async ({ page }) => {
  await openSend(page);
  await pause(page, true);
  await run(page).click();
  await expect(alert(page)).toHaveText(pausedText);
  await expect(doAgain(page)).toHaveCount(0);
  expect(await writes(page)).toEqual([]);
  await pause(page, false);
  await run(page).click();
  await expect(result(page)).toContainText('"c-1-m2"');
  await expect(alert(page)).toHaveCount(0);
  expect(await writes(page)).toHaveLength(1);
});

test("the next Run after a refusal by the site sends the change once more and shows its result", async ({ page }) => {
  await openSend(page);
  await settling(page, { outcome: "rejected", error: { _tag: "RequestDenied" } });
  await run(page).click();
  await expect(alert(page)).toHaveText(denied);
  await expect(doAgain(page)).toHaveCount(0);
  await settling(page, null);
  await run(page).click();
  await expect(result(page)).toContainText('"c-1-m2"');
  await expect(alert(page)).toHaveCount(0);
  expect(await writes(page)).toHaveLength(2);
});

test("Run on an account that is still paused tries the same change once more and shows the pause again", async ({ page }) => {
  await openSend(page);
  await pause(page, true);
  await run(page).click();
  await called(page, 1);
  await expect(alert(page)).toHaveText(pausedText);
  await hold(page);
  await run(page).click();
  await release(page);
  await called(page, 2);
  await expect(run(page)).toBeEnabled();
  await expect(alert(page)).toHaveText(pausedText);
  const [first, second, ...more] = await calls(page);
  expect(second).toEqual(first);
  expect(more).toEqual([]);
  expect(await writes(page)).toEqual([]);
});

test("a refusal behind an unclear error shows the error without a button, and the next Run sends the change", async ({ page }) => {
  await openSend(page);
  await settling(page, refused);
  await run(page).click();
  await expect(alert(page)).toHaveText(unread);
  await expect(doAgain(page)).toHaveCount(0);
  expect(await writes(page)).toHaveLength(1);
  await settling(page, null);
  await run(page).click();
  await expect(result(page)).toContainText('"c-1-m2"');
  const [first, second, ...more] = await writes(page);
  expect(second?.intentId).not.toBe(first?.intentId);
  expect(more).toEqual([]);
});

test("a change whose first call never reached the engine is sent once and shows its result in the same press", async ({ page }) => {
  await openSend(page);
  await lose(page);
  await hold(page);
  await run(page).click();
  await called(page, 1);
  await page.evaluate(() => {
    window.ownmcpShell.failing = null;
  });
  await release(page);
  await expect(result(page)).toContainText('"c-1-m2"');
  const [first, second, ...more] = await calls(page);
  expect(second).toEqual(first);
  expect(more).toEqual([]);
  expect(await writes(page)).toHaveLength(1);
});

test("a change that arrived is still known after a visit to Settings, and Run does not send it again", async ({ page }) => {
  await openSend(page);
  await settling(page, committed);
  await run(page).click();
  await expect(alert(page)).toHaveText(arrived);
  await settling(page, null);
  await reopen(page);
  await expect(selector(page)).toHaveText("alex-morgan");
  await expect(alert(page)).toHaveCount(0);
  await run(page).click();
  await expect(alert(page)).toHaveText(arrived);
  await expect(doAgain(page)).toBeVisible();
  expect(await writes(page)).toHaveLength(1);
});

test("an edit of a field, a pick of another account and an edit during the run each remove the sentence and its button", async ({ page }) => {
  await openSend(page);
  await settling(page, committed);
  await run(page).click();
  await expect(doAgain(page)).toBeVisible();
  await textField(page).fill("hi there");
  await expect(alert(page)).toHaveCount(0);
  await expect(doAgain(page)).toHaveCount(0);
  await run(page).click();
  await expect(alert(page)).toHaveText(arrived);
  await selector(page).click();
  await page.getByRole("option", { name: "alex-morgan-consulting", exact: true }).click();
  await expect(alert(page)).toHaveCount(0);
  await expect(doAgain(page)).toHaveCount(0);
  await hold(page);
  await run(page).click();
  await expect(run(page)).toBeDisabled();
  await textField(page).fill("bye");
  await release(page);
  await expect(run(page)).toBeEnabled();
  await expect(alert(page)).toHaveCount(0);
  await expect(doAgain(page)).toHaveCount(0);
  expect((await writes(page)).map(({ account }) => account)).toEqual(["alex-morgan", "alex-morgan", "alex-morgan-consulting"]);
});

test("Run keeps the focus and takes no second press while the tool runs", async ({ page }) => {
  await openSend(page);
  await hold(page);
  await run(page).focus();
  await page.keyboard.press("Enter");
  await expect(run(page)).toBeDisabled();
  await page.keyboard.press("Enter");
  await expect(run(page)).toBeFocused();
  await textField(page).press("Enter");
  await run(page).focus();
  await settle(page);
  await page.evaluate(() => {
    window.ownmcpShell.holding = [];
  });
  await release(page);
  await expect(run(page)).toBeEnabled();
  await expect(run(page)).toBeFocused();
  await textField(page).fill("hi again");
  await textField(page).press("Enter");
  await expect.poll(async () => (await sent(page)).at(-1)?.input["text"]).toBe("hi again");
  expect((await sent(page)).map(({ input }) => input["text"])).toEqual(["hi", "hi again"]);
});

test("a result with the fields of a receipt is shown as a result, for a first write and for a read", async ({ page }) => {
  const shaped = { duplicateOf: "c-0", outcome: "committed" };
  await openSend(page);
  await page.evaluate((shaped) => {
    window.ownmcpShell.results = { send_message: shaped, search_people: shaped };
  }, shaped);
  await run(page).click();
  await expect(result(page)).toHaveText(JSON.stringify(shaped, null, 2));
  await expect(doAgain(page)).toHaveCount(0);
  await page.goto("/tool/linkedin/search_people?keywords=designer");
  await grantDesktop(page, both);
  await page.evaluate((shaped) => {
    window.ownmcpShell.results = { search_people: shaped };
  }, shaped);
  await running(page);
  await run(page).click();
  await expect(result(page)).toHaveText(JSON.stringify(shaped, null, 2));
  await expect(alert(page)).toHaveCount(0);
});

test("Run after a pause on the only account sends nothing and asks once a second account is connected", async ({ page }) => {
  await openOnOnlyAccount(page);
  await pause(page, true);
  await run(page).click();
  await expect(alert(page)).toHaveText(pausedText);
  await connect(page, two);
  await run(page).click();
  await expect(selector(page)).toHaveText("Choose an account");
  await expect(run(page)).toHaveAccessibleDescription(reason);
  await expect(alert(page)).toHaveCount(0);
  expect(await writes(page)).toEqual([]);
  await choose(page, "Alex Morgan");
  await run(page).click();
  await expect(result(page)).toContainText('"c-1-m2"');
  expect((await writes(page)).map(({ account }) => account)).toEqual(["alex-morgan"]);
});

test("Run after a signed-out refusal on the only account sends nothing and asks once a second account is connected", async ({ page }) => {
  await openOnOnlyAccount(page);
  await refuse(page, "SignedOut");
  await run(page).click();
  await expect(alert(page)).toContainText("Your account is signed out right now.");
  await refuse(page, null);
  await connect(page, two);
  await run(page).click();
  await expect(selector(page)).toHaveText("Choose an account");
  await expect(run(page)).toHaveAccessibleDescription(reason);
  expect(await writes(page)).toEqual([]);
});

const leaveDuringRun = async (page: Page) => {
  await hold(page);
  await run(page).click();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.held())).toBe(1);
  await reopen(page);
  await expect(selector(page)).toHaveText("Alex Consulting");
  await page.evaluate(() => {
    window.ownmcpShell.holding = [];
  });
  await connect(page, two);
};

test("Run after a visit to Settings during a paused run sends the change once, to the account of that run, with a second account connected", async ({ page }) => {
  await openOnOnlyAccount(page);
  await pause(page, true);
  await leaveDuringRun(page);
  expect(await writes(page)).toEqual([]);
  await expect(selector(page)).toHaveText("Alex Consulting");
  await run(page).click();
  await expect(result(page)).toContainText('"c-1-m2"');
  expect((await writes(page)).map(({ account }) => account)).toEqual(["alex-morgan-consulting"]);
});

test("Run after a visit to Settings during a refused run sends nothing more and asks once a second account is connected", async ({ page }) => {
  await openOnOnlyAccount(page);
  await settling(page, refused);
  await leaveDuringRun(page);
  await settling(page, null);
  await run(page).click();
  await expect(selector(page)).toHaveText("Choose an account");
  await expect(run(page)).toHaveAccessibleDescription(reason);
  expect(await writes(page)).toHaveLength(1);
});

test("a Run that still waits when the person leaves the page sends nothing and leaves no account behind for the next visit", async ({ page }) => {
  await openSend(page);
  await hold(page, "catalog list");
  await refocus(page);
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.held())).toBe(1);
  await run(page).click();
  await expect(run(page)).toBeDisabled();
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await release(page);
  await page.goBack();
  await expect(selector(page)).toHaveText("Choose an account");
  await textField(page).press("Enter");
  await expect(selector(page)).toBeFocused();
  expect(await calls(page)).toEqual([]);
});

test("Run while the engine is away shows the error without a button, and the next Run sends the change once", async ({ page }) => {
  await openSend(page);
  await page.evaluate(() => {
    window.ownmcpShell.answering = false;
  });
  await run(page).click();
  await expect(alert(page)).toHaveText('This tool did not finish running. OwnMCP got no answer. You can select "Run" to try again. Quit and reopen OwnMCP if this keeps happening.');
  await expect(doAgain(page)).toHaveCount(0);
  await page.evaluate(() => {
    window.ownmcpShell.answering = true;
  });
  await run(page).click();
  await expect(result(page)).toContainText('"c-1-m2"');
  expect(await calls(page)).toHaveLength(1);
});

test('"Do this again" on the only account sends to that account once a second one is connected', async ({ page }) => {
  await openOnOnlyAccount(page);
  await settling(page, lost);
  await run(page).click();
  await expect(alert(page)).toHaveText(lookFirst);
  await connect(page, two);
  await settling(page, null);
  await doAgain(page).click();
  await expect(result(page)).toContainText('"c-1-m2"');
  expect((await writes(page)).map(({ account }) => account)).toEqual(["alex-morgan-consulting", "alex-morgan-consulting"]);
});

const focusIn = (page: Page, outcome: string) => page.evaluate((outcome) => document.activeElement !== document.body && document.activeElement?.querySelector(outcome) != null, outcome);

test('"Do this again" works from the keyboard, takes no press while it runs and hands the focus to what replaces it', async ({ page }) => {
  await openSend(page);
  await settling(page, committed);
  await textField(page).press("Enter");
  await expect(alert(page)).toHaveText(arrived);
  await expect(page.locator("form").filter({ has: doAgain(page) })).toHaveCount(0);
  await textField(page).press("Enter");
  await looked(page, 1);
  await expect(run(page)).toBeEnabled();
  expect(await writes(page)).toHaveLength(1);
  await doAgain(page).focus();
  await hold(page);
  await page.keyboard.press("Enter");
  await expect(doAgain(page)).toBeDisabled();
  await page.keyboard.press("Enter");
  await release(page);
  await called(page, 3);
  await expect(doAgain(page)).toBeEnabled();
  await expect(alert(page)).toHaveText(lookFirst);
  await expect(doAgain(page)).toBeFocused();
  expect(await writes(page)).toHaveLength(2);
  await page.keyboard.press("Space");
  await called(page, 4);
  await expect(doAgain(page)).toBeEnabled();
  await expect(alert(page)).toHaveText(arrived);
  expect(await writes(page)).toHaveLength(2);
  await settling(page, { outcome: "rejected", error: { _tag: "RequestDenied" } });
  await page.keyboard.press("Space");
  await expect(alert(page)).toHaveText(denied);
  await expect(doAgain(page)).toBeEnabled();
  await expect(doAgain(page)).toBeFocused();
  await settling(page, fresh);
  await page.keyboard.press("Space");
  await expect(alert(page)).toHaveText(lookFirst);
  await expect(doAgain(page)).toBeEnabled();
  await page.keyboard.press("Space");
  await expect(doAgain(page)).toHaveCount(0);
  await expect.poll(() => focusIn(page, "[role=alert]")).toBe(true);
  await textField(page).fill("bye");
  await settling(page, lost);
  await textField(page).press("Enter");
  await expect(alert(page)).toHaveText(lookFirst);
  await settling(page, null);
  await doAgain(page).focus();
  await page.keyboard.press("Enter");
  await expect(result(page)).toContainText('"c-1-m2"');
  await expect.poll(() => focusIn(page, '[data-slot="tool-result"]')).toBe(true);
});

const repeated = async (page: Page, key: string) => {
  for (let repeat = 0; repeat < 4; repeat += 1) {
    await page.keyboard.down(key);
    await settle(page);
  }
};

test("Enter held in a field sends a change once, and Enter pressed again right after it sends the next one", async ({ page }) => {
  await openSend(page);
  await textField(page).focus();
  await page.keyboard.down("Enter");
  await expect(result(page)).toBeVisible();
  await repeated(page, "Enter");
  expect(await writes(page)).toHaveLength(1);
  await page.keyboard.up("Enter");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await writes(page)).length).toBe(2);
});

test('Enter held on "Do this again" sends a change once more, and the next Enter finds the copy whose answer was lost', async ({ page }) => {
  await openSend(page);
  await settling(page, committed);
  await run(page).click();
  await expect(alert(page)).toHaveText(arrived);
  await doAgain(page).focus();
  await page.keyboard.down("Enter");
  await called(page, 3);
  await expect(doAgain(page)).toBeEnabled();
  await repeated(page, "Enter");
  expect(await writes(page)).toHaveLength(2);
  await page.keyboard.up("Enter");
  await page.keyboard.press("Enter");
  await called(page, 4);
  await expect(doAgain(page)).toBeEnabled();
  await expect(alert(page)).toHaveText(arrived);
  expect(await writes(page)).toHaveLength(2);
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await writes(page)).length).toBe(3);
});

test("Enter held in a field without an account stops at the closed selector, and Enter held on the selector opens it and picks none", async ({ page }) => {
  await page.goto("/tool/linkedin/send_message?conversation=c-1&text=hi");
  await grantDesktop(page, both);
  await running(page);
  await expect(selector(page)).toHaveText("Choose an account");
  await textField(page).focus();
  await page.keyboard.down("Enter");
  await expect(selector(page)).toBeFocused();
  await repeated(page, "Enter");
  await expect(selector(page)).toBeFocused();
  await expect(selector(page)).toHaveAttribute("aria-expanded", "false");
  await expect(selector(page)).toHaveText("Choose an account");
  await page.keyboard.up("Enter");
  await page.keyboard.down("Enter");
  await expect(selector(page)).toHaveAttribute("aria-expanded", "true");
  await repeated(page, "Enter");
  await expect(selector(page)).toHaveAttribute("aria-expanded", "true");
  await expect(selector(page)).toHaveText("Choose an account");
  await page.keyboard.up("Enter");
  expect(await calls(page)).toEqual([]);
});

test("a held Enter still makes new lines in a field with several lines, and a held Space still types in a field", async ({ page }) => {
  await openSend(page);
  await page.evaluate(() => document.querySelector("form")?.append(document.createElement("textarea")));
  const lines = page.locator("form textarea");
  await lines.focus();
  await repeated(page, "Enter");
  await page.keyboard.up("Enter");
  await expect(lines).toHaveValue("\n".repeat(4));
  await textField(page).fill("");
  await repeated(page, "Space");
  await page.keyboard.up("Space");
  await expect(textField(page)).toHaveValue(" ".repeat(4));
  expect(await writes(page)).toEqual([]);
});

test("the selector is locked when the person comes back while the engine is away, and has its accounts once the engine is back", async ({ page }) => {
  await openSend(page);
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await page.evaluate(() => {
    window.ownmcpShell.answering = false;
  });
  await page.goBack();
  await expect(alert(page)).toContainText("This tool could not be loaded.");
  await expect(selector(page)).toBeDisabled();
  await selector(page).click({ force: true });
  await expect(selector(page)).toHaveAttribute("aria-expanded", "false");
  for (const key of ["Enter", "Space", "ArrowDown"]) {
    await selector(page).press(key);
    await expect(selector(page)).toHaveAttribute("aria-expanded", "false");
  }
  await running(page);
  await expect(selector(page)).toHaveText("Choose an account");
  await selector(page).click();
  await expect(page.getByRole("option")).toHaveText(["alex-morgan", "alex-morgan-consulting"]);
});

const reload = async (page: Page) => {
  await page.reload();
  await expect(page.locator("[data-location]")).toBeVisible();
  await grantDesktop(page, both);
};

const restart = async (page: Page) => {
  await reload(page);
  await running(page);
};

const onDisk = (page: Page) => page.evaluate(() => JSON.stringify(Object.entries(localStorage)));

const intentOf = async (page: Page) => {
  const [first] = await calls(page);
  expect(first?.intentId).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
  return first?.intentId ?? "";
};

const asksAgain = async (page: Page, intentId: string | null, sentence = lookFirst) => {
  await restart(page);
  await expect(selector(page)).toHaveText("alex-morgan");
  await run(page).click();
  await expect(alert(page)).toHaveText(sentence);
  expect((await calls(page)).map((call) => call.intentId)).toEqual(intentId === null ? [] : [intentId]);
  expect(await writes(page)).toEqual([]);
};

const loseWrite = async (page: Page) => {
  await openSend(page);
  await settling(page, lost);
  await run(page).click();
  await expect(alert(page)).toHaveText(lookFirst);
  expect(await writes(page)).toHaveLength(1);
  return intentOf(page);
};

test("a change without an answer keeps its account when the app opens again, and Run asks about it and sends nothing", async ({ page }) => {
  await loseWrite(page);
  await restart(page);
  await expect(selector(page)).toHaveText("alex-morgan");
  await run(page).click();
  await expect(alert(page)).toHaveText(lookFirst);
  expect(await calls(page)).toEqual([]);
  expect(await writes(page)).toEqual([]);
});

test("a change without an answer leaves the other account free when the app opens again", async ({ page }) => {
  const intentId = await loseWrite(page);
  await restart(page);
  await expect(selector(page)).toHaveText("alex-morgan");
  await selector(page).click();
  await page.getByRole("option", { name: "alex-morgan-consulting", exact: true }).click();
  await run(page).click();
  await expect(result(page)).toBeVisible();
  expect(await writes(page)).toEqual([{ account: "alex-morgan-consulting", intentId: await intentOf(page) }]);
  expect(await intentOf(page)).not.toBe(intentId);
  expect(await onDisk(page)).toContain(intentId);
});

test("a change that arrived with an unreadable answer is over once the page says so, and the same values are a new change when the app opens again", async ({ page }) => {
  await openSend(page);
  await settling(page, committed);
  await run(page).click();
  await expect(alert(page)).toHaveText(arrived);
  const intentId = await intentOf(page);
  expect(await onDisk(page)).not.toContain(intentId);
  await restart(page);
  await choose(page, "alex-morgan");
  await run(page).click();
  await expect(result(page)).toBeVisible();
  expect(await intentOf(page)).not.toBe(intentId);
});

test("a change that the end of the app cut off keeps its account after a sign-out", async ({ page }) => {
  await openSend(page);
  await hold(page);
  await run(page).click();
  await called(page, 1);
  const intentId = await intentOf(page);
  await restart(page);
  await refuse(page, "SignedOut");
  await run(page).click();
  await expect(alert(page)).toContainText("Your account is signed out right now.");
  await asksAgain(page, intentId, arrived);
});

for (const { moment, failing } of [
  { moment: "after the engine took the change", failing: null },
  { moment: "before the engine took the change", failing: { _tag: "OutcomeUnknown" } },
] as const) {
  test(`a change is sent once when the app ends during Run, ${moment}`, async ({ page }) => {
    await openSend(page);
    await page.evaluate((failing) => {
      window.ownmcpShell.failing = failing;
    }, failing);
    await hold(page);
    await run(page).click();
    await called(page, 1);
    const intentId = await intentOf(page);
    const before = await writes(page);
    await restart(page);
    await expect(selector(page)).toHaveText("alex-morgan");
    await run(page).click();
    await expect(failing === null ? alert(page) : result(page)).toContainText(failing === null ? arrived : '"c-1-m2"');
    expect(await calls(page)).toEqual([{ tool: "send_message", account: "alex-morgan", intentId }]);
    expect([...before, ...(await writes(page))]).toEqual([{ account: "alex-morgan", intentId }]);
  });
}

test("a change with a result leaves nothing behind, and the next one after the app opens again is a new one", async ({ page }) => {
  await openSend(page);
  await run(page).click();
  await expect(result(page)).toBeVisible();
  const intentId = await intentOf(page);
  expect(await onDisk(page)).not.toContain(intentId);
  await restart(page);
  await choose(page, "alex-morgan");
  await run(page).click();
  await expect(result(page)).toBeVisible();
  expect(await intentOf(page)).not.toBe(intentId);
});

test("a refused change asks for its account when the app opens again, and keeps its intent id on that account", async ({ page }) => {
  await openSend(page);
  await refuse(page, "SignedOut");
  await run(page).click();
  await expect(alert(page)).toContainText("Your account is signed out right now.");
  const intentId = await intentOf(page);
  await restart(page);
  await choose(page, "alex-morgan");
  await run(page).click();
  await expect(result(page)).toBeVisible();
  expect(await intentOf(page)).toBe(intentId);
  expect(await onDisk(page)).not.toContain(intentId);
});

test("a change without an answer is still known after 29 days and gone after 31", async ({ page }) => {
  const sentAt = Date.now();
  const intentId = await loseWrite(page);
  const passed = (days: number) => page.clock.setFixedTime(sentAt + days * 24 * 60 * 60 * 1000);
  await passed(29);
  await restart(page);
  await expect(selector(page)).toHaveText("alex-morgan");
  await passed(31);
  await reload(page);
  expect(await onDisk(page)).not.toContain(intentId);
  await running(page);
  await expect(selector(page)).toHaveText("Choose an account");
});

test("nothing on the disk has the text of a message, a field or its value while a change is open, refused or answered", async ({ page }) => {
  const fields = { conversation: "Dana Whitfield & Søn", text: "Lunch at 12:30?" };
  await page.goto(`/tool/linkedin/send_message?${new URLSearchParams(fields)}`);
  await grantDesktop(page, both);
  await running(page);
  await choose(page, "alex-morgan");
  const secrets = [...Object.keys(fields), ...Object.values(fields), "Dana", "Lunch"].flatMap((text) => [text, encodeURIComponent(text)]);
  const shows = async () => {
    const disk = await onDisk(page);
    expect(secrets.filter((secret) => disk.includes(secret))).toEqual([]);
    return disk;
  };
  await settling(page, lost);
  await hold(page);
  await run(page).click();
  await called(page, 1);
  const intentId = await intentOf(page);
  expect(await shows()).toContain(intentId);
  await page.evaluate(() => window.ownmcpShell.release());
  await expect(alert(page)).toHaveText(lookFirst);
  expect(await shows()).toContain(intentId);
  await refuse(page, "SignedOut");
  await doAgain(page).click();
  await expect(alert(page)).toContainText("Your account is signed out right now.");
  expect(await shows()).toContain(intentId);
  await refuse(page, null);
  await settling(page, null);
  await run(page).click();
  await expect(alert(page)).toHaveText(lookFirst);
  await doAgain(page).click();
  await expect(result(page)).toBeVisible();
  expect(await shows()).not.toContain(intentId);
});

for (const { kept, broken } of [
  { kept: "is cut off", broken: "[{" },
  { kept: "has another shape", broken: '{"writes":[]}' },
  { kept: "has writes of another version", broken: '[null,3,"open",{"digest":1},{"version":2}]' },
]) {
  test(`the app opens and asks before a second copy when what it kept ${kept}`, async ({ page }) => {
    const intentId = await loseWrite(page);
    expect(await onDisk(page)).toContain(intentId);
    await page.evaluate((broken) => {
      for (const key of Object.keys(localStorage)) localStorage.setItem(key, broken);
    }, broken);
    await restart(page);
    await choose(page, "alex-morgan");
    await run(page).click();
    await expect(alert(page)).toHaveText(lookFirst);
    expect(await writes(page)).toEqual([]);
  });
}

test("a change without an answer keeps its intent id while the app is open when nothing can be kept", async ({ page }) => {
  await page.addInitScript(() => {
    const refuse = () => {
      throw new DOMException("The store is closed.", "SecurityError");
    };
    Object.defineProperty(window, "localStorage", { value: { getItem: refuse, setItem: refuse, removeItem: refuse } });
  });
  const intentId = await loseWrite(page);
  await settling(page, null);
  await run(page).click();
  await looked(page, 2);
  await expect(alert(page)).toHaveText(lookFirst);
  expect(await writes(page)).toEqual([{ account: "alex-morgan", intentId }]);
});

const remove = (page: Page) => connect(page, { "alex-morgan-consulting": "alex-morgan-consulting" });

test("a change without an answer leaves the disk once its account is removed while the app is open", async ({ page }) => {
  const intentId = await loseWrite(page);
  expect(await onDisk(page)).toContain(intentId);
  await remove(page);
  await refocus(page);
  await expect.poll(() => onDisk(page)).not.toContain(intentId);
});

test("a change without an answer is gone when the app opens again after its account was removed, and the other account is shown", async ({ page }) => {
  const intentId = await loseWrite(page);
  await reload(page);
  await remove(page);
  await running(page);
  await expect(selector(page)).toHaveText("alex-morgan-consulting");
  await expect(run(page)).toBeEnabled();
  expect(await onDisk(page)).not.toContain(intentId);
});

const disconnect = (page: Page) =>
  page.evaluate(() => {
    const { access } = window.ownmcpShell;
    window.ownmcpShell.access = { ...access, accounts: access.accounts.map((held) => (held.selector === "alex-morgan" ? { ...held, state: "disconnected" as const } : held)) };
  });

const accountReads = (page: Page) => page.evaluate(() => window.ownmcpShell.requests.filter((sent) => sent === "account list").length);

test("a change without an answer is known again after its account was disconnected while the app was open and is connected again", async ({ page }) => {
  const intentId = await loseWrite(page);
  await disconnect(page);
  const before = await accountReads(page);
  await refocus(page);
  await expect.poll(() => accountReads(page)).toBeGreaterThan(before);
  await settle(page);
  expect(await onDisk(page)).toContain(intentId);
  await asksAgain(page, null);
});

const standing = (state: "paused" | "signedOut") => async (page: Page) => {
  await page.evaluate((state) => {
    const { access } = window.ownmcpShell;
    window.ownmcpShell.access = { ...access, accounts: access.accounts.map((held) => ({ ...held, state })) };
  }, state);
  await running(page);
  await expect(selector(page)).toHaveText("alex-morgan");
};

for (const { while: state, meet } of [
  {
    while: "the accounts cannot be read",
    meet: async (page: Page) => {
      await page.evaluate(() => {
        window.ownmcpShell.accountsFailing = { _tag: "StoreRefused" };
      });
      await running(page);
      await expect(alert(page)).toContainText("This tool could not be loaded.");
    },
  },
  {
    while: "the engine still starts",
    meet: async (page: Page) => {
      await expect(page.getByText("Starting OwnMCP", { exact: true })).toBeVisible();
    },
  },
  {
    while: "its account is disconnected, and the app then shows the other account",
    meet: async (page: Page) => {
      await disconnect(page);
      await running(page);
      await expect(selector(page)).toHaveText("alex-morgan-consulting");
      await expect(run(page)).toBeEnabled();
    },
  },
  { while: "its account is paused", meet: standing("paused") },
  { while: "its account is signed out", meet: standing("signedOut") },
]) {
  test(`a change without an answer stays known when the app opens while ${state}`, async ({ page }) => {
    const intentId = await loseWrite(page);
    await reload(page);
    await meet(page);
    expect(await onDisk(page)).toContain(intentId);
  });
}

test('a change whose tool takes another input after an update of the app is not sent by Run, and "Do this again" sends it', async ({ page }) => {
  const intentId = await loseWrite(page);
  await reload(page);
  await page.evaluate(() => {
    window.ownmcpShell.tools = window.ownmcpShell.tools.map((tool) =>
      tool.name === "send_message" ? { ...tool, input: { type: "object", properties: { conversation: { type: "array", items: { type: "string" } }, text: { type: "string" } }, additionalProperties: false } } : tool,
    );
  });
  await running(page);
  await expect(selector(page)).toHaveText("alex-morgan");
  await run(page).click();
  await expect(alert(page)).toHaveText(lookFirst);
  expect(await calls(page)).toEqual([]);
  await doAgain(page).click();
  await expect(result(page)).toBeVisible();
  const [again, ...more] = await writes(page);
  expect(again?.intentId).not.toBe(intentId);
  expect(more).toEqual([]);
});

test('a change that no longer fits its tool after an update of the app is not sent by Run, and only "Do this again" asks for the missing value', async ({ page }) => {
  const intentId = await loseWrite(page);
  await reload(page);
  await page.evaluate(() => {
    window.ownmcpShell.tools = window.ownmcpShell.tools.map((tool) =>
      tool.name === "send_message"
        ? { ...tool, input: { type: "object", properties: { conversation: { type: "string" }, text: { type: "string" }, subject: { type: "string" } }, required: ["conversation", "text", "subject"], additionalProperties: false } }
        : tool,
    );
  });
  await running(page);
  await expect(selector(page)).toHaveText("alex-morgan");
  await run(page).click();
  await expect(alert(page)).toHaveText(lookFirst);
  expect(await calls(page)).toEqual([]);
  expect(await onDisk(page)).toContain(intentId);
  await doAgain(page).click();
  await expect(alert(page)).toContainText("Check what you entered for missing or unusable values: subject.");
  expect(await calls(page)).toEqual([]);
});

const already = "This tool did not finish running. The same change already went out, so OwnMCP sent nothing now.";

const waits = (time: string) => `OwnMCP cannot tell whether your change arrived on the site. Check there first. If it is missing, you can do this again from ${time}.`;

const firstAttempt = (page: Page) => page.evaluate(() => window.ownmcpShell.looks.at(-1));

const loseNow = async (page: Page, next: MockedShell["settling"] = lost) => {
  await openSend(page);
  await settling(page, next);
  await run(page).click();
  await expect(alert(page)).toHaveText(lookFirst);
  await settling(page, null);
};

test("for a minute after a lost change the page names the time of the next try, also when the app opens again, and then the button comes by itself", async ({ page }) => {
  await page.clock.install({ time: new Date(2027, 0, 4, 14, 30, 40) });
  await openSend(page);
  await settling(page, fresh);
  await run(page).click();
  await expect(alert(page)).toHaveText(waits("14:32"));
  await expect(doAgain(page)).toHaveCount(0);
  await restart(page);
  await run(page).click();
  await expect(alert(page)).toHaveText(waits("14:32"));
  await expect(doAgain(page)).toHaveCount(0);
  await page.clock.fastForward(45_000);
  await expect(alert(page)).toHaveText(waits("14:32"));
  await expect(doAgain(page)).toHaveCount(0);
  await page.clock.fastForward(15_000);
  await expect(alert(page)).toHaveText(lookFirst);
  expect(await writes(page)).toEqual([]);
  await doAgain(page).click();
  await expect(result(page)).toContainText('"c-1-m2"');
  expect(await writes(page)).toEqual([{ account: "alex-morgan", repeatOf: await firstAttempt(page) }]);
});

const clicksOnceMore = (page: Page, sentence: string) =>
  page.evaluate((sentence) => {
    const clicksAfter = (frames: number) =>
      requestAnimationFrame(() => {
        if (frames > 0) return clicksAfter(frames - 1);
        document.getElementById("do-again")?.click();
      });
    new MutationObserver((_, observer) => {
      if (document.querySelector("[role=alert]")?.textContent !== sentence) return;
      observer.disconnect();
      clicksAfter(2);
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  }, sentence);

for (const { press, clicks } of [
  { press: "one press", clicks: (page: Page) => doAgain(page).click() },
  { press: "a double click", clicks: (page: Page) => doAgain(page).dblclick() },
  {
    press: "a click and a second one right after the answer",
    clicks: async (page: Page) => {
      await clicksOnceMore(page, already);
      await doAgain(page).click();
    },
  },
]) {
  test(`${press} of "Do this again" after the change arrived after all sends nothing and says so, and the next press sends one copy`, async ({ page }) => {
    await loseNow(page);
    await page.evaluate(() => window.ownmcpShell.settles("committed"));
    await clicks(page);
    await expect(alert(page)).toHaveText(already);
    await expect(doAgain(page)).toBeEnabled();
    expect(await writes(page)).toHaveLength(1);
    await doAgain(page).click();
    await expect(result(page)).toContainText('"c-1-m2"');
    expect(await writes(page)).toHaveLength(2);
  });
}

test('Enter held on "Do this again" after the change arrived after all sends nothing', async ({ page }) => {
  await loseNow(page);
  await page.evaluate(() => window.ownmcpShell.settles("committed"));
  await doAgain(page).focus();
  await page.keyboard.down("Enter");
  await expect(alert(page)).toHaveText(already);
  await expect(doAgain(page)).toBeEnabled();
  await repeated(page, "Enter");
  await page.keyboard.up("Enter");
  expect(await writes(page)).toHaveLength(1);
});

test('a double click on "Do this again" sends one copy of a lost change', async ({ page }) => {
  await loseNow(page);
  await hold(page);
  await doAgain(page).dblclick();
  await release(page);
  await expect(result(page)).toContainText('"c-1-m2"');
  expect(await writes(page)).toHaveLength(2);
  expect(await calls(page)).toHaveLength(3);
});

test("a lost answer that the change had arrived is asked for again before the next copy goes out", async ({ page }) => {
  await loseNow(page);
  await hold(page, "attempt show");
  await doAgain(page).click();
  await expect.poll(() => page.evaluate(() => window.ownmcpShell.held())).toBe(1);
  await page.evaluate(() => {
    window.ownmcpShell.settles("committed");
    window.ownmcpShell.losing = true;
    window.ownmcpShell.release();
  });
  await expect(alert(page)).toHaveText(arrived);
  await expect(doAgain(page)).toBeEnabled();
  expect(await writes(page)).toHaveLength(1);
  await page.evaluate(() => {
    window.ownmcpShell.losing = false;
  });
  await doAgain(page).click();
  await expect(result(page)).toContainText('"c-1-m2"');
  expect(await writes(page)).toHaveLength(2);
});

test("a copy whose own answer was lost is named by the next press, which sends nothing", async ({ page }) => {
  await loseNow(page);
  await settling(page, lost);
  await doAgain(page).click();
  await called(page, 3);
  await expect(doAgain(page)).toBeEnabled();
  await expect(alert(page)).toHaveText(lookFirst);
  await settling(page, null);
  await doAgain(page).click();
  await called(page, 4);
  await expect(doAgain(page)).toBeEnabled();
  await expect(alert(page)).toHaveText(lookFirst);
  expect(await writes(page)).toHaveLength(2);
  await doAgain(page).click();
  await expect(result(page)).toContainText('"c-1-m2"');
  const [, second, third, ...more] = await writes(page);
  expect(third?.repeatOf).not.toBe(second?.repeatOf);
  expect(more).toEqual([]);
});

for (const { told, settled } of [
  { told: "a lost change", settled: "maybe_committed" },
  { told: "a change that had arrived", settled: "committed" },
] as const) {
  test(`a copy of ${told} that the site refused shows the reason of the site, and the next "Do this again" sends one more copy`, async ({ page }) => {
    await loseNow(page);
    if (settled === "committed") {
      await page.evaluate(() => window.ownmcpShell.settles("committed"));
      await doAgain(page).click();
      await expect(alert(page)).toHaveText(already);
      await expect(doAgain(page)).toBeEnabled();
    }
    await settling(page, { outcome: "rejected", error: { _tag: "RequestDenied" } });
    await doAgain(page).dblclick();
    await expect(alert(page)).toHaveText(denied);
    await expect(doAgain(page)).toBeEnabled();
    expect(await writes(page)).toHaveLength(2);
    await settling(page, null);
    await doAgain(page).click();
    await expect(result(page)).toContainText('"c-1-m2"');
    await expect(alert(page)).toHaveCount(0);
    await expect(doAgain(page)).toHaveCount(0);
    const [, refusedCopy, sentCopy, ...more] = await writes(page);
    expect(refusedCopy).toEqual({ account: "alex-morgan", repeatOf: expect.any(String) });
    expect(sentCopy).toEqual(refusedCopy);
    expect(more).toEqual([]);
  });
}

test("a copy that the engine calls refused shows a refusal and starts no new change", async ({ page }) => {
  await loseNow(page);
  await refuse(page, "AttemptRejected");
  await doAgain(page).click();
  await expect(alert(page)).toContainText("This tool did not finish running.");
  await expect(doAgain(page)).toBeEnabled();
  expect(await page.evaluate(() => window.ownmcpShell.calls.slice(2).map(({ intentId, repeatOf }) => [typeof intentId, typeof repeatOf]))).toEqual([["undefined", "string"]]);
  await refuse(page, null);
  await doAgain(page).click();
  await expect(result(page)).toContainText('"c-1-m2"');
  expect(await writes(page)).toHaveLength(2);
});

test("a copy of an arrived change whose answer was lost is never called arrived", async ({ page }) => {
  await loseNow(page);
  await page.evaluate(() => window.ownmcpShell.settles("committed"));
  await doAgain(page).click();
  await expect(alert(page)).toHaveText(already);
  await settling(page, lost);
  for (const count of [4, 5]) {
    await doAgain(page).click();
    await called(page, count);
    await expect(alert(page)).toHaveText(lookFirst);
    await expect(doAgain(page)).toBeEnabled();
    expect(await writes(page)).toHaveLength(2);
  }
  await settling(page, null);
  await doAgain(page).click();
  await expect(result(page)).toContainText('"c-1-m2"');
  expect(await writes(page)).toHaveLength(3);
});

test('the same change that already went out sends nothing on Run, and "Do this again" sends it once more', async ({ page }) => {
  await openSend(page);
  await page.evaluate(() => {
    window.ownmcpShell.remembers = true;
  });
  await run(page).click();
  await expect(result(page)).toContainText('"c-1-m2"');
  for (const press of [1, 2]) {
    await run(page).click();
    await called(page, 1 + press);
    await expect(alert(page)).toHaveText(already);
  }
  expect(await writes(page)).toHaveLength(1);
  await doAgain(page).click();
  await expect(result(page)).toContainText('"c-1-m2"');
  expect(await writes(page)).toEqual([{ account: "alex-morgan", intentId: expect.any(String) }, { account: "alex-morgan", repeatOf: expect.any(String) }]);
});

test("a change that is still at the site has no button, and the page shows how it ended", async ({ page }) => {
  await page.clock.install();
  await openSend(page);
  await settling(page, { ...lost, outcome: "pending" });
  await run(page).click();
  await expect(alert(page)).toHaveText("OwnMCP cannot tell whether your change arrived on the site. Check there first.");
  await expect(doAgain(page)).toHaveCount(0);
  await page.clock.fastForward(5_000);
  await looked(page, 2);
  await expect(doAgain(page)).toHaveCount(0);
  await page.evaluate(() => window.ownmcpShell.settles("committed"));
  await page.clock.fastForward(5_000);
  await expect(alert(page)).toHaveText(arrived);
  await expect(doAgain(page)).toBeEnabled();
  expect(await writes(page)).toHaveLength(1);
});

test('"Do this again" sends a new change when the engine no longer knows the earlier one', async ({ page }) => {
  await loseNow(page);
  await page.evaluate(() => window.ownmcpShell.forgets());
  await doAgain(page).click();
  await expect(result(page)).toContainText('"c-1-m2"');
  const [first, second, ...more] = await writes(page);
  expect(second).toEqual({ account: "alex-morgan", intentId: expect.any(String) });
  expect(second?.intentId).not.toBe(first?.intentId);
  expect(more).toEqual([]);
});
