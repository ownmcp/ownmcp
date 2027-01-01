import { Component, Mount, UiSchema } from "effect/ui"
import type { View } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Effect, Queue, Schema, Stream } from "effect"
import { Icon } from "./icon.ts"
import { PanelLeftIcon } from "./icons.ts"
import { cn } from "./utils.ts"
import { buttonVariants } from "./button.ts"
import type { InputElement } from "effect/ui/kit"
import { Input } from "./input.ts"
import { Separator } from "./separator.ts"
import { Skeleton } from "./skeleton.ts"

/**
 * A composable, themeable and collapsible sidebar. `SidebarProvider` owns
 * whether it's open, toggles it with Cmd/Ctrl+B, and below the `md`
 * breakpoint shows it as a sheet over the page instead. Draw the layout in
 * its `view`:
 *
 * ```ts
 * SidebarProvider(h, {
 *   props: {},
 *   onEmit: { Changed: () => undefined },
 *   view: (sidebar) =>
 *     SidebarWrapper(h, sidebar).children(
 *       Sidebar(h, sidebar, { collapsible: "icon" }).children(
 *         SidebarHeader(h).children(...),
 *         SidebarContent(h).children(...),
 *         SidebarRail(h, sidebar)
 *       ),
 *       SidebarInset(h).children(SidebarTrigger(h, sidebar), ...)
 *     )
 * })
 * ```
 */

const SIDEBAR_COOKIE_NAME = "sidebar_state"
const SIDEBAR_COOKIE_MAX_AGE = 60 * 60 * 24 * 365
const SIDEBAR_WIDTH = "16rem"
const SIDEBAR_WIDTH_MOBILE = "18rem"
const SIDEBAR_WIDTH_ICON = "3rem"
const SIDEBAR_OPEN_MS = 380
const SIDEBAR_CLOSE_MS = 320
const SIDEBAR_EASE = "cubic-bezier(0.32, 0.72, 0, 1)"
const SIDEBAR_KEYBOARD_SHORTCUT = "b"
const MOBILE_QUERY = "(max-width: 767px)"

const SidebarMessage = UiSchema.TaggedEnum({
  ClickedToggle: {},
  PressedShortcut: { inside: Schema.Boolean },
  ChangedViewport: { mobile: Schema.Boolean, inside: Schema.Boolean },
  DismissedMobile: {},
  ChoseLink: {},
  ChoseOpenLink: { plain: Schema.Boolean },
  Focused: {}
})

const Sheet = Html.ref("Sidebar.sheet", "div")
const Trigger = Html.ref("Sidebar.trigger", "button")

const SidebarEvents = UiSchema.TaggedEnum({
  /** The desktop sidebar opened or closed. */
  Changed: { open: Schema.Boolean },
  /** The user chose the link of the open page in the docked sidebar, without a modifier key. */
  ChoseOpenLink: {}
})

type WatchedEvent = ({ readonly _tag: "Shortcut" } | { readonly _tag: "Viewport"; readonly mobile: boolean }) & { readonly inside: boolean }

const SIDEBAR_PARTS = "[data-slot=sidebar], [data-slot=sidebar-edge]"

/** Watches the window for the shortcut and the viewport for the mobile breakpoint. */
const WatchSidebar = Mount.makeStream("WatchSidebar", { beforeCommit: true }, (node: HTMLElement) =>
  Stream.callback<WatchedEvent>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const media = window.matchMedia(MOBILE_QUERY)
        let held: Element | null = document.activeElement?.closest(SIDEBAR_PARTS) ? document.activeElement : null
        const onFocusIn = (event: FocusEvent) => {
          held = event.target instanceof Element && event.target.closest(SIDEBAR_PARTS) !== null ? event.target : null
        }
        const onPointerDown = (event: PointerEvent) => {
          if (!(event.target instanceof Element && event.target.closest(SIDEBAR_PARTS) !== null)) held = null
        }
        const inside = () => {
          const focused = document.activeElement
          return held !== null && (focused === null || focused === document.body || held === focused)
        }
        const onMedia = () => {
          if (window.innerWidth > 0) Queue.offerUnsafe(queue, { _tag: "Viewport", mobile: media.matches, inside: inside() })
        }
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.key === SIDEBAR_KEYBOARD_SHORTCUT && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            Queue.offerUnsafe(queue, { _tag: "Shortcut", inside: inside() })
          }
        }
        media.addEventListener("change", onMedia)
        window.addEventListener("resize", onMedia)
        window.addEventListener("keydown", onKeyDown)
        node.addEventListener("focusin", onFocusIn)
        node.addEventListener("pointerdown", onPointerDown)
        onMedia()
        return () => {
          media.removeEventListener("change", onMedia)
          window.removeEventListener("resize", onMedia)
          window.removeEventListener("keydown", onKeyDown)
          node.removeEventListener("focusin", onFocusIn)
          node.removeEventListener("pointerdown", onPointerDown)
        }
      }),
      (detach) => Effect.sync(detach)
    )
  ))

