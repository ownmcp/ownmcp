import type { Html } from "effect/ui/html";
import { HistoryIcon } from "../icons.ts";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.ts";
import { Icon } from "../ui/icon.ts";

export const Activity = <Msg>(h: Html.H<Msg>) =>
  Empty(h).children(
    EmptyHeader(h).children(
      EmptyMedia(h, { variant: "icon" }).children(Icon(h, HistoryIcon)),
      EmptyTitle(h).children("Nothing yet"),
      EmptyDescription(h).children("When an assistant reads or changes something in your accounts, it shows up here."),
    ),
  );
