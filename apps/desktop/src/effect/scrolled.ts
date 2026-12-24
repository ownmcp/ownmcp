import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

export const Scrolled = <Msg>(h: Html.H<Msg>, { location, visit, arrivals }: { readonly location: string; readonly visit: number; readonly arrivals: number }) =>
  <const C extends View.Children<Msg>>(...page: C) =>
    h.div
      .class("flex min-h-0 flex-1 flex-col overflow-y-auto")
      .attrs({ "data-location": location, "data-visit": String(visit), "data-arrivals": String(arrivals) })
      .children(h.div.class("flex shrink-0 grow flex-col gap-6 p-6").children(page));