const saveState = (open: boolean) => {
  if (typeof document !== "undefined") {
    document.cookie = `${SIDEBAR_COOKIE_NAME}=${open}; path=/; max-age=${SIDEBAR_COOKIE_MAX_AGE}`
  }
}

const sheetOpen = (model: { readonly openMobile: boolean; readonly openedWith: number | null }, props: { readonly closeOn?: number | undefined }) =>
  model.openMobile && model.openedWith === (props.closeOn ?? null)

export const SidebarProvider = Html.component({
  name: "SidebarProvider",
  props: Schema.Struct({
    /** Whether the sidebar starts open on desktop. `true` by default. */
    defaultOpen: Schema.optional(Schema.Boolean),
    /** Controls the desktop sidebar: pair it with `Changed`. */
    open: Schema.optional(Schema.Boolean),
    /** Closes the mobile sheet whenever this value changes, such as a count of navigations. */
    closeOn: Schema.optional(Schema.Number)
  }),
  model: Schema.Struct({ open: Schema.Boolean, openMobile: Schema.Boolean, openedWith: Schema.NullOr(Schema.Number), mobile: Schema.Boolean }),
  message: SidebarMessage,
  events: SidebarEvents
}).make({
  init: ({ props }) => ({ open: props.open ?? props.defaultOpen ?? true, openMobile: false, openedWith: null, mobile: window.innerWidth > 0 && window.matchMedia(MOBILE_QUERY).matches }),
  update: ($, message) => {
    const focusTrigger = HtmlCommand.focus(Trigger, () => SidebarMessage.Focused())
    const toggle = (inside: boolean) => {
      if ($.model.mobile) {
        const openMobile = !sheetOpen($.model, $.props)
        return $.evolve({ openMobile, openedWith: $.props.closeOn ?? null }).run(openMobile ? HtmlCommand.focus(Sheet, () => SidebarMessage.Focused()) : focusTrigger)
      }
      const open = !($.props.open ?? $.model.open)
      saveState(open)
      const next = $.evolve({ open })
      return (inside && !open ? next.run(focusTrigger) : next).emit(SidebarEvents.Changed({ open }))
    }
    const closeSheet = () => $.evolve({ openMobile: false }).run(focusTrigger)
    return SidebarMessage.match(message, {
      ClickedToggle: () => toggle(false),
      PressedShortcut: ({ inside }) => toggle(inside),
      ChangedViewport: ({ mobile, inside }) => {
        const next = $.evolve({ mobile, openMobile: mobile ? $.model.openMobile : false })
        return inside && mobile !== $.model.mobile ? next.run(focusTrigger) : next
      },
      DismissedMobile: closeSheet,
      ChoseLink: () => ($.model.mobile ? closeSheet() : $.model),
      ChoseOpenLink: ({ plain }) => ($.model.mobile ? closeSheet() : plain ? $.evolve({}).emit(SidebarEvents.ChoseOpenLink()) : $.model),
      Focused: () => $.model
    })
  },
  parts: (p, model) => {
    const open = p.props.open ?? model.open
    const openMobile = sheetOpen(model, p.props)
    return {
      open,
      openMobile,
      isMobile: model.mobile,
      state: open ? ("expanded" as const) : ("collapsed" as const),
      wrapper: p.part("div", (b) =>
        b.onMount(
          WatchSidebar().pipe(
            Mount.map((event) =>
              event._tag === "Shortcut" ? SidebarMessage.PressedShortcut({ inside: event.inside }) : SidebarMessage.ChangedViewport({ mobile: event.mobile, inside: event.inside })
            )
          )
        )),
      toggle: p.part("button", (b) =>
        b.ref(Trigger).attrs({ type: "button", "aria-expanded": (model.mobile ? openMobile : open) ? "true" : "false" }).on(
          "click",
          () => SidebarMessage.ClickedToggle()
        )),
      link: p.part("a", (b) => b.on("click", () => SidebarMessage.ChoseLink())),
      openLink: p.part("a", (b) =>
        b.on("click", ({ button, ctrl, meta, shift, alt }) => SidebarMessage.ChoseOpenLink({ plain: button === 0 && !ctrl && !meta && !shift && !alt }))),
      backdrop: p.part("div", (b) => b.attr("aria-hidden", "true").on("click", () => SidebarMessage.DismissedMobile())),
      sheet: p.part("div", (b) =>
        b.ref(Sheet).attrs({ role: "dialog", "aria-modal": "true", "aria-label": "Sidebar", tabindex: "-1" }).on(
          "keydown",
          ({ key }) => (key === "Escape" ? SidebarMessage.DismissedMobile() : undefined)
        ))
    }
  }
})

