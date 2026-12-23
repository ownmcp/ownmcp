import { describe, expect, test } from "bun:test";
import { archivesOf, firstMirrorLast, mirrorsOf, stoppedByTimeout } from "./apt-get.ts";

const imageMirrors = "http://azure.archive.ubuntu.com/ubuntu/\tpriority:1\nhttps://archive.ubuntu.com/ubuntu/\tpriority:2\nhttps://security.ubuntu.com/ubuntu/\tpriority:3\n";

describe("the next mirror list", () => {
  test("gives the slow mirror the last priority", () => {
    expect(firstMirrorLast(imageMirrors)).toBe("https://archive.ubuntu.com/ubuntu/\tpriority:1\nhttps://security.ubuntu.com/ubuntu/\tpriority:2\nhttp://azure.archive.ubuntu.com/ubuntu/\tpriority:3\n");
  });

  test("takes the first mirror by priority and not by line", () => {
    const list = "# mirrors of the image\n\nhttp://no-priority.example/ubuntu/\nhttp://third.example/ubuntu/\tpriority:10\nhttp://second.example:8080/ubuntu/ priority:9\nhttp://first.example/ubuntu/\tpriority:1\n";
    expect(mirrorsOf(firstMirrorLast(list))).toEqual(["http://second.example:8080/ubuntu/", "http://third.example/ubuntu/", "http://no-priority.example/ubuntu/", "http://first.example/ubuntu/"]);
  });

  test("has each mirror first once in three attempts", () => {
    const second = firstMirrorLast(imageMirrors);
    const third = firstMirrorLast(second);
    expect([imageMirrors, second, third].map((list) => mirrorsOf(list)[0])).toEqual(["http://azure.archive.ubuntu.com/ubuntu/", "https://archive.ubuntu.com/ubuntu/", "https://security.ubuntu.com/ubuntu/"]);
  });
});

test.each([
  [124, true],
  [137, true],
  [0, false],
  [100, false],
])("exit status %i of timeout means a slow mirror: %p", (status, slow) => {
  expect(stoppedByTimeout(status)).toBe(slow);
});

test("the folder of the archives follows the option of the caller", () => {
  expect(archivesOf(["install", "-o", "Dir::Cache::Archives=/home/runner/.cache/platform-debs", "sway"])).toBe("/home/runner/.cache/platform-debs");
  expect(archivesOf(["update"])).toBe("/var/cache/apt/archives");
});
