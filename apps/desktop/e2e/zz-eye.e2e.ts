import type { Locator, Page } from "@playwright/test";
import { set, sites } from "./accounts.ts";
import { expect, settle, test } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";
import { begun, calls, move, open } from "./sign-in-steps.ts";

const services = { moodle: { ...sites.whatsapp, label: "Moodle", auth: "steps" }, telegram: { ...sites.whatsapp, label: "Telegram", auth: "steps" } } as const;

type Service = keyof typeof services;

type Step = Extract<Parameters<MockedShell["moveSignIn"]>[0], { readonly state: "step" }>["step"];

type Fields = Extract<Step, { readonly kind: "input" }>["fields"];

const userName = { name: "username", label: "User name", secret: false, kind: "user_name" } as const;

const password = { name: "password", label: "Password", secret: true, kind: "password" } as const;

const code = { name: "code", label: "Code", secret: false, kind: "code" } as const;

const pin = { name: "pin", label: "PIN", secret: true, kind: "pin" } as const;

const actions = {
  school: "Sign in to your school",
  password: "Use the extra password you set in Telegram for new devices.",
  code: "Telegram sent a code to the Telegram app on your phone. Type it here.",
  pin: "Use the PIN you set in Telegram for your encrypted chats.",
} as const;

type Asked = { readonly id?: string; readonly kind?: "input" | "unlock"; readonly action: string; readonly fields: Fields; readonly refused?: true; readonly source?: "provider" | "engine" };

const asks = ({ id = "one", kind = "input", action, fields, refused, source = "engine" }: Asked) =>
  ({
    state: "step",
    step: { kind, id, place: { device: "this_device", destination: "", action, outcome: "" }, fields, ...(refused === undefined ? {} : { refused }) },
    cutoff: { at: "2026-12-03T14:36:00.000Z", seconds: 60, source },
  }) as const;

const school = { action: actions.school, fields: [userName, password] } as const;

const account = (integration: Service, label: string) => ({ selector: `${integration}-1`, label, integration, state: "signedOut" }) as const;

const asked = async (page: Page, service: Service, step: Asked, { site = null, label }: { readonly site?: string | null; readonly label?: string } = {}) => {
  const shown = await open(page, { [service]: services[service] }, label === undefined ? [] : [account(service, label)]);
  await set(page, { signInSite: site });
  await (label === undefined ? shown.first : shown.row(label).locator("[data-part=step]").getByRole("button")).click();
  await begun(page);
  await move(page, asks(step));
  const { dialog, press } = shown;
  const field = (name: string) => dialog.getByRole("textbox", { name, exact: true }).or(dialog.getByLabel(name, { exact: true }));
  const note = dialog.getByRole("status");
  await expect(note).toHaveCount(1);
  return { ...shown, field, note, next: press("Continue"), eye: (name: string) => dialog.getByRole("button", { name, exact: true }) };
};

const given = async (page: Page) => (await calls(page)).replies;

const isRed = (field: Locator) => expect(field).toHaveAttribute("aria-invalid", "true");

const isCalm = (field: Locator) => expect(field).not.toHaveAttribute("aria-invalid", "true");

const marked = (field: Locator) => field.evaluate((input) => (input instanceof HTMLInputElement ? input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0) : null));

