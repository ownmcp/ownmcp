import type { Html } from "effect/ui/html";
import { failureText, type Place } from "../catalog.ts";
import type { Known } from "../connecting.ts";
import { AppRoute } from "../routes.ts";

const [before, link, after] = ["This page cannot load while the engine is stopped. Open ", "Settings", " to restart it."] as const;

export const stoppedText = `${before}${link}${after}`;

export const unreadText = (unread: NonNullable<Known["unread"]>, place: Place) => (unread === "stopped" ? stoppedText : failureText(unread, place));

export const quietLine = <Msg>(h: Html.H<Msg>, text: string) => h.p.class("text-muted-foreground text-sm").children(text);

export const failureParts = <Msg>(h: Html.H<Msg>, text: string) =>
  text === stoppedText ? [before, h.a.class("underline underline-offset-4").attr("href", AppRoute.Settings.href()).children(link), after] : [text];

export const failureLine = <Msg>(h: Html.H<Msg>, text: string) => h.p.attr("role", "alert").class("text-destructive text-sm wrap-anywhere").children(...failureParts(h, text));

export const waitingOrFailure = <Msg>(h: Html.H<Msg>, waiting: string | null, failure: string | null) => {
  if (waiting !== null) return quietLine(h, waiting);
  return failure === null ? null : failureLine(h, failure);
};
