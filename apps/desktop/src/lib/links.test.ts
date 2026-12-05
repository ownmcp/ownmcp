import { describe, expect, test } from "bun:test";
import { type Delivery, followLinks, type Listen } from "./links.ts";

const shell = () => {
  let send: (delivery: Delivery) => void = () => undefined;
  let reply: () => void = () => undefined;
  const listen: Listen = (onDelivery) => {
    send = onDelivery;
    return new Promise<void>((resolve) => (reply = resolve));
  };
  return { listen, send: (delivery: Delivery) => send(delivery), reply: () => reply() };
};

const follow = (listen: Listen, committed: () => Promise<unknown> = () => Promise.resolve()) => {
  const seen: string[] = [];
  const following = followLinks(listen, {
    open: (url, replace) => seen.push(`${replace ? "replace" : "push"} ${url}`),
    go: (path, replace) => seen.push(`${replace ? "replace" : "push"} place ${path}`),
    committed: () => committed().then(() => seen.push("committed")),
    applied: (subscription, number) => {
      seen.push(`applied ${subscription}:${number}`);
      return Promise.resolve();
    },
    report: () => seen.push("report"),
  });
  return { seen, following };
};

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("links from the shell", () => {
  test("a newer link that arrives while the reply of the links call is held back is the route that stays", async () => {
    const desktop = shell();
    const { seen, following } = follow(desktop.listen);
    desktop.send([1, [[1, "ownmcp://integration/github"]]]);
    await settled();
    desktop.send([1, [[2, "ownmcp://integration/linear"]]]);
    desktop.reply();
    await following;
    await settled();
    expect(seen).toEqual([
      "replace ownmcp://integration/github",
      "committed",
      "applied 1:1",
      "report",
      "push ownmcp://integration/linear",
      "committed",
      "applied 1:2",
      "report",
    ]);
  });

  test("only the first of the earlier links replaces the starting route, and the highest number is acknowledged for its subscription", async () => {
    const desktop = shell();
    const { seen } = follow(desktop.listen);
    desktop.send([
      3,
      [
        [1, "ownmcp://integration/github"],
        [2, "ownmcp://integration/linear"],
      ],
    ]);
    await settled();
    expect(seen).toEqual(["replace ownmcp://integration/github", "push ownmcp://integration/linear", "committed", "applied 3:2", "report"]);
  });

  test("the acknowledgement waits until the view committed the destination", async () => {
    const desktop = shell();
    let commit: () => void = () => undefined;
    const { seen } = follow(desktop.listen, () => new Promise<void>((resolve) => (commit = resolve)));
    desktop.send([1, [[1, "ownmcp://integration/github"]]]);
    await settled();
    expect(seen).toEqual(["replace ownmcp://integration/github"]);
    commit();
    await settled();
    expect(seen).toEqual(["replace ownmcp://integration/github", "committed", "applied 1:1", "report"]);
  });

  test("a link whose number was applied already is not opened twice", async () => {
    const desktop = shell();
    const { seen } = follow(desktop.listen);
    desktop.send([1, [[1, "ownmcp://integration/github"]]]);
    await settled();
    desktop.send([
      1,
      [
        [1, "ownmcp://integration/github"],
        [2, "ownmcp://integration/linear"],
      ],
    ]);
    await settled();
    expect(seen).toEqual([
      "replace ownmcp://integration/github",
      "committed",
      "applied 1:1",
      "report",
      "push ownmcp://integration/linear",
      "committed",
      "applied 1:2",
      "report",
    ]);
  });

  test("a start without links reports the starting view once", async () => {
    const desktop = shell();
    const { seen, following } = follow(desktop.listen);
    desktop.send([1, []]);
    desktop.reply();
    await following;
    expect(seen).toEqual(["report"]);
  });

  test("a tray place in a delivery goes to its section in queue order and is acknowledged with the links", async () => {
    const desktop = shell();
    const { seen, following } = follow(desktop.listen);
    desktop.send([1, [[1, "ownmcp://integration/github"], [2, { place: "settings" }], [3, { place: "default" }]]]);
    desktop.reply();
    await following;
    await settled();
    expect(seen).toEqual(["replace ownmcp://integration/github", "push place /settings", "push place /", "committed", "applied 1:3", "report"]);
  });

  test("a place delivered first replaces the starting view", async () => {
    const desktop = shell();
    const { seen, following } = follow(desktop.listen);
    desktop.send([1, [[1, { place: "settings" }]]]);
    desktop.reply();
    await following;
    await settled();
    expect(seen).toEqual(["replace place /settings", "committed", "applied 1:1", "report"]);
  });
});
