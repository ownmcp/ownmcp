import type { Html } from "effect/ui/html";
import { failures, integrationCopy, type Way } from "./integration-copy.ts";
import type { Known } from "./connecting.ts";
import type { Lack } from "./integration-state.ts";
import { TryAgain } from "./locked.ts";
import { Button, type ButtonVariants } from "./ui/button.ts";
import { Icon } from "./ui/icon.ts";
import { CheckIcon, CopyIcon } from "./ui/icons.ts";

export type Offer = { readonly way: Way; readonly variant: ButtonVariants["variant"] };

export const waysOf = (lack: Lack, update: Known["update"]): ReadonlyArray<Offer> => {
  switch (lack._tag) {
    case "Loading":
      return [];
    case "Failed":
      return lack.failure !== null && failures[lack.failure].updates
        ? [
            { way: "again", variant: "outline" },
            { way: "copy", variant: "default" },
          ]
        : [{ way: "again", variant: "default" }];
    case "NeedsUpdate":
      return [{ way: "copy", variant: "default" }];
    case "SwitchedOff":
      if (lack.returnsWith === "recipe") return [{ way: "check", variant: "outline" }];
      return [{ way: "recheck", variant: "outline" }, ...(update === null ? [] : [{ way: "install", variant: "default" } as const])];
  }
};

export const WayButtons = <Msg>(
  h: Html.H<Msg>,
  offers: ReadonlyArray<Offer>,
  { trying, copied, installs, onCheck, onCopy, class: extra }: { readonly trying: boolean; readonly copied: boolean | null; readonly installs?: { readonly runs: boolean; readonly onPress: NoInfer<Msg> }; readonly onCheck: NoInfer<Msg>; readonly onCopy: NoInfer<Msg>; readonly class?: string },
) =>
  offers.map(({ way, variant }) => {
    if (way === "install")
      return installs === undefined ? null : Button(h, { variant, size: "sm", class: extra, props: { disabled: installs.runs, focusableWhenDisabled: true }, onPress: installs.onPress }).key("install").children(integrationCopy.install);
    return way === "copy"
      ? Button(h, { variant, size: "sm", class: extra, onPress: onCopy }).key("copy").children(Icon(h, copied === true ? CheckIcon : CopyIcon), copied === true ? integrationCopy.copied : integrationCopy.copy)
      : TryAgain(h, { trying, variant, class: extra, ...(way === "again" ? {} : { label: integrationCopy[way] }), onPress: onCheck }).key("check");
  });
