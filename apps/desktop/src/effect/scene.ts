import { Effect, Layer, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import "./app.css"
import { Button } from "./ui/button.ts"
import { Checkbox } from "./ui/checkbox.ts"
import { DropdownMenu } from "./ui/dropdown-menu.ts"
import { ScrollArea } from "./ui/scroll-area.ts"
import { Select } from "./ui/select.ts"

const access = [
  { value: "allowed", label: "Allowed" },
  { value: "blocked", label: "Not allowed" },
] as const

const levels = [
  { value: "none", label: "No access" },
  { value: "read", label: "Read only" },
  { value: "readWrite", label: "Read and write" },
] as const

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
  }),
  message: SceneMessage,
}).make({
  init: () => ({ checked: false, selectOpen: false, writes: "allowed" as const, mixedOpen: false, mixed: null, menuOpen: false, level: "read" as const }),
  update: {
    Toggled: ($, { checked }) => $.evolve({ checked }),
    ChangedSelect: ($, { open }) => $.evolve({ selectOpen: open }),
    PickedAccess: ($, { value }) => $.evolve({ writes: value, selectOpen: false }),
    ChangedMixedSelect: ($, { open }) => $.evolve({ mixedOpen: open }),
    PickedMixedAccess: ($, { value }) => $.evolve({ mixed: value, mixedOpen: false }),
    ChangedMenu: ($, { open }) => $.evolve({ menuOpen: open }),
    PickedLevel: ($, { value }) => $.evolve({ level: value, menuOpen: false }),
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
    ),
})

const scheme = window.matchMedia("(prefers-color-scheme: dark)")
const follow = () => document.documentElement.classList.toggle("dark", scheme.matches)
follow()
scheme.addEventListener("change", follow)

const target = document.getElementById("app")
if (target !== null) BrowserHost.mount(Scene, Effect.succeed({}), target).pipe(Layer.launch, Effect.runFork)
