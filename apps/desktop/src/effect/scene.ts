import { Effect, Layer, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import "./scene.css"
import { installHook, report, until } from "./gate-hook.ts"
import { Button } from "./ui/button.ts"
import { Checkbox } from "./ui/checkbox.ts"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, LeaveButton } from "./ui/dialog.ts"
import { DropdownMenu } from "./ui/dropdown-menu.ts"
import { ScrollArea } from "./ui/scroll-area.ts"
import { Select } from "./ui/select.ts"
import { Sidebar, SidebarProvider, SidebarWrapper } from "./ui/sidebar.ts"

const access = [
  { value: "allowed", label: "Allowed" },
  { value: "blocked", label: "Not allowed" },
] as const

const levels = [
  { value: "none", label: "No access" },
  { value: "read", label: "Read only" },
  { value: "readWrite", label: "Read and write" },
] as const

const german = "Größe ändern, Schließen"

const foreign = ["Привет", "Αθήνα", "中文"]

const accounts = ["alex-morgan", "alex-morgan-consulting", "sam-lee", "sam-lee-studio", "jordan-park", "jordan-park-labs", "river-chen", "river-chen-design"]

const Access = Schema.Literals(["allowed", "blocked"])
const Level = Schema.Literals(["none", "read", "readWrite"])

const SceneMessage = UiSchema.TaggedEnum({
  Toggled: { checked: Schema.Boolean },
  ChangedSelect: { open: Schema.Boolean },
  PickedAccess: { value: Access },
  ChangedMixedSelect: { open: Schema.Boolean },
  PickedMixedAccess: { value: Access },
  ChangedMenu: { open: Schema.Boolean },
  PickedLevel: { value: Level },
  ChangedDialog: { open: Schema.Boolean },
  Discarded: {},
})

