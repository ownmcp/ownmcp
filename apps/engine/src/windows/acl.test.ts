import { describe, expect, test } from "bun:test";
import { othersIn } from "./acl.ts";

const user = "S-1-5-21-1-2-3-1001";

describe("the accounts that a Windows permission list admits besides the user", () => {
  test.each<readonly [string, string, ReadonlyArray<string>]>([
    ["the user, SYSTEM and the administrators", `D:P(A;;FA;;;${user})(A;;FA;;;S-1-5-18)(A;ID;FA;;;S-1-5-32-544)`, []],
    ["another user", `D:(A;;FA;;;${user})(A;;FR;;;S-1-5-21-1-2-3-1002)`, ["S-1-5-21-1-2-3-1002"]],
    ["everyone under a condition", `D:(A;;FA;;;${user})(XA;;FR;;;S-1-1-0;(Member_of {SID(S-1-5-11)}))`, ["S-1-1-0"]],
    ["nobody else, with one denied user", `D:(D;;FA;;;S-1-5-21-1-2-3-1002)(A;;FA;;;${user})`, []],
    ["everyone, because the file has no list", "D:NO_ACCESS_CONTROL", ["S-1-1-0"]],
    ["everyone, because the answer has no list", "", ["S-1-1-0"]],
  ])("%s", (_, sddl, others) => {
    expect(othersIn(sddl, user)).toEqual([...others]);
  });
});