export type SidebarParts = Component.Headless.Parts<typeof SidebarProvider>

interface ClassOption {
  readonly class?: string | undefined
}

export const sidebarWrapperClass = "group/sidebar-wrapper flex min-h-svh-below-notices w-full has-data-[variant=inset]:bg-sidebar motion-reduce:[--sidebar-duration:0ms]!"

/**
 * The flex box around the sidebar and the page, which sets the sidebar's
 * widths and its motion. `style` adds custom properties, such as a dragged
 * `--sidebar-width`.
 */
export const SidebarWrapper = <Msg>(h: Html.H<Msg>, sidebar: SidebarParts, options: ClassOption & { readonly style?: Html.Style | undefined } = {}) =>
  sidebar
    .wrapper(h.div.class(cn(sidebarWrapperClass, options.class)))
    .attr("data-slot", "sidebar-wrapper")
    .style({ "--sidebar-width": SIDEBAR_WIDTH, "--sidebar-width-icon": SIDEBAR_WIDTH_ICON, "--sidebar-duration": `${sidebar.open ? SIDEBAR_OPEN_MS : SIDEBAR_CLOSE_MS}ms`, "--sidebar-ease": SIDEBAR_EASE, ...options.style })

const SwitchAtOnce = Mount.make("SwitchSidebarAtOnce", {}, (sidebar: HTMLElement) =>
  Effect.sync(() => {
    for (const motion of sidebar.parentElement?.getAnimations({ subtree: true }) ?? []) if (motion instanceof CSSTransition) motion.finish()
    return Component.noop
  }))

export type SidebarSide = "left" | "right"
export type SidebarVariant = "sidebar" | "floating" | "inset"
export type SidebarCollapsible = "offcanvas" | "fade" | "icon" | "none"

export const sidebarGapClass = "relative w-(--sidebar-width) bg-transparent transition-[width] duration-(--sidebar-duration) ease-(--sidebar-ease) group-data-[collapsible=offcanvas]:w-0 group-data-[side=right]:rotate-180"

export const sidebarContainerClass = "fixed top-(--top-notices-height,0px) z-10 hidden h-svh-below-notices w-(--sidebar-width) transition-[left,right,width] duration-(--sidebar-duration) ease-(--sidebar-ease) md:flex"

export const sidebarInnerClass =
  "flex size-full flex-col bg-sidebar group-data-[variant=floating]:rounded-lg group-data-[variant=floating]:shadow-sm group-data-[variant=floating]:ring-1 group-data-[variant=floating]:ring-sidebar-border"

/**
 * The sidebar. `collapsible` is how it closes: sliding off the page, fading
 * out in place under the page, down to its icons, or not at all. On mobile it
 * opens as a sheet over the page. `sheet` and `backdrop` add classes to the
 * mobile sheet.
 */
