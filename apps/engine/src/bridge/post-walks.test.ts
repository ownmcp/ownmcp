import { expect, test } from "bun:test";
import { type PostRequest, WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { address, at, concealed, created, decodeEvent, decodeMessage, deleted, edited, emptied, reacted } from "../../test/bridge/changes.ts";
import { batch, current, joined, millis, now, onStore } from "../../test/bridge/intake-desk.ts";
import type { BridgeNews } from "./intake-commit.ts";

const walks = Number(process.env.WALKS ?? 250);
const from = Number(process.env.FROM ?? 0);
const only = process.env.ONLY === undefined ? undefined : Number(process.env.ONLY);
const words = { own: "Violet harbour", platform: "Amber harbour", changed: "Copper harbour" };
const request = WriteRequestId.make("w1");

const randomOf = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
};

const decodeLink = (posted: Readonly<Record<string, unknown>>) => {
  const event = decodeEvent({ _tag: "PostLinked", request, posted });
  if (event._tag !== "PostLinked") throw new Error("this event links no post");
  return event;
};

const walkOf = (seed: number) => {
  const random = randomOf(seed * 7919 + 13);
  const pick = <T>(all: ReadonlyArray<T>): T => all[Math.floor(random() * all.length)] as T;
  const worlds = { id: random() < 0.35, chat: random() < 0.35, by: random() < 0.35 };
  const id = () => (worlds.id ? pick(["one", "uno"]) : "one");
  const chat = () => (worlds.chat ? pick(["garden", "yard"]) : "garden");
  const by = () => (worlds.by ? pick(["me", "lid"]) : "me");
  const post: PostRequest = { id: request, thread: decodeLink({ id: "one", thread: address("garden"), timestamp: at("10:00"), authorId: "me", contentState: "normal" }).posted.thread, content: { text: words.own } };
  const expires = random() < 0.15;
  const link = decodeLink({ id: id(), thread: address(chat()), timestamp: at("10:00"), authorId: by(), contentState: expires && random() < 0.5 ? "expiring" : "normal" });
  const platform = () => batch([created(decodeMessage({ id: id(), thread: address(chat()), timestamp: at("10:01"), contentState: "normal", author: { id: by(), isSelf: true }, text: words.platform, mentions: [], attachments: [] }))], { source: pick(["live", "repair"]) });
  const kinds: Record<string, () => BridgeNews> = {
    link: () => link,
    platform,
    edit: () => batch([edited(id(), words.changed, { by: by(), chat: chat(), ...(random() < 0.6 ? { at: pick(["10:05", "10:06"]) } : { occurrence: `e${random()}` }) })]),
    heart: () => batch([reacted(id(), "bo", "+", { chat: chat() })]),
    withheld: () => batch([concealed(id(), "withheld", { by: by(), sent: "10:01", chat: chat() })]),
    idAlias: () => joined("message", "one", "uno"),
    chatAlias: () => joined("thread", "garden", "yard"),
    personAlias: () => joined("person", "me", "lid"),
    ...(expires ? { expiring: () => batch([concealed(id(), "expiring", { by: by(), sent: "10:01", chat: chat() })]) } : {}),
    ...(random() < 0.25 ? { gone: () => batch([deleted(id(), { by: by(), chat: chat() })]) } : {}),
    ...(random() < 0.15 ? { cleared: () => batch([emptied(pick(["ThreadCleared", "ThreadDeleted"]), chat(), { last: "10:30", occurrence: "c1" })]) } : {}),
  };
  const usable = Object.keys(kinds).filter((name) => !((name === "idAlias" && !worlds.id) || (name === "chatAlias" && !worlds.chat) || (name === "personAlias" && !worlds.by)));
  const length = 3 + Math.floor(random() * 6);
  const names = Array.from({ length }, () => pick(usable));
  const known = [...(worlds.id ? ["idAlias"] : []), ...(worlds.chat ? ["chatAlias"] : []), ...(worlds.by ? ["personAlias"] : [])];
  const closing = known.filter((name) => !names.includes(name));
  const steps = [...names, ...closing].map((name) => ({ name, event: kinds[name]?.(), isStart: random() < 0.25, wait: random() < 0.15 ? -3_600_000 : 1_000 }));
  return { post, steps, isSplit: worlds.id || worlds.chat, isOfTwo: worlds.by, isExpiring: names.includes("expiring") || (names.includes("link") && link.posted.contentState === "expiring") };
};

