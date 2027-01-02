import { describe, expect, test } from "bun:test";
import { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import { Schema } from "effect";
import { sitesOf } from "./site-folders.ts";

const school = "https://learn.norvale.example";

describe("the sites behind an address that a person pastes", () => {
  for (const [what, text, sites] of [
    ["a page with a key in its query", `${school}/moodle/course/view.php?id=1&token=x#a`, [`${school}/moodle/course`, `${school}/moodle`, school]],
    ["a folder without a scheme", "learn.norvale.example/moodle/", [`${school}/moodle`, school]],
    ["a name alone, with spaces around it", "  Learn.Norvale.example ", [school]],
    ["a page four folders deep", `${school}/moodle/mod/assign/view.php?id=2`, [`${school}/moodle/mod/assign`, `${school}/moodle/mod`, `${school}/moodle`]],
    ["a file behind a page", `${school}/moodle/pluginfile.php/12/mod_resource/content/0/a.pdf`, [`${school}/moodle`, school]],
    ["a port", "learn.norvale.example:8443/moodle", [`${school}:8443/moodle`, `${school}:8443`]],
    ["a device at home", "http://192.168.1.20/moodle", ["http://192.168.1.20/moodle", "http://192.168.1.20"]],
  ] as const) {
    test(`are at most three folders at its origin, the deepest first: ${what}`, () => {
      const found = sitesOf(text);
      expect(found).toEqual([...sites]);
      expect(found.filter(Schema.is(SiteAddress))).toEqual([...sites]);
    });
  }

  for (const [what, text] of [
    ["the name of a school", "RWTH Moodle"],
    ["a word", "e3"],
    ["a word that ends in a dot", "nycu."],
    ["a mail address", "ada@norvale.example"],
    ["an address with a password", "https://ada:secret@learn.norvale.example/moodle"],
    ["the address of an app", "moodlemobile://learn.norvale.example"],
    ["a script", "javascript:alert(location.href)"],
    ["nothing", " "],
  ] as const) {
    test(`do not exist for ${what}`, () => {
      expect(sitesOf(text)).toEqual([]);
    });
  }
});