test.describe("a user name and a password", () => {
  const filled = async (page: Page, more?: Parameters<typeof asked>[3]) => {
    const shown = await asked(page, "moodle", school, more);
    await shown.field("User name").fill("alex.morgan");
    await shown.field("Password").fill("paper-lantern-42");
    return shown;
  };

  test("are asked for with the address they belong to", async ({ page }) => {
    const { dialog, field, note } = await asked(page, "moodle", school, { site: "https://moodle.example.edu" });
    await expect(dialog).toHaveAccessibleName("Sign in to your school");
    await expect(dialog).toHaveAccessibleDescription("Use your user name and password for moodle.example.edu.");
    await expect(field("User name")).toBeFocused();
    await expect(field("User name")).toHaveAttribute("autocomplete", "username");
    await expect(field("Password")).toHaveAttribute("type", "password");
    await expect(field("Password")).toHaveAttribute("autocomplete", "current-password");
    await expect(note).toHaveText("");
  });

  test("are asked for again in their places while one of them is missing", async ({ page }) => {
    const { dialog, field, note, next } = await asked(page, "moodle", school);
    await settle(page);
    const before = await dialog.boundingBox();
    await next.click();
    await expect(note).toHaveText("Type the user name.");
    await isRed(field("User name"));
    await isCalm(field("Password"));
    await expect(field("User name")).toBeFocused();
    await field("User name").fill("alex.morgan");
    await expect(note).toHaveText("");
    await isCalm(field("User name"));
    await field("User name").press("Enter");
    await expect(note).toHaveText("Type the password.");
    await isRed(field("Password"));
    await expect(field("Password")).toBeFocused();
    expect(await dialog.boundingBox()).toEqual(before);
    expect(await given(page)).toEqual([]);
  });

  test("reach the site as typed, without the spaces around the user name", async ({ page }) => {
    const { field, note, next, press } = await asked(page, "moodle", school);
    await field("User name").fill(" alex.morgan ");
    await field("Password").fill(" paper lantern ");
    await field("User name").press("Enter");
    await expect.poll(() => given(page)).toEqual([{ step: "one", values: { username: "alex.morgan", password: " paper lantern " } }]);
    await expect(note).toHaveText("Asking Moodle to sign you in.");
    for (const name of ["User name", "Password"]) await expect(field(name)).toHaveAttribute("readonly", "");
    await expect(next).toBeDisabled();
    await expect(press("Cancel")).toBeEnabled();
    await field("User name").press("Enter");
    await settle(page);
    expect(await given(page)).toHaveLength(1);
  });

  test("that the site refuses stay, and typing replaces the password", async ({ page }) => {
    const { dialog, field, note, next } = await filled(page);
    await settle(page);
    const before = await dialog.boundingBox();
    await next.click();
    await expect.poll(async () => (await given(page)).length).toBe(1);
    await move(page, asks({ ...school, id: "two", refused: true }));
    await expect(note).toHaveText("Moodle did not sign you in. Check both and try again.");
    for (const name of ["User name", "Password"]) await isRed(field(name));
    await expect(field("User name")).toHaveValue("alex.morgan");
    await expect(field("Password")).toBeFocused();
    await expect.poll(() => marked(field("Password"))).toBe("paper-lantern-42");
    expect(await dialog.boundingBox()).toEqual(before);
    await page.keyboard.type("x");
    await expect(field("Password")).toHaveValue("x");
    await expect(note).toHaveText("");
    for (const name of ["User name", "Password"]) await isCalm(field(name));
  });

  test("zz eye", async ({ page }) => {
    const { field, eye, next, note } = await asked(page, "moodle", school);
    await expect(eye("Show password")).toHaveCount(0);
    await field("User name").fill("alex.morgan");
    await field("Password").fill("paper-lantern-42");
    await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>("#step-field-1");
      if (input === null) throw new Error("none");
      const log: string[] = [];
      Object.assign(window, { log });
      const note = (what: string) => log.push(`${what}@${Math.round(performance.now())}:${input.type}:${input.selectionStart}:${input.value}`);
      for (const kind of ["keydown", "input", "select", "focus", "blur"]) input.addEventListener(kind, (event) => note(kind + (event instanceof KeyboardEvent ? event.key : "")));
      document.addEventListener("selectionchange", () => note("change"));
      new MutationObserver(() => note("type")).observe(input, { attributes: true, attributeFilter: ["type", "value"] });
      for (const name of ["setSelectionRange", "select"] as const) { const old = input[name].bind(input) as (...all: unknown[]) => void; Object.assign(input, { [name]: (...all: unknown[]) => { note(`${name}(${all.join()})`); old(...all); } }); }
      const value = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
      if (value === undefined) throw new Error("none");
      Object.defineProperty(input, "value", { ...value, set(next: string) { log.push(`set ${next}`); value.set?.call(this, next); } });
    });
    await field("Password").press("Home");
    for (const _ of "paper-") await field("Password").press("ArrowRight");
    await eye("Show password").click();
    await expect(field("Password")).toHaveAttribute("type", "text");
    await expect(field("Password")).toBeFocused();
    await page.keyboard.type("red-");
    await page.waitForTimeout(300);
    const end = await field("Password").inputValue();
    if (end !== "paper-red-lantern-42") throw new Error("WRONG " + end + "\n" + (await page.evaluate(() => (window as unknown as { log: string[] }).log)).join("\n"));
  });
  test("are hidden again once the password was emptied", async ({ page }) => {
    const { field, eye } = await filled(page);
    await eye("Show password").click();
    await field("Password").fill("");
    await expect(field("Password")).toHaveAttribute("type", "password");
    await expect(eye("Hide password")).toHaveCount(0);
  });

  test("say before the password that others can read it at an address with http", async ({ page }) => {
    const exposed = "Others in your network can read this password.";
    const { dialog, field, note, next } = await asked(page, "moodle", school, { site: "http://moodle.example.edu" });
    await expect(dialog).toHaveAccessibleDescription("Use your user name and password for http://moodle.example.edu.");
    await expect(note).toHaveText(exposed);
    await expect(field("User name")).toHaveAccessibleDescription(exposed);
    await next.click();
    await expect(note).toHaveText("Type the user name.");
    await field("User name").fill("alex.morgan");
    await expect(note).toHaveText(exposed);
  });

  test("leave only the user name behind in a dialog that closes", async ({ page }) => {
    const { dialog, field, note, next, row } = await filled(page, { label: "alex.morgan" });
    await set(page, { savingSignIn: true });
    await next.click();
    await expect.poll(async () => (await given(page)).length).toBe(1);
    await move(page, asks({ ...school, id: "two", refused: true }));
    await isRed(field("Password"));
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await row("alex.morgan").getByRole("button", { name: "Continue" }).click();
    await expect(field("User name")).toHaveValue("alex.morgan");
    await expect(field("Password")).toHaveValue("");
    await expect(note).toHaveText("Moodle did not sign you in. Type the password again.");
    await expect(field("Password")).toBeFocused();
  });

  for (const [width, height] of [[390, 844], [600, 480]] as const)
    test(`fit a window of ${width} x ${height}, and no answer moves them`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const { dialog, field, note, next, press } = await filled(page, { site: "http://moodle.example.edu" });
      await settle(page);
      const before = await dialog.boundingBox();
      const seen = async () => {
        for (const part of [field("User name"), field("Password"), note, press("Cancel"), next]) await expect(part).toBeInViewport({ ratio: 1 });
        expect(await dialog.boundingBox()).toEqual(before);
      };
      await seen();
      await next.click();
      await move(page, asks({ ...school, id: "two", refused: true }));
      await isRed(field("Password"));
      await settle(page);
      await seen();
    });
});