export const Sidebar = <Msg>(
  h: Html.H<Msg>,
  sidebar: SidebarParts,
  options: ClassOption & {
    readonly side?: SidebarSide | undefined
    readonly variant?: SidebarVariant | undefined
    readonly collapsible?: SidebarCollapsible | undefined
    readonly id?: string | undefined
    readonly sheet?: string | undefined
    readonly backdrop?: string | undefined
  } = {}
) => {
  const side = options.side ?? "left"
  const variant = options.variant ?? "sidebar"
  const collapsible = options.collapsible ?? "offcanvas"
  const inner = h.div.class(sidebarInnerClass).attrs({ "data-sidebar": "sidebar", "data-slot": "sidebar-inner", id: options.id })
  if (collapsible === "none") {
    return h.div
      .class(cn("flex h-full w-(--sidebar-width) flex-col bg-sidebar text-sidebar-foreground", options.class))
      .attr("data-slot", "sidebar")
  }
  if (sidebar.isMobile) {
    return h.div.attr("data-slot", "sidebar-mobile").forward((content) =>
      h.div.children(
        sidebar.openMobile
          ? sidebar.backdrop(h.div.class(cn("fixed inset-0 z-50 bg-black/10 supports-backdrop-filter:backdrop-blur-xs", options.backdrop))).attrs({ "data-open": "", "data-slot": "sidebar-backdrop" })
          : null,
        sidebar
          .sheet(
            h.div.class(
              cn(
                "bg-sidebar text-sidebar-foreground fixed top-(--top-notices-height,0px) bottom-0 z-50 flex h-auto w-(--sidebar-width) flex-col p-0 shadow-lg transition-transform duration-200 ease-sidebar motion-reduce:transition-none",
                side === "left" ? "left-0 border-r" : "right-0 border-l",
                sidebar.openMobile ? "translate-x-0" : side === "left" ? "-translate-x-full" : "translate-x-full",
                !sidebar.openMobile && "invisible",
                options.sheet
              )
            )
          )
          .attrs({ "data-sidebar": "sidebar", "data-slot": "sidebar", "data-mobile": "true", "data-mode": "floating", "data-side": side, id: options.id })
          .style({ "--sidebar-width": SIDEBAR_WIDTH_MOBILE })
          .children(content.class("flex h-full w-full flex-col"))
      )
    )
  }
  return inner.forward((content) =>
    h.div
      .class("group peer text-sidebar-foreground hidden md:block")
      .attrs({
        "data-state": sidebar.state,
        "data-collapsible": sidebar.state === "collapsed" ? collapsible : "",
        "data-variant": variant,
        "data-side": side,
        "data-slot": "sidebar",
        "data-mode": "docked"
      })
      .onMount(SwitchAtOnce())
      .children(
        h.div
          .class(
            cn(
              sidebarGapClass,
              "group-data-[collapsible=fade]:w-0",
              variant === "floating" || variant === "inset"
                ? "group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4)))]"
                : "group-data-[collapsible=icon]:w-(--sidebar-width-icon)"
            )
          )
          .attr("data-slot", "sidebar-gap"),
        h.div
          .class(
            cn(
              sidebarContainerClass,
              side === "left" ? "start-0 group-data-[collapsible=offcanvas]:-start-(--sidebar-width)" : "end-0 group-data-[collapsible=offcanvas]:-end-(--sidebar-width)",
              "transition-[left,right,width,opacity,translate,visibility] group-data-[collapsible=fade]:invisible group-data-[collapsible=fade]:opacity-0",
              side === "left" ? "group-data-[collapsible=fade]:-translate-x-2" : "group-data-[collapsible=fade]:translate-x-2",
              variant === "floating" || variant === "inset"
                ? "p-2 group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4))+2px)]"
                : "group-data-[collapsible=icon]:w-(--sidebar-width-icon) group-data-[side=left]:border-e group-data-[side=right]:border-s",
              options.class
            )
          )
          .attrs({ "data-slot": "sidebar-container", "data-side": side, inert: sidebar.state === "collapsed" && (collapsible === "offcanvas" || collapsible === "fade") ? "" : undefined })
          .children(content)
      )
  )
}

/** The button that opens and closes the sidebar. `mark` draws over its icon, such as a dot for attention. */
export const SidebarTrigger = <Msg>(h: Html.H<Msg>, sidebar: SidebarParts, options: ClassOption & { readonly mark?: View.Content<Msg> | null | undefined } = {}) =>
  sidebar
    .toggle(h.button.class(cn(buttonVariants({ variant: "ghost", size: "icon-sm" }), "aria-expanded:bg-transparent aria-expanded:hover:bg-muted dark:aria-expanded:hover:bg-muted/50", options.class)))
    .attrs({ "data-sidebar": "trigger", "data-slot": "sidebar-trigger" })
    .children(Icon(h, PanelLeftIcon, { class: "rtl:rotate-180" }), h.span.class("sr-only").children("Toggle Sidebar"), options.mark)

/** A thin strip along the sidebar's edge that toggles it when clicked. */
export const SidebarRail = <Msg>(h: Html.H<Msg>, sidebar: SidebarParts, options: ClassOption = {}) =>
  sidebar
    .toggle(
      h.button.class(
        cn(
          "absolute inset-y-0 z-20 hidden w-4 -translate-x-1/2 transition-all ease-sidebar group-data-[side=left]:-right-4 group-data-[side=right]:left-0 after:absolute after:inset-y-0 after:left-1/2 after:w-0.5 hover:after:bg-sidebar-border sm:flex",
          "in-data-[side=left]:cursor-w-resize in-data-[side=right]:cursor-e-resize",
          "[[data-side=left][data-state=collapsed]_&]:cursor-e-resize [[data-side=right][data-state=collapsed]_&]:cursor-w-resize",
          "group-data-[collapsible=offcanvas]:translate-x-0 group-data-[collapsible=offcanvas]:after:left-full hover:group-data-[collapsible=offcanvas]:bg-sidebar",
          "[[data-side=left][data-collapsible=offcanvas]_&]:-right-2",
          "[[data-side=right][data-collapsible=offcanvas]_&]:-left-2",
          options.class
        )
      )
    )
    .attrs({ "data-sidebar": "rail", "data-slot": "sidebar-rail", "aria-label": "Toggle Sidebar", tabindex: "-1", title: "Toggle Sidebar" })

