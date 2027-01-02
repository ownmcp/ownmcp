import { expect, test } from "bun:test";
import { signInKept } from "./sign-in-kept.ts";

const shop = "https://www.shop.example";

const pay = "https://pay.example";

const cookie = (name: string, value: string, more: { readonly domain?: string; readonly httpOnly?: boolean } = {}) => ({ name, value, domain: "www.shop.example", path: "/", httpOnly: false, ...more });

const kept = signInKept({ document: { auth: { kind: "browserSession", probe: "me", derived: { "x-proof": { cookie: "proof", transform: "raw" } } } }, origins: new Map([shop, pay].map((origin) => [origin, undefined])) } as unknown as Parameters<typeof signInKept>[0]);

const session = cookie("s", "1", { httpOnly: true });

const isSame = (before: ReadonlyArray<object>, after: ReadonlyArray<object>, origin = shop) => kept({ cookies: before })?.get(origin) === kept({ cookies: after })?.get(origin);

test.each([
  ["a cookie that only the website reads", [session], [cookie("s", "2", { httpOnly: true })], false],
  ["a cookie of the whole domain", [session], [session, cookie("s", "2", { httpOnly: true, domain: ".shop.example" })], false],
  ["a cookie that the recipe sends as a header", [session, cookie("proof", "1")], [session, cookie("proof", "2")], false],
  ["a readable cookie that is named like a sign-in", [session, cookie("user_token", "1")], [session, cookie("user_token", "2")], false],
  ["a readable cookie of the protection against foreign requests", [session, cookie("csrf_token", "1")], [session, cookie("csrf_token", "2")], true],
  ["a counter", [session, cookie("visits", "1")], [session, cookie("visits", "2")], true],
  ["a counter beside no sign-in", [cookie("visits", "1")], [cookie("visits", "2")], false],
  ["a cookie of another website", [session], [session, cookie("s", "2", { httpOnly: true, domain: "mail.example" })], true],
  ["a cookie of a neighbour", [session], [session, cookie("s", "2", { httpOnly: true, domain: ".pay.shop.example" })], true],
  ["nothing but the order", [session, cookie("proof", "1")], [cookie("proof", "1"), session], true],
] as const)("the sign-in after a change of %s", (_, before, after, same) => {
  expect(isSame(before, after)).toBe(same);
});

test("a new sign-in at one origin of a recipe leaves the sign-in at the other one", () => {
  const before = [session, cookie("s", "1", { httpOnly: true, domain: "pay.example" })];
  const after = [session, cookie("s", "2", { httpOnly: true, domain: "pay.example" })];
  expect([isSame(before, after), isSame(before, after, pay)]).toEqual([true, false]);
});