test.describe("a code of a known length", () => {
  const five = { action: actions.code, fields: [{ ...code, length: 5 }], source: "provider" } as const;

  const typing = async (page: Page) => {
    const shown = await asked(page, "telegram", five);
    return { ...shown, digits: shown.field("Code, 5 digits") };
  };

  const pasted = (field: Locator, text: string) =>
    field.evaluate((input, text) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      if (input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))) document.execCommand("insertText", false, text);
    }, text);

  test("is asked for with the time it works", async ({ page }) => {
    const { dialog, digits, note } = await typing(page);
    await expect(dialog).toHaveAccessibleName("Enter the code from Telegram");
    await expect(dialog).toHaveAccessibleDescription(actions.code);
    await expect(digits).toBeFocused();
    await expect(digits).toHaveAttribute("autocomplete", "one-time-code");
    await expect(note).toHaveText(/^The code works until \d{1,2}:36(?:\sPM|\sAM)? on 3 Dec\.$/u);
  });

  test("takes its digits alone, from a paste with a hyphen too", async ({ page }) => {
    const { dialog, digits, next } = await typing(page);
    await pasted(digits, "47-192");
    await expect(digits).toHaveValue("47192");
    await expect(dialog.locator("[data-part=slots]")).toHaveText("47192");
    await page.keyboard.press("End");
    await page.keyboard.type("6");
    await expect(digits).toHaveValue("47192");
    await page.keyboard.press("Backspace");
    await page.keyboard.type("x3");
    await expect(digits).toHaveValue("47193");
    await expect(dialog.locator("[data-part=slots]")).toHaveText("47193");
    await next.click();
    await expect.poll(() => given(page)).toEqual([{ step: "one", values: { code: "47193" } }]);
  });

  test("waits for its last digit", async ({ page }) => {
    const { digits, note } = await typing(page);
    await digits.fill("4719");
    await digits.press("Enter");
    await expect(note).toHaveText("Type all 5 digits.");
    await isRed(digits);
    await expect(digits).toBeFocused();
    expect(await given(page)).toEqual([]);
  });

  test("that the site refuses goes with the next digit", async ({ page }) => {
    const { dialog, digits, note, next } = await typing(page);
    await digits.fill("47192");
    await settle(page);
    const before = await dialog.boundingBox();
    await next.click();
    await expect(note).toHaveText("Asking Telegram to sign you in.");
    await move(page, asks({ ...five, id: "two", refused: true }));
    await expect(note).toHaveText("Telegram refused the code. Check it and try again.");
    await isRed(digits);
    expect(await dialog.boundingBox()).toEqual(before);
    await expect.poll(() => marked(digits)).toBe("47192");
    await page.keyboard.type("8");
    await expect(digits).toHaveValue("8");
    await isCalm(digits);
  });

  test("is followed by the password, which starts empty and with the focus", async ({ page }) => {
    const { dialog, digits, field, note, next, press } = await typing(page);
    await digits.fill("47192");
    await settle(page);
    const place = await press("Cancel").boundingBox();
    await next.click();
    await expect(note).toHaveText("Asking Telegram to sign you in.");
    await move(page, asks({ id: "two", action: actions.password, fields: [password] }));
    await expect(dialog).toHaveAccessibleName("Enter your Telegram password");
    await expect(dialog).toHaveAccessibleDescription(actions.password);
    await expect(field("Password")).toBeFocused();
    await expect(field("Password")).toHaveValue("");
    await expect(next).toBeEnabled();
    await settle(page);
    expect(await press("Cancel").boundingBox()).toEqual(place);
    await field("Password").fill("paper-lantern-42");
    await next.click();
    await expect.poll(async () => (await given(page)).at(-1)).toEqual({ step: "two", values: { password: "paper-lantern-42" } });
  });
});

