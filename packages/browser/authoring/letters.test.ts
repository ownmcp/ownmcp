import { expect, test } from "bun:test";
import { isScattered, isTangled } from "./letters.ts";
import { isUnmarked } from "./marks.ts";

const small = "abcdefghijklmnopqrstuvwxyz";

const drawing = (seed: number) => {
  let state = seed;
  return (count: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((state / 2 ** 32) * count);
  };
};

test.each([
  ["small letters", small, 16, 1],
  ["small letters", small, 24, 0.1],
  ["small letters", small, 32, 0.1],
  ["capital letters", small.toUpperCase(), 24, 0.1],
  ["letters of both cases", small + small.toUpperCase(), 16, 1],
  ["letters of both cases", small + small.toUpperCase(), 24, 0.1],
])("%s drawn at random from %s read like words at a length of %d in at most %d %% of all runs", (_, alphabet, length, percent) => {
  const draw = drawing(7);
  const runs = Array.from({ length: 20_000 }, () => Array.from({ length }, () => alphabet[draw(alphabet.length)]).join(""));
  expect(runs.filter((run) => !isScattered(run)).length / runs.length).toBeLessThanOrEqual(percent / 100);
});

test.each(["internationalization", "Geschwindigkeitsbegrenzung", "Kraftfahrzeughaftpflichtversicherung", "zhonghuarenmingongheguo", "getAuthenticationTokenProvider", "withPlatformTools", "addGlobalMiddleware", "ApplicationConfigurationService", "correcthorsebatterystaple", "kqjwhexzplm"])("%s stays", (run) => {
  expect(isScattered(run)).toBe(false);
});

test.each([
  [16, 1],
  [22, 0.2],
  [24, 0.1],
])("Base64 for addresses drawn at random has a mark at a length of %d in all but %d %% of all values", (length, percent) => {
  const draw = drawing(11);
  const alphabet = `${small}${small.toUpperCase()}0123456789-_`;
  const values = Array.from({ length: 20_000 }, () => Array.from({ length }, () => alphabet[draw(64)]).join(""));
  expect(values.filter(isUnmarked).length / values.length).toBeLessThanOrEqual(percent / 100);
});

test.each([
  [4, 4, 1],
  [5, 5, 0.2],
  [3, 8, 0.2],
])("letters drawn at random in %d groups of %d have a mark in all but %d %% of all values", (groups, length, percent) => {
  const draw = drawing(13);
  const values = Array.from({ length: 20_000 }, () => Array.from({ length: groups }, () => Array.from({ length }, () => small[draw(26)]).join("")).join("-"));
  expect(values.filter(isUnmarked).length / values.length).toBeLessThanOrEqual(percent / 100);
});

test.each(["free-word-list-page", "make-your-home-page", "about-these-seven-books", "summer-winter-spring", "business-software", "best-shoe-size-help", "terms_other_right", "javascriptcore-rs-sys", "blowfish_ecb_encrypt"])("the words of the slug %s stay", (slug) => {
  expect(isTangled(slug)).toBe(false);
});

test.each(["Botargo_Q3_2026_v2", "en-Latn-US-x-web", "ar-EG-u-hc-h23-nu-arab", "yyyy-MM-dd_HH-mm-ss", "Autumn-Shoes-And-Boots-2026", "grid-cols-2-md-3-lg-4", "WhatsApp-Image-2026-12-14-at-10", "Strict-Transport-Security"])("%s stays", (name) => {
  expect(isTangled(name)).toBe(false);
});