/** A move of the sidebar's edge: the new width, and whether the drag or key press ended. */
export interface EdgeMove {
  readonly width: number
  readonly done: boolean
}

const EDGE_STEP = 16

const edgeNumber = (node: HTMLElement, name: string) => Number(node.getAttribute(name))

/** Turns pointer drags and arrow, Home and End keys on the edge into widths within its bounds. */
const WatchEdge = Mount.makeStream("WatchSidebarEdge", { beforeCommit: true }, (node: HTMLElement) =>
  Stream.callback<EdgeMove>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const clamp = (width: number) => Math.min(edgeNumber(node, "aria-valuemax"), Math.max(edgeNumber(node, "aria-valuemin"), Math.round(width)))
        let grip: { readonly x: number; readonly width: number; last: number } | undefined
        const onDown = (event: PointerEvent) => {
          if (event.button !== 0) return
          event.preventDefault()
          node.setPointerCapture(event.pointerId)
          node.dataset["resizing"] = "true"
          const width = edgeNumber(node, "aria-valuenow")
          grip = { x: event.clientX, width, last: width }
        }
        const onMove = (event: PointerEvent) => {
          if (grip === undefined) return
          grip.last = clamp(grip.width + event.clientX - grip.x)
          Queue.offerUnsafe(queue, { width: grip.last, done: false })
        }
        const onUp = () => {
          if (grip === undefined) return
          Queue.offerUnsafe(queue, { width: grip.last, done: true })
          grip = undefined
          delete node.dataset["resizing"]
        }
        const onKey = (event: KeyboardEvent) => {
          const now = edgeNumber(node, "aria-valuenow")
          const next =
            event.key === "ArrowLeft" ? now - EDGE_STEP
            : event.key === "ArrowRight" ? now + EDGE_STEP
            : event.key === "Home" ? edgeNumber(node, "aria-valuemin")
            : event.key === "End" ? edgeNumber(node, "aria-valuemax")
            : undefined
          if (next === undefined) return
          event.preventDefault()
          Queue.offerUnsafe(queue, { width: clamp(next), done: true })
        }
        node.addEventListener("pointerdown", onDown)
        node.addEventListener("pointermove", onMove)
        node.addEventListener("pointerup", onUp)
        node.addEventListener("pointercancel", onUp)
        node.addEventListener("lostpointercapture", onUp)
        node.addEventListener("keydown", onKey)
        return () => {
          node.removeEventListener("pointerdown", onDown)
          node.removeEventListener("pointermove", onMove)
          node.removeEventListener("pointerup", onUp)
          node.removeEventListener("pointercancel", onUp)
          node.removeEventListener("lostpointercapture", onUp)
          node.removeEventListener("keydown", onKey)
        }
      }),
      (detach) => Effect.sync(detach)
    )
  ))

/**
 * The docked sidebar's resize edge, a window splitter: dragging it or pressing
 * the arrow, Home and End keys on it reports a width between `min` and `max`.
 * It draws a line only while the pointer rests on it, it has focus or it drags,
 * and it carries `data-resizing` while a drag lasts.
 */
export const SidebarEdge = <Msg>(
  h: Html.H<Msg>,
  options: ClassOption & {
    readonly width: number
    readonly min: number
    readonly max: number
    readonly onMove: (move: EdgeMove) => Msg
  }
) =>
  h.div
    .class(
      cn(
        "absolute inset-y-0 -end-1 z-30 w-2 cursor-col-resize touch-none outline-hidden after:absolute after:pointer-events-none after:inset-y-2 after:start-0.5 after:w-4 after:rounded-s-2xl after:border-s-2 after:border-transparent hover:after:border-sidebar-border focus-visible:after:border-sidebar-ring data-resizing:after:border-sidebar-border",
        options.class
      )
    )
    .attrs({
      role: "separator",
      "aria-orientation": "vertical",
      "aria-label": "Sidebar width",
      "aria-controls": "sidebar",
      "aria-valuenow": String(options.width),
      "aria-valuemin": String(options.min),
      "aria-valuemax": String(options.max),
      tabindex: "0",
      "data-slot": "sidebar-edge"
    })
    .onMount(WatchEdge().pipe(Mount.map(options.onMove)))

