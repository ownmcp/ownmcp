import { describe, expect, test } from "bun:test";
import { numbered, safeName, storedType } from "./names.ts";

const office = "application/vnd.openxmlformats-officedocument";

describe("the types that are stored", () => {
  test.each([
    ["image/png", "image/png", "png"],
    ["IMAGE/JPEG", "image/jpeg", "jpg"],
    ["audio/ogg; codecs=opus", "audio/ogg", "ogg"],
    ["application/pdf", "application/pdf", "pdf"],
    [`${office}.wordprocessingml.document`, `${office}.wordprocessingml.document`, "docx"],
    ["text/csv", "text/csv", "csv"],
    ["application/zip", "application/zip", "zip"],
  ])("%s passes", (stated, type, extension) => {
    expect(storedType(stated)).toEqual({ type, extension });
  });

  test.each(["image/svg+xml", "text/html", "application/x-msdownload", "application/vnd.ms-word.document.macroenabled.12", "application/msword", "image/unheard-of", "constructor", ""])("%s is refused", (stated) => {
    expect(storedType(stated)).toBeUndefined();
  });
});

describe("a name from a stranger", () => {
  test.each([
    ["../../x", "x.png"],
    ["..\\..\\x", "x.png"],
    ["trip/beach.jpg", "beach.png"],
    ["C:\\trip\\beach.jpg", "beach.png"],
    ["CON", "_CON.png"],
    ["con.tar.png", "_con.tar.png"],
    [".profile", "profile.png"],
    [":.profile", "profile.png"],
    ["", "file.png"],
    ["...", "file.png"],
    ["trip. . .", "trip.png"],
    ["foto:x.jpg", "fotox.png"],
    ["bill 12.5", "bill 12.5.png"],
    ["Rechnung Nr. 5", "Rechnung Nr. 5.png"],
    ["a\u0000b\u001Fc\u007Fd", "abcd.png"],
    ["photo\u202Egnp.exe", "photognp.png"],
    ["a\u061Cb\u200Ec\u200Fd\u2066e\u2069f", "abcdef.png"],
    ...[..."<>:\"|?*"].map((character) => [`a${character}b`, "ab.png"]),
  ])("%j becomes %j", (stated = "", name = "") => {
    expect(safeName(stated, "png")).toBe(name);
  });

  test("a long name is cut between characters and keeps its extension and its number", () => {
    const letters = safeName("a".repeat(255), "png");
    const signs = safeName("語".repeat(90), "png");
    const second = numbered(signs, 2);
    expect({ letters, signs, second }).toEqual({ letters: `${"a".repeat(251)}.png`, signs: `${"語".repeat(83)}.png`, second: `${"語".repeat(82)} (2).png` });
    expect(Math.max(...[letters, signs, second].map((name) => Buffer.byteLength(name)))).toBeLessThanOrEqual(255);
  });
});