const Scene = Html.component({
  name: "Scene",
  model: Schema.Struct({
    checked: Schema.Boolean,
    selectOpen: Schema.Boolean,
    writes: Access,
    mixedOpen: Schema.Boolean,
    mixed: Schema.NullOr(Access),
    menuOpen: Schema.Boolean,
    level: Level,
    dialogOpen: Schema.Boolean,
    discarded: Schema.Number,
  }),
  message: SceneMessage,
}).make({
  init: () => ({ checked: false, selectOpen: false, writes: "allowed" as const, mixedOpen: false, mixed: null, menuOpen: false, level: "read" as const, dialogOpen: false, discarded: 0 }),
  update: {
    Toggled: ($, { checked }) => $.evolve({ checked }),
    ChangedSelect: ($, { open }) => $.evolve({ selectOpen: open }),
    PickedAccess: ($, { value }) => $.evolve({ writes: value, selectOpen: false }),
    ChangedMixedSelect: ($, { open }) => $.evolve({ mixedOpen: open }),
    PickedMixedAccess: ($, { value }) => $.evolve({ mixed: value, mixedOpen: false }),
    ChangedMenu: ($, { open }) => $.evolve({ menuOpen: open }),
    PickedLevel: ($, { value }) => $.evolve({ level: value, menuOpen: false }),
    ChangedDialog: ($, { open }) => $.evolve({ dialogOpen: open }),
    Discarded: ($) => $.evolve({ dialogOpen: false, discarded: $.model.discarded + 1 }),
  },
  view: (h, model) =>
    h.main.class("flex flex-col items-start gap-6 p-6 text-sm").children(
      h.section.attr("data-test", "checkboxes").class("flex items-center gap-4").children(
        Checkbox(h, { key: "checked", props: { checked: true, id: "checked" }, label: "Checked" }),
        Checkbox(h, { key: "mixed", props: { indeterminate: true, id: "mixed" }, label: "Mixed" }),
        Checkbox(h, { key: "toggle", props: { checked: model.checked, id: "toggle" }, label: "Toggle", onToggle: ({ checked }) => SceneMessage.Toggled({ checked }) }),
        Checkbox(h, { key: "disabled", props: { checked: true, disabled: true, id: "disabled" }, label: "Disabled" }),
      ),
      h.section.attr("data-test", "selects").class("flex items-center gap-4").children(
        Select(h, {
          key: "writes",
          props: { open: model.selectOpen, items: access, value: model.writes, id: "writes" },
          label: "Writes",
          onOpenChange: (open) => SceneMessage.ChangedSelect({ open }),
          onPick: (value) => SceneMessage.PickedAccess({ value }),
        }),
        Select(h, {
          key: "reads",
          props: { open: model.mixedOpen, items: access, value: model.mixed, placeholder: "Differs", id: "differs" },
          label: "Reads",
          onOpenChange: (open) => SceneMessage.ChangedMixedSelect({ open }),
          onPick: (value) => SceneMessage.PickedMixedAccess({ value }),
        }),
      ),
      h.section.attr("data-test", "menu").class("flex items-center gap-4").children(
        DropdownMenu(h, {
          key: "level",
          props: { open: model.menuOpen, items: levels },
          trigger: (element) => Button(h, { variant: "outline", element }).attr("id", "level").children(levels.find((level) => level.value === model.level)?.label ?? ""),
          onOpenChange: (open) => SceneMessage.ChangedMenu({ open }),
          onPick: (value) => SceneMessage.PickedLevel({ value }),
        }),
      ),
      h.section.attr("data-test", "chips").class("w-[250px]").children(
        ScrollArea(
          h,
          { key: "chips", orientation: "horizontal", fade: true, label: "Accounts", contentClass: "flex gap-2 pb-2" },
          ...accounts.map((account) => Button(h, { variant: "outline", size: "sm", class: "w-[120px] shrink-0 justify-start" }).attr("data-test", "chip").children(account)),
        ),
      ),
      h.section.attr("data-test", "short").class("w-[250px]").children(ScrollArea(h, { key: "short", orientation: "horizontal", fade: true, label: "One account" }, h.span.children("alex-morgan"))),
      h.section.attr("data-test", "overrides").class("flex items-center gap-4").children(
        Button(h).attr("id", "recipe").children("Save"),
        Button(h, { class: "transition-none" }).attr("id", "still").children("Save"),
        Button(h, { class: "bg-[#123456]" }).attr("id", "tinted").children("Save"),
        h.span.attr("id", "button-tokens").class("bg-primary transition-control-colors"),
      ),
      h.section.attr("data-test", "sidebar").class("relative h-24 w-[400px] transform-gpu overflow-hidden").children(
        SidebarProvider(h, {
          props: { open: true },
          onEmit: { Changed: () => undefined, ChoseOpenLink: () => undefined },
          view: (sidebar) => SidebarWrapper(h, sidebar, { style: { "--sidebar-width": "317px" } }).children(Sidebar(h, sidebar, { class: "duration-500 ease-linear" }).children("Sidebar")),
        }),
      ),
      h.section.attr("data-test", "dialog").class("flex items-center gap-4").children(
        Dialog(h, {
          key: "discard",
          open: model.dialogOpen,
          onOpen: SceneMessage.ChangedDialog({ open: true }),
          onClose: SceneMessage.ChangedDialog({ open: false }),
          view: (dialog) =>
            h.div.class("contents").children(
              Button(h, { variant: "outline", element: dialog.trigger(h.button) }).attr("id", "discard").children("Discard draft"),
              DialogContent(
                h,
                dialog,
                {
                  closeLabel: "Close",
                  label: "Discard this draft?",
                  footer: DialogFooter(h, { apart: true }).children(LeaveButton(h, dialog, "Keep editing"), Button(h, { size: "sm", onPress: SceneMessage.Discarded() }).children("Discard")),
                },
                DialogHeader(h).children(DialogTitle(h, dialog).children("Discard this draft?"), DialogDescription(h, dialog).children("Your text is lost.")),
              ),
            ),
        }),
        h.output.attr("id", "discarded").children(`${model.discarded} discarded`),
      ),
      h.section.attr("data-test", "fonts").class("flex flex-col gap-1").children(h.p.attr("data-test", "german").children(german), h.p.children(foreign.join(" "))),
    ),
})

const scheme = window.matchMedia("(prefers-color-scheme: dark)")
const follow = () => document.documentElement.classList.toggle("dark", scheme.matches)
follow()
scheme.addEventListener("change", follow)

const unassigned = [0x2fffe, 0x3fffe, 0x378, 0x379]

const codePoint = (code: number) => `U+${code.toString(16).toUpperCase().padStart(4, "0")}`

