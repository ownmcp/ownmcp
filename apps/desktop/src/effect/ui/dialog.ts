import { Effect, Schema } from "effect"
import { Component, Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Dialog as DialogPrimitive } from "effect/ui/kit"
import type * as View from "effect/ui/View"
import { Button } from "./button.ts"
import { Icon } from "./icon.ts"
import { XIcon } from "./icons.ts"
import { ScrollArea } from "./scroll-area.ts"
import { cn } from "./utils.ts"

export const dialogOverlayClass =
  "fixed inset-0 isolate z-50 bg-black/10 duration-100 supports-backdrop-filter:backdrop-blur-xs data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0"

export const dialogContentClass =
  "fixed top-1/2 left-1/2 z-50 grid w-full max-w-[min(24rem,calc(100%-2rem))] -translate-x-1/2 -translate-y-1/2 gap-(--dialog-gap) rounded-xl bg-background p-(--dialog-inset) text-sm ring-1 ring-foreground/10 duration-100 outline-none data-open:animate-in data-open:fade-in-0 motion-safe:data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 motion-safe:data-closed:zoom-out-95"

export const dialogStandingClass =
  "top-auto bottom-[max(1rem,calc(50%-var(--dialog-below)))] flex max-h-[min(calc(100%-2rem),calc(50%+var(--dialog-below)-1rem))] translate-y-0 flex-col bg-transparent ring-0"

export const dialogHeaderClass = "flex flex-col gap-2"

export const dialogFooterClass = "flex justify-end gap-2"

export const dialogTitleClass = "leading-none font-medium"

export const dialogDescriptionClass = "text-sm text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground"

export type DialogParts = Component.Headless.Parts<typeof DialogPrimitive>

const presses = ["mousedown", "click"] as const

const HoldRepeatedPress = Mount.make("ownmcp/HoldRepeatedPress", {}, (popup: HTMLElement) =>
  Effect.sync(() => {
    const dialog = popup.parentElement ?? popup
    let pressed = false
    const hold = (event: MouseEvent) => {
      if (event.detail < 2) {
        for (const press of presses) window.removeEventListener(press, hold, true)
      } else if (!pressed || !(event.target instanceof Node && popup.contains(event.target))) {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
    }
    const watch = () => {
      for (const press of presses) window.addEventListener(press, hold, true)
    }
    watch()
    dialog.addEventListener("click", () => {
      pressed = true
      watch()
    })
    popup.addEventListener("keydown", (event) => {
      if (!event.repeat || event.key !== "Enter" || !(event.target instanceof Element) || event.target.closest("button, a") === null) return
      event.preventDefault()
      event.stopImmediatePropagation()
    }, true)
    return Component.noop
  }))

export const Dialog = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly key: string
    readonly open: boolean
    readonly onOpen?: NoInfer<Msg> | undefined
    readonly onClose: NoInfer<Msg>
    readonly returnsFocus?: boolean | undefined
    readonly startsOnPart?: boolean | undefined
    readonly onClosed?: NoInfer<Msg> | undefined
    readonly view: (dialog: DialogParts) => View.Content<NoInfer<Msg>>
  }
) =>
  DialogPrimitive(h, {
    key: options.key,
    props: { open: options.open, initialFocus: options.startsOnPart === true, finalFocus: options.returnsFocus !== false },
    onEmit: { RequestedOpen: () => options.onOpen, RequestedClose: () => options.onClose, Settled: ({ open }) => (open ? undefined : options.onClosed) },
    view: options.view
  })

const following = { duration: 200, easing: "cubic-bezier(0, 0, 0.2, 1)" }

