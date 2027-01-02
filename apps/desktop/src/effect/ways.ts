import type { Html } from "effect/ui/html";
import { failures, integrationCopy, type Way } from "./integration-copy.ts";
import type { Lack } from "./integration-state.ts";
import { TryAgain } from "./locked.ts";
import { PressOnce, type Reach } from "./places.ts";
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

export const NewestButton = <Msg>(h: Html.H<Msg>, { variant, reach: { reached, waits }, onPress }: { readonly variant?: ButtonVariants["variant"]; readonly reach: Reach; readonly onPress: NoInfer<Msg> }) => {
  const [icon, label] = reached === null ? ([ExternalLinkIcon, integrationCopy.open] as const) : reached === "copied" ? ([CheckIcon, integrationCopy.copied] as const) : ([CopyIcon, integrationCopy.copy] as const);
  return Button(h, { variant, size: "sm", props: { disabled: waits, focusableWhenDisabled: true }, onPress }).onMount(PressOnce()).children(Icon(h, icon), label);
};

export const WayButtons = <Msg>(
  h: Html.H<Msg>,
  offers: ReadonlyArray<Offer>,
  { trying, reach, onCheck, onNewest }: { readonly trying: boolean; readonly reach: Reach; readonly onCheck: NoInfer<Msg>; readonly onNewest: NoInfer<Msg> },
) =>
  offers.map(({ way, variant }) =>
    way === "newest"
      ? NewestButton(h, { variant, reach, onPress: onNewest }).key("newest")
      : TryAgain(h, { trying, variant, ...(way === "again" ? {} : { label: integrationCopy[way] }), onPress: onCheck }).key("check"),
  );
