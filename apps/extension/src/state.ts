import type { Side } from "@ownmcp.dev/protocol/companion";
import { Schema } from "effect";
import { originOf, patternOf, released } from "./access.ts";
import type { Browser, Port } from "./browser.ts";

export const popupPage = "popup/popup.html";

const reasons = Schema.Literals(["unavailable", "full"]);

const Ended = Schema.Union([
  Schema.Struct({ outcome: Schema.Literals(["saved", "unconfirmed", "notSaved", "notStarted", "unanswered"]) }),
  Schema.Struct({ outcome: Schema.Literals(["lost", "refused"]), reason: reasons }),
]);

export type Ended = typeof Ended.Type;

const Recording = Schema.Union([
  Schema.Struct({ state: Schema.Literals(["starting", "running", "stopping"]), origin: Schema.String }),
  ...Ended.members.map((member) => Schema.Struct({ state: Schema.Literal("ended"), origin: Schema.String, missing: Schema.Int, ...member.fields })),
]);

export type Recording = typeof Recording.Type;

export const Command = Schema.Union([Schema.Struct({ command: Schema.Literal("startRecording"), tab: Schema.Int, origin: Schema.String }), Schema.Struct({ command: Schema.Literal("stopRecording") })]);

export type Command = typeof Command.Type;

const Link = Schema.Struct({
  connection: Schema.Literals(["unavailable", "ready"]),
  update: Schema.NullOr(Schema.Literals(["desktop", "extension"] satisfies ReadonlyArray<Side>)),
  recording: Schema.NullOr(Recording),
});

export type Link = typeof Link.Type;

export type ActiveTab = { readonly origin: string; readonly isReleased: boolean };

export type State = Link & { readonly tab: ActiveTab | undefined; readonly isWide: boolean; readonly isWithheld: boolean };

const start: Link = { connection: "unavailable", update: null, recording: null };

export type LinkSource = { readonly show: (link: Partial<Link>) => void; readonly take: (port: Port) => boolean };

const isCommand = Schema.is(Command);

export const openLinkSource = (browser: Browser, obey: (command: Command) => void): LinkSource => {
  const popups = new Set<Port>();
  const page = browser.runtime.getURL(popupPage);
  let link = start;
  return {
    show: (changed) => {
      link = { ...link, ...changed };
      for (const popup of popups) popup.postMessage(link);
    },
    take: (port) => {
      if (port.sender?.id !== browser.runtime.id || port.sender.url !== page) return false;
      popups.add(port);
      port.onDisconnect.addListener(() => popups.delete(port));
      port.onMessage.addListener((message) => {
        if (isCommand(message)) obey(message);
      });
      port.postMessage(link);
      return true;
    },
  };
};

const isLink = Schema.is(Link);

export type Surface = { readonly grant: () => Promise<void>; readonly startRecording: () => void; readonly stopRecording: () => void };

const cutOff = ({ recording }: State): Recording | null => (recording === null || recording.state === "ended" ? recording : { state: "ended", origin: recording.origin, missing: 0, outcome: "notSaved" });

export const openSurface = async (browser: Browser, show: (state: State) => void): Promise<Surface> => {
  let state: State = { ...start, tab: undefined, isWide: false, isWithheld: false };
  const change = (changed: Partial<State>) => {
    state = { ...state, ...changed };
    show(state);
  };
  const port = browser.runtime.connect({ name: "popup" });
  port.onMessage.addListener((message) => {
    if (isLink(message)) change(message);
  });
  port.onDisconnect.addListener(() => change({ ...start, recording: cutOff(state) }));

  const [active] = await browser.tabs.query({ active: true, currentWindow: true });
  const target = (await browser.debugger.getTargets()).find(({ type, tabId }) => type === "page" && tabId !== undefined && tabId === active?.id);
  const origin = originOf(target?.url);
  const readAgain = async () => {
    const { origins, wide } = await released(browser);
    const isReleased = origin !== undefined && origins.has(origin);
    change({ tab: origin === undefined ? undefined : { origin, isReleased }, isWide: wide });
    return isReleased;
  };
  await readAgain();
  const command = (asked: Command) => port.postMessage(asked);
  return {
    startRecording: () => {
      if (origin !== undefined && active?.id !== undefined) command({ command: "startRecording", tab: active.id, origin });
    },
    stopRecording: () => command({ command: "stopRecording" }),
    grant: async () => {
      if (origin === undefined) return;
      const isGranted = await browser.permissions.request({ origins: [patternOf(origin)] });
      change({ isWithheld: !(await readAgain()) && isGranted });
    },
  };
};
