import { expect, test } from "bun:test";
import { launchPath, servedPath } from "./app-scheme.ts";

test("the fixture finds the launch page under each spelling that a web server accepts", () => {
  const spellings = [
    "/admin/tool/mobile/%6Caunch.php",
    "//admin/tool/mobile/launch.php",
    "/admin/tool//mobile/launch.php",
    "/admin/tool/%2F../tool/mobile/launch.php",
    "/admin/tool/x%2F..%2Fmobile/launch.php",
    "/login/..%2Fadmin/tool/mobile/launch.php",
    "/admin/tool/mobile/Launch.php",
  ];
  expect(spellings.map(servedPath)).toEqual(spellings.map(() => launchPath));
  expect([`${launchPath}/x`, `${launchPath}/%FF`].map((path) => servedPath(path).startsWith(`${launchPath}/`))).toEqual([true, true]);
});