const sameInk = (a: Uint8ClampedArray, b: Uint8ClampedArray) => a.length === b.length && a.every((value, index) => value === b[index])

const inkOf = (family: string) => {
  const canvas = document.createElement("canvas")
  canvas.width = 48
  canvas.height = 48
  const context = canvas.getContext("2d", { willReadFrequently: true })
  if (context === null) throw new Error("The scene has no 2D canvas.")
  context.font = `16px ${family}`
  return (text: string) => {
    context.clearRect(0, 0, 48, 48)
    context.fillText(text, 4, 24)
    return context.getImageData(0, 0, 48, 48).data
  }
}

const missingGlyphs = (family: string) => {
  const ink = inkOf(family)
  const candidates = unassigned.map((code) => ({ code, ink: ink(String.fromCodePoint(code)) }))
  const reference = candidates.find((candidate) => candidates.some((other) => other !== candidate && sameInk(other.ink, candidate.ink)))
  if (reference === undefined) return { reference: null, missing: [] }
  const missing = foreign.flatMap((sample) => [...sample]).filter((character) => sameInk(ink(character), reference.ink))
  return { reference: codePoint(reference.code), missing }
}

const withoutGeist = (stack: string) =>
  stack
    .split(",")
    .map((family) => family.trim())
    .filter((family) => family.replace(/["']/g, "") !== "Geist")
    .join(", ")

const textWidth = (element: Element) => {
  const range = document.createRange()
  range.selectNodeContents(element)
  return range.getBoundingClientRect().width
}

const probeWidth = (text: string, style: CSSStyleDeclaration, fontFamily: string) => {
  const probe = document.createElement("span")
  probe.textContent = text
  Object.assign(probe.style, { position: "absolute", whiteSpace: "pre", fontSize: style.fontSize, fontWeight: style.fontWeight, fontStyle: style.fontStyle, letterSpacing: style.letterSpacing, fontFamily })
  document.body.append(probe)
  const width = probe.getBoundingClientRect().width
  probe.remove()
  return width
}

const paintedIn = (width: number, geist: number, fallback: number) => {
  const toGeist = Math.abs(width - geist)
  const toFallback = Math.abs(width - fallback)
  if (Math.abs(geist - fallback) < 0.05 || Math.min(toGeist, toFallback) > 0.5 || toGeist === toFallback) return "unclear"
  return toGeist < toFallback ? "Geist" : "fallback"
}

const painted = (selector: string) => {
  const element = document.querySelector(selector)
  if (element === null) return { selector, painted: "absent" }
  const style = getComputedStyle(element)
  const text = element.textContent ?? ""
  const width = textWidth(element)
  const geist = probeWidth(text, style, "Geist")
  const fallback = probeWidth(text, style, withoutGeist(style.fontFamily))
  return { text, width, geist, fallback, painted: paintedIn(width, geist, fallback) }
}

const transition = (element: Element | null) => {
  if (element === null) return null
  const style = getComputedStyle(element)
  return { property: style.transitionProperty, duration: style.transitionDuration, timing: style.transitionTimingFunction, background: style.backgroundColor }
}

const mounted = () => until(() => document.querySelector('[data-test="german"]'))

installHook({
  overrides: async () => {
    await mounted()
    for (const motion of document.getAnimations()) motion.finish()
    const read = (selector: string) => transition(document.querySelector(selector))
    const container = document.querySelector('[data-slot="sidebar-container"]')
    return {
      recipe: read("#recipe"),
      tokens: read("#button-tokens"),
      still: read("#still"),
      tinted: read("#tinted"),
      sidebar: container === null ? null : { ...transition(container), width: getComputedStyle(container).width },
    }
  },
  fonts: async () => {
    await mounted()
    await document.fonts.ready
    const faces = [...document.fonts].filter((face) => face.family.replace(/["']/g, "") === "Geist").map((face) => face.status)
    const labels = ['[data-test="chip"]', "#level", '#writes [data-slot="select-value"]', '[data-test="german"]'].map(painted)
    return { faces, labels, ...missingGlyphs(getComputedStyle(document.body).fontFamily) }
  },
})

void mounted().then(() => report("ready", { path: window.location.pathname }))

const target = document.getElementById("app")
if (target !== null) BrowserHost.mount(Scene, Effect.succeed({}), target).pipe(Layer.launch, Effect.runFork)