test.describe("a sign-in that runs out while it asks for a text", () => {
  const number = { action: "Enter your phone number.", fields: [{ name: "number", label: "Phone number", secret: false, kind: "phone" }] } as const;

  const five = { id: "code", action: actions.code, fields: [{ ...code, length: 5 }], source: "provider" } as const;

  const expired = async (page: Page) => {
    const shown = await asked(page, "telegram", { ...number, id: "number" });
    await shown.field("Phone number").fill("+1 415 555 0132");
    await shown.next.click();
    await expect.poll(async () => (await given(page)).length).toBe(1);
    await move(page, asks(five));
    const digits = shown.field("Code, 5 digits");
    await digits.fill("471");
    await settle(page);
    const before = await shown.dialog.boundingBox();
    await move(page, { state: "expired", source: "provider" });
    const again = shown.press("Get a new code");
    await expect(shown.note).toHaveText(/^The code expired at \d{1,2}:36(?:\sPM|\sAM)? on 3 Dec\.$/u);
    expect(await shown.dialog.boundingBox()).toEqual(before);
    return { ...shown, digits, again };
  };

  const sent = { step: "number", values: { number: "+14155550132" } };

  test("says so at the code and starts again only when the person asks for a new one", async ({ page }) => {
    const { dialog, digits, again, next } = await expired(page);
    await expect(dialog).toHaveAccessibleName("Enter the code from Telegram");
    await expect(digits).toHaveValue("471");
    await expect(digits).toHaveAttribute("readonly", "");
    await expect(again).toBeFocused();
    await expect(next).toHaveCount(0);
    await settle(page);
    expect((await calls(page)).starts).toHaveLength(1);
  });

  test("goes on at the new code, with the number from before", async ({ page }) => {
    const { dialog, digits, note, again } = await expired(page);
    await again.click();
    await begun(page, 2);
    await expect(note).toHaveText("Asking Telegram for your code.");
    await move(page, asks({ ...number, id: "number" }));
    await expect.poll(() => given(page)).toEqual([sent, sent]);
    await move(page, asks({ ...five, id: "new" }));
    await expect(dialog).toHaveAccessibleName("Enter the code from Telegram");
    await expect(digits).toHaveValue("");
    await expect(digits).toBeFocused();
    await expect(digits).not.toHaveAttribute("readonly", "");
  });

  test("shows the number if the site refuses it the second time", async ({ page }) => {
    const { dialog, field, note, again } = await expired(page);
    await again.click();
    await begun(page, 2);
    await move(page, asks({ ...number, id: "number" }));
    await expect.poll(async () => (await given(page)).length).toBe(2);
    await move(page, asks({ ...number, id: "refused", refused: true }));
    await expect(dialog).toHaveAccessibleName("Enter your phone number");
    await expect(field("Phone number")).toHaveValue("+1 415 555 0132");
    await expect(field("Phone number")).toBeFocused();
    await expect(note).toHaveText("Telegram gave no code. Check the number and try again.");
    expect(await given(page)).toHaveLength(2);
  });

  test("keeps the user name alone after too much time at the password", async ({ page }) => {
    const { field, note, press } = await asked(page, "moodle", school);
    await field("User name").fill("alex.morgan");
    await field("Password").fill("paper-lantern-42");
    await move(page, { state: "expired", source: "engine" });
    await expect(note).toHaveText("This sign-in took too long.");
    await press("Try again").click();
    await begun(page, 2);
    await move(page, asks(school));
    await expect(field("User name")).toHaveValue("alex.morgan");
    await expect(field("User name")).not.toHaveAttribute("readonly", "");
    await expect(field("Password")).toHaveValue("");
    expect(await given(page)).toEqual([]);
  });

  test("forgets the number once the person leaves", async ({ page }) => {
    const { dialog, field, press, row } = await expired(page);
    await press("Cancel").click();
    await expect(dialog).toHaveCount(0);
    await row("New account").getByRole("button", { name: "Try again" }).click();
    await begun(page, 2);
    await move(page, asks({ ...number, id: "number" }));
    await expect(field("Phone number")).toHaveValue("");
    expect(await given(page)).toHaveLength(1);
  });
});