export const sidebarInsetClass =
  "relative flex w-full flex-1 flex-col bg-background md:peer-data-[variant=inset]:m-2 md:peer-data-[variant=inset]:ml-0 md:peer-data-[variant=inset]:rounded-xl md:peer-data-[variant=inset]:shadow-sm md:peer-data-[variant=inset]:transition-[margin,border-radius,box-shadow] md:peer-data-[variant=inset]:duration-(--sidebar-duration) md:peer-data-[variant=inset]:ease-(--sidebar-ease) md:peer-data-[variant=inset]:peer-data-[collapsible=icon]:ml-2 md:peer-data-[variant=inset]:peer-data-[collapsible=offcanvas]:m-0 md:peer-data-[variant=inset]:peer-data-[collapsible=offcanvas]:rounded-none md:peer-data-[variant=inset]:peer-data-[collapsible=offcanvas]:shadow-none"

/** The page next to the sidebar. */
export const SidebarInset = <Msg>(h: Html.H<Msg>, options: ClassOption & { readonly surface?: "default" | "sidebar" | undefined } = {}) =>
  h.main
    .class(
      cn(
        sidebarInsetClass,
        "md:peer-data-[variant=inset]:peer-data-[collapsible=fade]:m-0 md:peer-data-[variant=inset]:peer-data-[collapsible=fade]:rounded-none md:peer-data-[variant=inset]:peer-data-[collapsible=fade]:shadow-none",
        options.surface === "sidebar" && "bg-sidebar dark:bg-background",
        options.class
      )
    )
    .attr("data-slot", "sidebar-inset")

/** A search input sized for the sidebar. */
export const SidebarInput = <Msg, R = never>(
  h: { readonly input: InputElement<Msg> },
  options: Parameters<typeof Input<Msg, R>>[1]
) =>
  Input<Msg, R>(h, { ...options, class: cn("h-8 w-full bg-background shadow-none", options.class) }).attrs({
    "data-slot": "sidebar-input",
    "data-sidebar": "input"
  })

export const SidebarHeader = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(cn("flex flex-col gap-2 p-2", options.class)).attrs({ "data-slot": "sidebar-header", "data-sidebar": "header" })

export const SidebarFooter = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(cn("flex flex-col gap-2 p-2", options.class)).attrs({ "data-slot": "sidebar-footer", "data-sidebar": "footer" })

export const SidebarSeparator = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  Separator(h, { class: cn("mx-2 w-auto bg-sidebar-border", options.class) }).attrs({
    "data-slot": "sidebar-separator",
    "data-sidebar": "separator"
  })

/** The scrolling middle of the sidebar, between header and footer. */
export const SidebarContent = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div
    .class(
      cn(
        "no-scrollbar flex min-h-0 flex-1 flex-col gap-2 overflow-auto group-data-[collapsible=icon]:overflow-hidden",
        options.class
      )
    )
    .attrs({ "data-slot": "sidebar-content", "data-sidebar": "content" })

export const SidebarGroup = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(cn("relative flex w-full min-w-0 flex-col p-2", options.class)).attrs({
    "data-slot": "sidebar-group",
    "data-sidebar": "group"
  })

const groupLabelClass = "text-sidebar-foreground/70 ring-sidebar-ring h-8 rounded-md px-2 text-xs font-medium transition-[margin,opacity] duration-200 ease-sidebar group-data-[collapsible=icon]:-mt-8 group-data-[collapsible=icon]:opacity-0 focus-visible:ring-2 [&>svg]:size-4 flex shrink-0 items-center outline-hidden [&>svg]:shrink-0"

/** A group's heading. Pass `element` to draw it as another tag, such as a collapsible's trigger. */
export const SidebarGroupLabel = <Msg, E extends Html.Element<Msg, never, any, any, any> = Html.Element<Msg, never, any, HTMLDivElement, "div">>(
  h: Html.H<Msg>,
  options: ClassOption & { readonly element?: E | undefined } = {}
) =>
  ((options.element ?? h.div) as E)
    .class(cn(groupLabelClass, options.class))
    .attrs({ "data-slot": "sidebar-group-label", "data-sidebar": "group-label" }) as E

/** A button at the end of a group's heading, such as "Add project". */
export const SidebarGroupAction = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.button
    .class(
      cn(
        "text-sidebar-foreground ring-sidebar-ring hover:bg-sidebar-accent hover:text-sidebar-accent-foreground absolute top-3.5 right-3 w-5 rounded-md p-0 focus-visible:ring-2 [&>svg]:size-4 flex aspect-square items-center justify-center outline-hidden transition-transform group-data-[collapsible=icon]:hidden after:absolute after:-inset-2 md:after:hidden [&>svg]:shrink-0",
        options.class
      )
    )
    .attrs({ type: "button", "data-slot": "sidebar-group-action", "data-sidebar": "group-action" })

export const SidebarGroupContent = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(cn("w-full text-sm", options.class)).attrs({
    "data-slot": "sidebar-group-content",
    "data-sidebar": "group-content"
  })

export const SidebarMenu = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.ul.class(cn("flex w-full min-w-0 flex-col gap-1", options.class)).attrs({
    "data-slot": "sidebar-menu",
    "data-sidebar": "menu"
  })

