import type { Html } from "effect/ui/html";
import { failures, integrationCopy, type Way } from "./integration-copy.ts";
import type { Lack } from "./integration-state.ts";
import { TryAgain } from "./locked.ts";
import type { Reached } from "./places.ts";
import { Button, type ButtonVariants } from "./ui/button.ts";
import { Icon } from "./ui/icon.ts";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "./ui/icons.ts";

export type Offer = { readonly way: Way; readonly variant: ButtonVariants["variant"] };

export const waysOf = (lack: Lack): ReadonlyArray<Offer> => {
  switch (lack._tag) {
    case "Loading":
      return [];
    case "Failed":
      return lack.failure !== null && failures[lack.failure].updates
        ? [
            { way: "again", variant: "outline" },
            { way: "newest", variant: "default" },
          ]
        : [{ way: "again", variant: "default" }];
    case "NeedsUpdate":
      return [{ way: "newest", variant: "default" }];
    case "SwitchedOff":
      return [{ way: "check", variant: "outline" }];
  }
};

export const NewestButton = <Msg>(h: Html.H<Msg>, { variant, reached, class: extra, onPress }: { readonly variant?: ButtonVariants["variant"]; readonly reached: Reached; readonly class?: string | undefined; readonly onPress: NoInfer<Msg> }) => {
  const [icon, label] = reached === null ? ([ExternalLinkIcon, integrationCopy.open] as const) : reached === "copied" ? ([CheckIcon, integrationCopy.copied] as const) : ([CopyIcon, integrationCopy.copy] as const);
  return Button(h, { variant, size: "sm", class: extra, onPress }).children(Icon(h, icon), label);
};

export const WayButtons = <Msg>(
  h: Html.H<Msg>,
  offers: ReadonlyArray<Offer>,
  { trying, reached, onCheck, onNewest, class: extra }: { readonly trying: boolean; readonly reached: Reached; readonly onCheck: NoInfer<Msg>; readonly onNewest: NoInfer<Msg>; readonly class?: string },
) =>
  offers.map(({ way, variant }) =>
    way === "newest"
      ? NewestButton(h, { variant, reached, class: extra, onPress: onNewest }).key("newest")
      : TryAgain(h, { trying, variant, class: extra, ...(way === "again" ? {} : { label: integrationCopy[way] }), onPress: onCheck }).key("check"),
  );
