import type { Html } from "effect/ui/html";

export const quietLine = <Msg>(h: Html.H<Msg>, text: string) => h.p.class("text-muted-foreground text-sm").children(text);

export const waitingOrFailure = <Msg>(h: Html.H<Msg>, waiting: string | null, failure: string | null) => {
  if (waiting !== null) return quietLine(h, waiting);
  return failure === null ? null : h.p.attr("role", "alert").class("text-destructive text-sm").children(failure);
};