test("a code of an unknown length takes a word", async ({ page }) => {
  const { field, next } = await asked(page, "telegram", { action: actions.code, fields: [code] });
  await expect(field("Code")).toBeFocused();
  await field("Code").fill(" window-47 ");
  await next.click();
  await expect.poll(() => given(page)).toEqual([{ step: "one", values: { code: "window-47" } }]);
});

test("a PIN opens the chats of an account that is there", async ({ page }) => {
  const { dialog, field, eye, note, next } = await asked(page, "telegram", { kind: "unlock", action: actions.pin, fields: [pin] }, { label: "+1 415 555 0132", site: "http://moodle.example.edu" });
  await expect(dialog).toHaveAccessibleName("Enter your PIN for Telegram");
  await expect(dialog).toHaveAccessibleDescription(actions.pin);
  await expect(note).toHaveText("");
  await field("PIN").fill("2580");
  await expect(field("PIN")).toHaveAttribute("type", "password");
  await expect(field("PIN")).toHaveAttribute("autocomplete", "off");
  await expect(eye("Show PIN")).toBeVisible();
  await next.click();
  await expect(note).toHaveText("Asking Telegram to open your chats.");
  await move(page, asks({ id: "two", kind: "unlock", action: actions.pin, fields: [pin], refused: true }));
  await expect(note).toHaveText("Telegram refused the PIN. Check it and try again.");
  await expect.poll(() => marked(field("PIN"))).toBe("2580");
});

test("a field of a kind that this version does not know is asked for in its own words", async ({ page }) => {
  const extension = { name: "extension", label: "Extension", secret: false, kind: "extension" } as const;
  const { dialog, field, note, next } = await asked(page, "telegram", { action: "Enter the extension of your phone.", fields: [extension] });
  await expect(dialog).toHaveAccessibleName("Connect Telegram");
  await expect(dialog).toHaveAccessibleDescription("Enter the extension of your phone.");
  await next.click();
  await expect(note).toHaveText('Fill in "Extension".');
  await field("Extension").fill("12");
  await next.click();
  await expect.poll(() => given(page)).toEqual([{ step: "one", values: { extension: "12" } }]);
  await move(page, asks({ id: "two", action: "Enter the extension of your phone.", fields: [extension], refused: true }));
  await expect(note).toHaveText("Telegram did not accept this. Check it and try again.");
});