const StandOnEdge = Mount.make("ownmcp/StandOnEdge", { args: { below: Schema.NullOr(Schema.String), awaits: Schema.Number } }, (surface: HTMLElement, { below, awaits }) =>
  Effect.callback<never>(() => {
    const popup = surface.parentElement ?? surface
    const reduced = matchMedia("(prefers-reduced-motion: reduce)")
    let height = 0
    popup.style.setProperty("--dialog-below", below ?? `${Math.min((popup.offsetHeight + awaits) / 2, window.innerHeight / 2 - 16)}px`)
    const grown = new ResizeObserver(() => {
      const from = height === 0 ? 0 : popup.offsetHeight - height + surface.offsetTop
      height = popup.offsetHeight
      if (from === 0 || reduced.matches) return
      surface.animate({ top: [`${from}px`, "0px"] }, following)
      for (const part of popup.querySelectorAll("[data-slot=dialog-logo], [data-slot=dialog-close]")) part.animate({ transform: [`translateY(${from}px)`, "none"] }, following)
      if (from > 0) popup.querySelector(":scope > [data-slot=scroll-area]")?.animate({ clipPath: [`inset(${from}px 0 0)`, "inset(0 0 0)"] }, following)
    })
    grown.observe(popup)
    return Effect.sync(() => grown.disconnect())
  }))

export const ComeIntoView = Mount.make("ownmcp/ComeIntoView", {}, (line: HTMLElement) =>
  Effect.sync(() => {
    line.scrollIntoView({ block: "nearest" })
    return Component.noop
  }))

export type DialogChildren<Msg> = ReadonlyArray<View.Content<NoInfer<Msg>> | null>

export type DialogFrame<Msg> = {
  readonly closeLabel: string
  readonly label: string
  readonly class?: string | undefined
  readonly below?: string | undefined
  readonly awaits?: number | undefined
  readonly logo?: View.Content<NoInfer<Msg>> | null
  readonly warning?: View.Content<NoInfer<Msg>> | null
  readonly footer?: View.Content<NoInfer<Msg>> | null
}

export const DialogContent = <Msg>(h: Html.H<Msg>, dialog: DialogParts, { closeLabel, label, class: extra, below, awaits = 0, logo, warning, footer }: DialogFrame<Msg>, ...children: DialogChildren<Msg>) =>
  dialog.portal(h.div)?.children(
    dialog.backdrop(h.div.class(cn(dialogOverlayClass, "supports-backdrop-filter:backdrop-blur-none")))?.attr("data-slot", "dialog-overlay"),
    dialog
      .popup(h.div.class(cn(dialogContentClass, dialogStandingClass, extra)))
      .onMount(HoldRepeatedPress())
      .attr("data-slot", "dialog-content")
      .children(
        h.div.key(below ?? "middle").class("absolute inset-0 -z-10 rounded-[inherit] bg-background ring-1 ring-foreground/10").attr("data-slot", "dialog-surface").onMount(StandOnEdge({ below: below ?? null, awaits })),
        logo == null ? null : h.div.class("shrink-0").attr("data-slot", "dialog-logo").children(logo),
        ScrollArea(h, { key: "body", label, class: "-mr-(--dialog-inset) flex min-h-0 flex-col", contentClass: "flex min-w-0! flex-col gap-(--dialog-gap) pr-(--dialog-inset)" }, ...children),
        warning ?? null,
        footer ?? null,
        Button(h, { variant: "ghost", size: "icon-sm", class: "absolute top-2 right-2", element: dialog.close(h.button) })
          .attrs({ "aria-label": closeLabel, "data-slot": "dialog-close" })
          .children(Icon(h, XIcon))
      )
  )

export const DialogHeader = <Msg>(h: Html.H<Msg>) => h.div.class(dialogHeaderClass).attr("data-slot", "dialog-header")

export const DialogFooter = <Msg>(h: Html.H<Msg>, options: { readonly apart?: boolean; readonly wraps?: boolean } = {}) => h.div.class(cn(dialogFooterClass, options.apart === true && "justify-between", options.wraps === true && "flex-wrap")).attr("data-slot", "dialog-footer")

export const LeaveButton = <Msg>(h: Html.H<Msg>, dialog: DialogParts, label: string) =>
  Button(h, { variant: "outline", size: "sm", class: "min-w-18", element: dialog.close(h.button) }).key("leave").children(label)

export const DialogTitle = <Msg>(h: Html.H<Msg>, dialog: DialogParts) => dialog.title(h.h2.class(dialogTitleClass)).attr("data-slot", "dialog-title")

export const DialogDescription = <Msg>(h: Html.H<Msg>, dialog: DialogParts) => dialog.description(h.p.class(dialogDescriptionClass)).attr("data-slot", "dialog-description")
