import { describe, expect, test } from "bun:test";
import { levelLine, levelOf, start } from "./draft.ts";
import { accounts, actions, alex, apply, consulting, entry, grantOf, label, sam, send } from "./fixture.ts";
import { collectiveState, sectionLevel, sectionsOf, setSection } from "./sections.ts";

describe("the Reads and Writes sections", () => {
  test("hold the groups of each effect with Other last", () => {
    const loose = { ...send, name: "react", group: undefined };
    expect(sectionsOf([loose, ...actions]).map((section) => [section.title, section.groups.map((group) => group.name)])).toEqual([
      ["Reads", ["Messages", "People"]],
      ["Writes", ["Messages", "Jobs", "Other"]],
    ]);
  });

  test("Writes Allowed from Reads Not allowed gives Read and write", () => {
    const draft = start(grantOf({ entries: [entry(alex, "none")] }), "r1", [alex]);
    const next = setSection(draft, "write", true);
    expect(levelOf(next.grant, alex)).toBe("readWrite");
    expect([sectionLevel(next, "read"), sectionLevel(next, "write")]).toEqual(["Allowed", "Allowed"]);
  });

  test("Reads Not allowed from both Allowed gives No access", () => {
    const draft = start(grantOf({ entries: [entry(alex, "readWrite")] }), "r1", [alex]);
    const next = setSection(draft, "read", false);
    expect(levelOf(next.grant, alex)).toBe("none");
    expect([sectionLevel(next, "read"), sectionLevel(next, "write")]).toEqual(["Not allowed", "Not allowed"]);
  });

  test("different write levels show Differs and name each account's level", () => {
    const grant = grantOf({ entries: [entry(alex, "readWrite"), entry(consulting, "read"), entry(sam, "readWrite")] });
    const two = start(grant, "r1", [alex, consulting]);
    expect(sectionLevel(two, "write")).toBe("Differs");
    expect(levelLine(two, label)).toBe("Alex Morgan has Read and write, Alex Consulting has Read only.");
    expect(levelLine(start(grant, "r1", accounts), label)).toBe("Levels differ: 2 accounts have Read and write, 1 has Read only.");
    expect(levelLine(start(grant, "r1", [alex, sam]), label)).toBeNull();
  });

  test("the collective checkbox shows the dash while some actions are on", () => {
    const grant = grantOf({ entries: [entry(alex, "readWrite", [apply.name])] });
    const writes = [send, apply];
    expect(collectiveState(start(grant, "r1", [alex]), accounts, writes)).toBe("indeterminate");
    expect(collectiveState(start(grantOf({}), "r1", [alex]), accounts, writes)).toBe("checked");
    expect(collectiveState(start(grantOf({ entries: [entry(alex, "readWrite", [send.name, apply.name])] }), "r1", [alex]), accounts, writes)).toBe("unchecked");
  });
});
