import { describe, expect, test } from "bun:test";
import { followLinks, type Link, type Listen } from "./links.ts";

const shell = () => {
  let send: (links: readonly Link[]) => void = () => undefined;
  let reply: () => void = () => undefined;
  const listen: Listen = (onLinks) => {
    send = onLinks;
    return new Promise<void>((resolve) => (reply = resolve));
  };
  return { listen, send: (links: readonly Link[]) => send(links), reply: () => reply() };
};

const follow = (listen: Listen) => {
  const seen: string[] = [];
  const following = followLinks(
    listen,
    (url, replace) => seen.push(`${replace ? "replace" : "push"} ${url}`),
    (number) => {
      seen.push(`applied ${number}`);
      return Promise.resolve();
    },
    () => seen.push("report"),
  );
  return { seen, following };
};

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("links from the shell", () => {
  test("a newer link that arrives while the reply of the links call is held back is the route that stays", async () => {
    const desktop = shell();
    const { seen, following } = follow(desktop.listen);
    desktop.send([[1, "ownmcp://integration/github"]]);
    await settled();
    desktop.send([[2, "ownmcp://integration/linear"]]);
    desktop.reply();
    await following;
    await settled();
    expect(seen).toEqual([
      "replace ownmcp://integration/github",
      "applied 1",
      "report",
      "push ownmcp://integration/linear",
      "applied 2",
      "report",
    ]);
  });

  test("only the first of the earlier links replaces the starting route, and the highest number is reported", async () => {
    const desktop = shell();
    const { seen } = follow(desktop.listen);
    desktop.send([
      [1, "ownmcp://integration/github"],
      [2, "ownmcp://integration/linear"],
    ]);
    await settled();
    expect(seen).toEqual(["replace ownmcp://integration/github", "push ownmcp://integration/linear", "applied 2", "report"]);
  });

  test("a link whose number was applied already is not opened twice", async () => {
    const desktop = shell();
    const { seen } = follow(desktop.listen);
    desktop.send([[1, "ownmcp://integration/github"]]);
    await settled();
    desktop.send([
      [1, "ownmcp://integration/github"],
      [2, "ownmcp://integration/linear"],
    ]);
    await settled();
    expect(seen).toEqual(["replace ownmcp://integration/github", "applied 1", "report", "push ownmcp://integration/linear", "applied 2", "report"]);
  });

  test("a start without links reports the starting view once", async () => {
    const desktop = shell();
    const { seen, following } = follow(desktop.listen);
    desktop.send([]);
    desktop.reply();
    await following;
    expect(seen).toEqual(["report"]);
  });
});
