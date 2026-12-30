import type { ClientRegistration, RegistrationsUnread } from "@ownmcp/actions/registry";
import { String as Text } from "effect";
import type { Html } from "effect/ui/html";
import { keyStore, thisDevice, windows } from "$lib/platform.ts";
import { Notice } from "./locked.ts";
import { ProgramLogo } from "./logo.ts";
import { panel, row, texts } from "./panel.ts";
import { signedInLine, stateOf } from "./registration-state.ts";
import { StoresNotice } from "./stores-notice.ts";
import { Badge } from "./ui/badge.ts";
import { InfoIcon, LockIcon } from "./ui/icons.ts";

const tried = "OwnMCP tries again by itself.";

const again = "To use it again, sign in to OwnMCP in the assistant. If you do not need it any more, remove it.";

const copy = {
  loading: "Looking for assistants on your private network. This can take a few seconds.",
  locked: { title: "The assistants on your private network are locked", text: `Unlock the ${keyStore} of ${thisDevice}. ${tried}` },
  unknown: { title: "OwnMCP cannot open the list of assistants", text: tried },
  ended: { title: "This sign-in ended", text: `Nobody used it for 30 days. ${again}` },
  signedOut: { title: "This assistant signed out", text: again },
  disconnected: {
    title: "This assistant lost its access for good",
    text: `${Text.capitalize(thisDevice)} belongs to another Tailscale account now. Remove this entry. To use the assistant again, sign out of OwnMCP there and sign in again.`,
  },
  stranger: "Did you sign this assistant in?",
  reach: " and can read and write in every account",
  about: "About this assistant",
  unasked: "If this was not you, remove this assistant.",
  chosen: "Name chosen by the assistant",
  unchecked: "Any program can use any name. OwnMCP cannot check it.",
};

export const place = "Private network";

export const newWord = "New";

export const NewBadge = <Msg>(h: Html.H<Msg>) => Badge(h, { variant: "outline" }).children(newWord);

export const NeutralLogo = <Msg>(h: Html.H<Msg>) => ProgramLogo(h, { id: "" });

export const quoted = <Msg>(h: Html.H<Msg>, name: string) => h.span.children("“", h.bdi.children(name), "”");

export const LoadingLine = <Msg>(h: Html.H<Msg>) => h.p.key("loading").attr("role", "status").class("text-muted-foreground text-sm").children(copy.loading);

export const UnreadNotice = <Msg>(h: Html.H<Msg>, { unread, waits }: { readonly unread: RegistrationsUnread; readonly waits: boolean }) => {
  if (unread === "lost") return StoresNotice(h, { key: "stores", props: { waits, accounts: [], sites: [], onAccount: false, hidesAssistants: true } });
  return Notice(h, { role: "status", icon: LockIcon, ...(unread === "locked" && !windows ? copy.locked : copy.unknown) }).key("unread");
};

export const StateNotice = <Msg>(h: Html.H<Msg>, registration: ClientRegistration, now: number) => {
  const state = stateOf(registration, now);
  return state === "used" || state === "unused" ? null : Notice(h, { role: "status", icon: InfoIcon, ...copy[state] }).key("state");
};

export const NewNotice = <Msg>(h: Html.H<Msg>, registration: ClientRegistration, { now, everything }: { readonly now: number; readonly everything: boolean }) => {
  const state = stateOf(registration, now);
  if (state !== "used" && state !== "unused") return null;
  return Notice(h, { role: "status", icon: InfoIcon, title: copy.stranger, text: `It ${Text.uncapitalize(signedInLine(registration, now))}${everything ? copy.reach : ""}. If this was not you, remove it.` }).key("new");
};

export const About = <Msg>(h: Html.H<Msg>, registration: ClientRegistration, now: number) =>
  h.section.key("about").class("flex flex-col gap-2").attr("aria-labelledby", "about-heading").children(
    h.h2.attr("id", "about-heading").class("text-muted-foreground text-xs leading-4 font-medium").children(copy.about),
    panel(h).children(
      ([
        [signedInLine(registration, now), copy.unasked],
        [copy.chosen, copy.unchecked],
      ] as const).map(([title, text]) =>
        row(h).key(text).children(texts(h).children(h.p.class("text-sm leading-5 font-medium").children(title), h.p.class("text-muted-foreground text-xs leading-4 text-pretty").children(text))),
      ),
    ),
  );