export const SidebarMenuItem = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.li.class(cn("group/menu-item relative", options.class)).attrs({ "data-slot": "sidebar-menu-item", "data-sidebar": "menu-item" })

export type SidebarMenuButtonVariant = "default" | "outline"
export type SidebarMenuButtonSize = "default" | "sm" | "lg"

const menuButtonVariant: Readonly<Record<SidebarMenuButtonVariant, string>> = {
  default: "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
  outline: "bg-background hover:bg-sidebar-accent hover:text-sidebar-accent-foreground ring-1 ring-sidebar-border hover:ring-sidebar-accent focus-visible:ring-sidebar-ring"
}

const menuButtonSize: Readonly<Record<SidebarMenuButtonSize, string>> = {
  default: "h-8 text-sm",
  sm: "h-7 text-xs",
  lg: "h-12 text-sm group-data-[collapsible=icon]:p-0!"
}

export const sidebarMenuButtonVariants = (
  options: { readonly variant?: SidebarMenuButtonVariant | undefined; readonly size?: SidebarMenuButtonSize | undefined } = {}
) =>
  cn(
    "ring-sidebar-ring hover:bg-sidebar-accent hover:text-sidebar-accent-foreground not-data-active:hover:bg-sidebar-accent/65 active:bg-sidebar-accent active:text-sidebar-accent-foreground active:translate-y-px data-active:bg-sidebar-accent data-active:text-sidebar-accent-foreground data-open:hover:bg-sidebar-accent data-open:hover:text-sidebar-accent-foreground gap-2 rounded-md p-2 text-left text-sm transition-[width,height,padding] motion-reduce:transition-non-spatial group-has-data-[sidebar=menu-action]/menu-item:pr-8 group-data-[collapsible=icon]:size-8! group-data-[collapsible=icon]:p-2! focus-visible:ring-2 data-active:font-medium peer/menu-button group/menu-button flex w-full items-center overflow-hidden outline-hidden disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0 [&>span:last-child]:truncate",
    menuButtonVariant[options.variant ?? "default"],
    menuButtonSize[options.size ?? "default"]
  )

const tooltipName = (text: string) => `--sidebar-tip-${text.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`

/**
 * An entry of the menu: a button by default, or the `element` you pass, such
 * as `h.a.attr("href", "#")`. `tooltip` names it beside the collapsed sidebar,
 * where only its icon shows.
 */
export const SidebarMenuButton = <Msg, E extends Html.Element<Msg, never, any, any, any> = Html.Element<Msg, never, any, HTMLButtonElement, "button">>(
  h: Html.H<Msg>,
  options: ClassOption & {
    readonly element?: E | undefined
    readonly isActive?: boolean | undefined
    readonly variant?: SidebarMenuButtonVariant | undefined
    readonly size?: SidebarMenuButtonSize | undefined
    readonly tooltip?: string | undefined
  } = {}
) => {
  const element = (options.element ?? h.button.attr("type", "button")) as E
  const anchor = options.tooltip === undefined ? undefined : tooltipName(options.tooltip)
  const button = element
    .class(cn(sidebarMenuButtonVariants(options), options.class))
    .attrs({
      "data-slot": "sidebar-menu-button",
      "data-sidebar": "menu-button",
      "data-size": options.size ?? "default",
      "data-active": options.isActive === true ? "" : undefined
    }) as E
  if (options.tooltip === undefined) return button
  // The tooltip is anchored with CSS anchor positioning, so the sidebar's
  // overflow doesn't clip it; it shows only while the sidebar is collapsed.
  return (button.style({ anchorName: anchor } as Html.Style) as E).forward((drawn) =>
    h.div.class("contents").children(
      drawn,
      h.span
        .class(
          "data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs has-data-[slot=kbd]:pr-1.5 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm pointer-events-none invisible fixed z-50 w-fit bg-foreground text-background opacity-0 transition-opacity [position-area:right] ms-2 group-data-[collapsible=icon]:peer-hover/menu-button:visible group-data-[collapsible=icon]:peer-hover/menu-button:opacity-100 group-data-[collapsible=icon]:peer-focus-visible/menu-button:visible group-data-[collapsible=icon]:peer-focus-visible/menu-button:opacity-100"
        )
        .attrs({ role: "tooltip", "data-slot": "tooltip-content" })
        .style({ positionAnchor: anchor } as Html.Style)
        .children(options.tooltip)
    )
  ) as unknown as E
}

