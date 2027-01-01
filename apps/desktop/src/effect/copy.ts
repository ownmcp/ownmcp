import { Effect, Schema } from "effect";
import { Command } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button, type ButtonVariants } from "./ui/button.ts";
import { Icon } from "./ui/icon.ts";
import { CheckIcon, CopyIcon } from "./ui/icons.ts";

export const copyText = (text: string) => Effect.match(Effect.tryPromise(() => navigator.clipboard.writeText(text)), { onFailure: () => false, onSuccess: () => true });

export class CopyText extends Command.Service<CopyText>()("ownmcp/CopyText", { args: { text: Schema.String }, success: Schema.Boolean }) {
  static readonly layer = this.toLayer(({ text }) => copyText(text));
}

export const CopyButton = <Msg>(h: Html.H<Msg>, { label, copied, onCopy, variant = "ghost", size = "icon-sm", class: extra, icon }: { readonly label: string; readonly copied: boolean | null; readonly onCopy: NoInfer<Msg>; readonly variant?: ButtonVariants["variant"]; readonly size?: ButtonVariants["size"]; readonly class?: string; readonly icon?: string }) =>
  Button(h, { variant, size, class: extra, onPress: onCopy }).attr("aria-label", label).children(Icon(h, copied === true ? CheckIcon : CopyIcon, { class: icon }));
