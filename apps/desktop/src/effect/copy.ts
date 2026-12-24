import { Effect, Schema } from "effect";
import { Command } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button, type ButtonVariants } from "./ui/button.ts";
import { Icon } from "./ui/icon.ts";
import { CheckIcon, CopyIcon } from "./ui/icons.ts";

export class CopyText extends Command.Service<CopyText>()("ownmcp/CopyText", { args: { text: Schema.String }, success: Schema.Boolean }) {
  static readonly layer = this.toLayer(({ text }) => Effect.match(Effect.tryPromise(() => navigator.clipboard.writeText(text)), { onFailure: () => false, onSuccess: () => true }));
}

export const CopyButton = <Msg>(h: Html.H<Msg>, { label, copied, onCopy, variant = "ghost" }: { readonly label: string; readonly copied: boolean | null; readonly onCopy: NoInfer<Msg>; readonly variant?: ButtonVariants["variant"] }) =>
  Button(h, { variant, size: "icon-sm", onPress: onCopy }).attr("aria-label", label).children(Icon(h, copied === true ? CheckIcon : CopyIcon));