/** A button at the end of a menu entry. `showOnHover` hides it until the entry is hovered. */
export const SidebarMenuAction = <Msg>(h: Html.H<Msg>, options: ClassOption & { readonly showOnHover?: boolean | undefined } = {}) =>
  h.button
    .class(
      cn(
        "text-sidebar-foreground ring-sidebar-ring hover:bg-sidebar-accent hover:text-sidebar-accent-foreground peer-hover/menu-button:text-sidebar-accent-foreground absolute top-1.5 right-1 aspect-square w-5 rounded-md p-0 peer-data-[size=default]/menu-button:top-1.5 peer-data-[size=lg]/menu-button:top-2.5 peer-data-[size=sm]/menu-button:top-1 focus-visible:ring-2 [&>svg]:size-4 flex items-center justify-center outline-hidden group-data-[collapsible=icon]:hidden after:absolute after:-inset-2 md:after:hidden [&>svg]:shrink-0",
        options.showOnHover === true &&
          "peer-data-active/menu-button:text-sidebar-accent-foreground group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100 data-open:opacity-100 md:opacity-0",
        options.class
      )
    )
    .attrs({ type: "button", "data-slot": "sidebar-menu-action", "data-sidebar": "menu-action" })

/** A count at the end of a menu entry. */
export const SidebarMenuBadge = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div
    .class(
      cn(
        "pointer-events-none absolute right-1 flex flex h-5 min-w-5 items-center justify-center rounded-md px-1 text-xs font-medium text-sidebar-foreground tabular-nums select-none group-data-[collapsible=icon]:hidden peer-hover/menu-button:text-sidebar-accent-foreground peer-data-[size=default]/menu-button:top-1.5 peer-data-[size=lg]/menu-button:top-2.5 peer-data-[size=sm]/menu-button:top-1 peer-data-active/menu-button:text-sidebar-accent-foreground",
        options.class
      )
    )
    .attrs({ "data-slot": "sidebar-menu-badge", "data-sidebar": "menu-badge" })

/**
 * A placeholder entry while the menu loads. `index` picks its width, so
 * the server and the browser draw the same one.
 */
export const SidebarMenuSkeleton = <Msg>(
  h: Html.H<Msg>,
  options: ClassOption & { readonly showIcon?: boolean | undefined; readonly index?: number | undefined } = {}
) =>
  h.div
    .class(cn("flex h-8 items-center gap-2 rounded-md px-2", options.class))
    .attrs({ "data-slot": "sidebar-menu-skeleton", "data-sidebar": "menu-skeleton" })
    .children(
      options.showIcon === true
        ? Skeleton(h, { class: "size-4" }).attr("data-sidebar", "menu-skeleton-icon")
        : null,
      Skeleton(h, { class: "h-4 max-w-(--skeleton-width) flex-1" })
        .attr("data-sidebar", "menu-skeleton-text")
        .style({ "--skeleton-width": `${50 + (((options.index ?? 0) * 37) % 40)}%` })
    )

export const SidebarMenuSub = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.ul.class(cn("mx-3.5 flex min-w-0 translate-x-px flex-col gap-1 border-l border-sidebar-border px-2.5 py-0.5 group-data-[collapsible=icon]:hidden", options.class)).attrs({
    "data-slot": "sidebar-menu-sub",
    "data-sidebar": "menu-sub"
  })

export const SidebarMenuSubItem = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.li.class(cn("group/menu-sub-item relative", options.class)).attrs({
    "data-slot": "sidebar-menu-sub-item",
    "data-sidebar": "menu-sub-item"
  })

/** An entry of a submenu: a link by default. */
export const SidebarMenuSubButton = <Msg>(
  h: Html.H<Msg>,
  options: ClassOption & { readonly size?: "sm" | "md" | undefined; readonly isActive?: boolean | undefined } = {}
) =>
  h.a
    .class(
      cn(
        "text-sidebar-foreground ring-sidebar-ring hover:bg-sidebar-accent hover:text-sidebar-accent-foreground not-data-active:hover:bg-sidebar-accent/65 active:bg-sidebar-accent active:text-sidebar-accent-foreground active:translate-y-px [&>svg]:text-sidebar-accent-foreground data-active:bg-sidebar-accent data-active:text-sidebar-accent-foreground h-7 gap-2 rounded-md px-2 focus-visible:ring-2 data-[size=md]:text-sm data-[size=sm]:text-xs [&>svg]:size-4 flex min-w-0 -translate-x-px items-center overflow-hidden outline-hidden group-data-[collapsible=icon]:hidden disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&>span:last-child]:truncate [&>svg]:shrink-0",
        options.class
      )
    )
    .attrs({
      "data-slot": "sidebar-menu-sub-button",
      "data-sidebar": "menu-sub-button",
      "data-size": options.size ?? "md",
      "data-active": options.isActive === true ? "" : undefined
    })
