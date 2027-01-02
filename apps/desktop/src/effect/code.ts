import { Redacted, Result, Schema } from "effect";
import type { Html } from "effect/ui/html";
import { encode } from "uqr";
import { connectCopy } from "./connect-copy.ts";
import { Button } from "./ui/button.ts";

export const Shown = Schema.Union([Schema.Struct({ qr: Schema.NonEmptyString, text: Schema.optionalKey(Schema.NonEmptyString) }), Schema.Struct({ text: Schema.NonEmptyString })]);

export type Shown = typeof Shown.Type;

export type CodeKind = "qr" | "text";

export const kindOf = (code: Shown): CodeKind => ("qr" in code ? "qr" : "text");

const pathOf = (rows: ReadonlyArray<ReadonlyArray<boolean>>) => rows.flatMap((row, y) => row.flatMap((dark, x) => (dark ? [`M${x} ${y}h1v1h-1z`] : []))).join("");

const drawn = (content: string) => encode(content, { ecc: "L", border: 0 });

export const isDrawable = (code: Shown) => !("qr" in code) || Result.isSuccess(Result.try(() => drawn(code.qr)));

const QrCode = <Msg>(h: Html.H<Msg>, content: string) => {
  const { data, size } = drawn(content);
  return h.svg
    .key(content)
    .attrs({ viewBox: `0 0 ${size} ${size}`, role: "img", "aria-label": connectCopy.qrCode, "shape-rendering": "crispEdges" })
    .class("size-full")
    .children(h.path.attrs({ d: pathOf(data), fill: "currentColor" }));
};

export const CodeWell = <Msg>(h: Html.H<Msg>, { kind, code, note, onCopy }: { readonly kind: CodeKind; readonly code: Redacted.Redacted<Shown> | null; readonly note: string | null; readonly onCopy: (text: string) => NoInfer<Msg> }) => {
  const shown = code === null ? null : Redacted.value(code);
  const figure =
    kind === "qr"
      ? h.div.attr("data-part", "qr").class("size-54 rounded-lg bg-white p-3 text-black").children(shown !== null && "qr" in shown ? QrCode(h, shown.qr) : null)
      : h.div.attr("data-part", "text").class("flex h-9 items-center").children(
          shown?.text === undefined
            ? null
            : Button(h, { variant: "ghost", class: "h-9 font-mono text-[1.75rem] font-normal", onPress: onCopy(shown.text) })
                .attr("aria-label", connectCopy.copyCode(shown.text))
                .children(shown.text),
        );
  return h.div.key("code").class("flex flex-col gap-2").children(
    h.div.class("bg-muted flex justify-center rounded-[10px] py-6").children(figure),
    note === null ? null : h.p.attr("role", "status").class("text-muted-foreground text-xs leading-4").children(note),
  );
};