const played = (seed: number) => {
  const { post, steps, isExpiring, isSplit, isOfTwo } = walkOf(seed);
  return onStore((starts) =>
    Effect.gen(function* () {
      let time = millis(now);
      const parts: Array<Array<(typeof steps)[number]>> = [[]];
      for (const step of steps) {
        if (step.isStart) parts.push([]);
        parts.at(-1)?.push(step);
      }
      yield* starts((life) => life.intake.posts(post, current));
      for (const part of parts)
        yield* starts((life) =>
          Effect.forEach(part, ({ event, wait }) => Effect.andThen(TestClock.setTime((time += wait)), event === undefined ? Effect.void : life.takes(event)), { discard: true }),
        );
      return yield* starts((life) =>
        Effect.gen(function* () {
          const rows = yield* life.sql<{ readonly source: string; readonly text: string; readonly body: string }>`SELECT source, text, body FROM entity WHERE kind = 'message' AND removed_at IS NULL`;
          const columns = yield* Effect.all([life.columns(words.own), life.columns(words.platform), life.columns(words.changed)]);
          const open = yield* life.sql`SELECT request FROM intake_post`;
          return { rows: rows.map(({ source, text, body }) => ({ source, text, sent: JSON.parse(body).timestamp.slice(11, 16) as string, hearts: JSON.parse(body).reactions.length as number })), columns: columns.flat(), open: open.length, lost: yield* life.lost };
        }),
      );
    }),
  ).then((end) => ({ ...end, names: steps.map(({ name, isStart, wait }) => `${isStart ? "start+" : ""}${wait < 0 ? "back+" : ""}${name}`), has: (name: string) => steps.some((step) => step.name === name), isExpiring, isSplit, isOfTwo }));
};

const wrongIn = ({ rows, columns, open, lost, has, isExpiring, isSplit, isOfTwo }: Awaited<ReturnType<typeof played>>) => {
  const outside = columns.filter((column) => column !== "intake_post.content");
  const wrong: Array<string> = [];
  const isAway = has("gone") || has("cleared");
  if (isAway && (outside.length > 0 || rows.length > 0)) wrong.push("a deleted message is back");
  if (has("cleared") && columns.length > 0) wrong.push("words outlive their chat");
  if (has("link") && open > 0) wrong.push("a waiting text outlives its link");
  if (isExpiring && outside.length > 0) wrong.push("words that go away are there");
  const posts = rows.filter(({ source }) => source === "post");
  if (rows.length > (isSplit ? 4 : 1) || posts.length > 1) wrong.push("two messages");
  if (posts.length > 0 && rows.some(({ source, text }) => source === "bridge" && text !== "")) wrong.push("the post stands beside the platform's version");
  if (isAway) return wrong;
  const readable = rows.filter(({ text }) => text !== "");
  const isKnownLoss = isOfTwo && lost.length > 0;
  if (rows.length === 0 && (has("link") || has("platform"))) wrong.push("no message");
  if (isExpiring && isKnownLoss) return wrong.filter((one) => one !== "words that go away are there");
  if (isExpiring) return readable.length > 0 ? [...wrong, "text beside an end"] : wrong;
  if (!isKnownLoss && readable.length === 0 && (has("link") || has("platform"))) wrong.push("no words");
  const isSure = lost.length === 0;
  for (const row of readable) {
    if (has("platform") && !(isKnownLoss && row.source === "post")) {
      if (row.source !== "bridge") wrong.push("the post stands over the platform");
      if (row.sent !== "10:01") wrong.push("the time is not the platform's");
      if (row.text === words.own) wrong.push("the words are not the platform's");
    }
    if (!has("platform") && !has("edit") && row.text !== words.own) wrong.push("the words of the post are missing");
    if (has("edit") && isSure && row.text !== words.changed) wrong.push("an edit is missing without a gap");
    if (has("heart") && isSure && row.hearts !== 1) wrong.push("a reaction is missing without a gap");
  }
  return wrong;
};

test("random orders of a post, the platform's version and what follows", async () => {
  const red: Array<string> = [];
  const seen = { walks: 0, rows: 0, away: 0, sure: 0 };
  const seeds = only === undefined ? Array.from({ length: walks }, (_, index) => from + index) : [only];
  for (let start = 0; start < seeds.length; start += 8)
    for (const [index, end] of (await Promise.all(seeds.slice(start, start + 8).map(played))).entries()) {
      seen.walks += 1;
      seen.rows += end.rows.length;
      seen.away += end.has("gone") || end.has("cleared") ? 1 : 0;
      seen.sure += end.lost.length === 0 ? 1 : 0;
      const wrong = wrongIn(end);
      if (wrong.length > 0) red.push(`seed ${seeds[start + index]}: ${wrong.join(", ")}\n  ${end.names.join(" > ")}\n  ${JSON.stringify({ rows: end.rows, columns: end.columns, lost: end.lost })}`);
    }
  console.log(JSON.stringify(seen), `${red.length} red`);
  console.log(red.slice(0, 12).join("\n"));
  expect(red).toHaveLength(0);
}, 280_000);
