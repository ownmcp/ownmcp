import { expect, running, test } from "./fixture.ts";

test("Assistants lists each client profile as a link to its page", async ({ page }) => {
  await page.goto("/assistants");
  await running(page);
  const row = page.getByRole("link", { name: /Claude Desktop/ });
  await expect(row).toContainText("Not used yet");
  await expect(row).toContainText("This device");
  await row.click();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/assistant/claude-desktop");
  await expect(page.getByRole("heading", { level: 1, name: "Claude Desktop" })).toBeFocused();
  await expect(page.getByRole("link", { name: "Assistants" })).toHaveAttribute("aria-current", "page");
});

test("an assistant's switch turns desktop control on through the engine", async ({ page }) => {
  await page.goto("/assistant/claude-desktop");
  await running(page);
  const control = page.getByRole("switch", { name: "Change OwnMCP settings" });
  await expect(control).not.toBeChecked();
  await expect(page.getByText("On this device, not used yet", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "In OwnMCP, Claude Desktop can" })).toBeVisible();
  await control.click();
  await expect(control).toBeChecked();
});

test("an assistant's heading keeps its name when a later read fails", async ({ page }) => {
  await page.goto("/assistant/claude-desktop");
  await running(page);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Claude Desktop");
  await page.evaluate(() => {
    window.ownmcpShell.answering = false;
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Claude Desktop");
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
  await page.getByRole("link", { name: "Assistants" }).click();
  await expect(page.getByRole("link", { name: /Claude Desktop/ })).toContainText("Not used yet");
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
  await page.getByRole("link", { name: "Assistants" }).click();
  await expect(page.getByRole("link", { name: /Claude Desktop/ })).toContainText("Not used yet");
});

test("an unknown assistant shows the engine's failure", async ({ page }) => {
  await page.goto("/assistant/nobody");
  await running(page);
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Assistant");
});

test("Activity and an integration show their placeholder text", async ({ page }) => {
  await page.goto("/activity");
  await expect(page.getByText("Nothing yet", { exact: true })).toBeVisible();
  await expect(page.getByText("When an assistant reads or changes something in your accounts, it shows up here.", { exact: true })).toBeVisible();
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

for (const path of ["/nowhere", "/tool/mail/send?to=%GG"]) {
  test(`${path} opens Inbox in place of the unknown page`, async ({ page }) => {
    await page.goto("/settings");
    const entries = await page.evaluate(() => history.length);
    await page.goto(path);
    await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/inbox");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Inbox");
    expect(await page.evaluate(() => history.length)).toBe(entries + 1);
  });
}

test("the saved place of a tool page keeps no input value", async ({ page }) => {
  await page.goto("/tool/mail/send?to=a%40b.example");
  await page.getByRole("link", { name: "Activity" }).click();
  await page.goBack();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/tool/mail/send?to=a%40b.example");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("ownmcp.view") ?? "{}").location)).toBe("/tool/mail/send");
});

test("a history entry with a malformed path opens Inbox in its place", async ({ page }) => {
  await page.goto("/settings");
  await page.evaluate(() => {
    history.pushState(null, "", "/integration/%GG");
    history.pushState(null, "", "/settings");
  });
  await page.goBack();
  await expect(page.locator("[data-location]")).toHaveAttribute("data-location", "/inbox");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Inbox");
});

test("an Assistants row keeps its open button inside the row in the narrowest docked window", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 720 });
  await page.goto("/assistants");
  await running(page);
  await expect(page.getByRole("button", { name: "Sidebar" })).toHaveAttribute("aria-expanded", "true");
  const row = page.getByRole("link", { name: /Claude Desktop/ });
  await expect(row).toContainText("This device");
  const [outer, open] = await Promise.all([row.boundingBox(), row.locator(":scope > span:nth-child(4)").boundingBox()]);
  expect((open?.x ?? Infinity) + (open?.width ?? 0)).toBeLessThanOrEqual((outer?.x ?? 0) + (outer?.width ?? 0));
});
