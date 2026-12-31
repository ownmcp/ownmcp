import { expect, test } from "bun:test";
import { isScattered } from "./letters.ts";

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
