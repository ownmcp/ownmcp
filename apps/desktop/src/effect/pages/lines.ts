import type { Html } from "effect/ui/html";
import { failureText, type Place } from "../catalog.ts";
import type { Known } from "../connecting.ts";
import { HandOnFocus } from "../keep-focus.ts";
import { AppRoute } from "../routes.ts";

const link = "Settings";

const stopped = { before: "This page cannot load while the engine is stopped. Open ", after: " to restart it." };

const outdated = { before: "The engine is stopped, so this page may be out of date and changes do not work. Open ", after: " to restart the engine." };

const textOf = ({ before, after }: typeof stopped) => `${before}${link}${after}`;

export const stoppedText = textOf(stopped);

export const besideData = (failure: string) => (failure === stoppedText ? textOf(outdated) : failure);

export const unreadText = (unread: NonNullable<Known["unread"]>, place: Place) => (unread === "stopped" ? stoppedText : failureText(unread, place));

export const quietLine = <Msg>(h: Html.H<Msg>, text: string) => h.p.class("text-muted-foreground text-sm").children(text);

export const failureParts = <Msg>(h: Html.H<Msg>, text: string) => {
  const words = [stopped, outdated].find((held) => textOf(held) === text);
  return words === undefined ? [text] : [words.before, h.a.class("underline underline-offset-4").attr("href", AppRoute.Settings.href()).onMount(HandOnFocus()).children(link), words.after];
};

export const failureLine = <Msg>(h: Html.H<Msg>, text: string) => h.p.attr("role", "alert").class("text-destructive text-sm wrap-anywhere").children(...failureParts(h, text));

export const waitingOrFailure = <Msg>(h: Html.H<Msg>, { loaded, waiting, failure }: { readonly loaded: boolean; readonly waiting: string | null; readonly failure: string | null }) => {
  if (!loaded && waiting !== null) return quietLine(h, waiting);
  return failure === null ? null : failureLine(h, loaded ? besideData(failure) : failure);
};
