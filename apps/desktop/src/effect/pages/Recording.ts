import { Schema, Stream } from "effect";
import { Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Site } from "../access/contract.ts";
import { accountCopy } from "../account-copy.ts";
import { known as knowns } from "../accounts.ts";
import { HistoryIcon } from "../icons.ts";
import { siteIn } from "../integration-state.ts";
import { Logo } from "../logo.ts";
import { panel, texts } from "../panel.ts";
import { DeleteQuestion } from "../recording-delete.ts";
import { rereadRecordings, RecordingsRead } from "../recording-reads.ts";
import { linesOf, recordingCopy, resultText } from "../recordings.ts";
import { AppRoute } from "../routes.ts";
import { buttonVariants } from "../ui/button.ts";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.ts";
import { Icon } from "../ui/icon.ts";
import { waitingOrFailure } from "./lines.ts";

const RecordingMessage = UiSchema.TaggedEnum({
  Read: { read: RecordingsRead },
  Failed: { failure: Schema.NullOr(Schema.String) },
  SawSite: { site: Schema.NullOr(Site) },
  Deleted: {},
  Dismissed: {},
});

const RecordingEvents = UiSchema.TaggedEnum({
  Named: { holder: Schema.NullOr(Schema.String), label: Schema.NullOr(Schema.String), ended: Schema.Boolean },
  Deleted: {},
  Dismissed: {},
});

const Model = Schema.Struct({ read: Schema.NullOr(RecordingsRead), failure: Schema.NullOr(Schema.String), site: Schema.NullOr(Site) });

const shownIn = ({ read }: typeof Model.Type, recording: string) => read?.recordings.find(({ id }) => id === recording) ?? null;

export const Recording = Html.component({
  name: "Recording",
  props: Schema.Struct({ account: Schema.String, recording: Schema.String, waiting: Schema.NullOr(Schema.String), asking: Schema.Boolean }),
  model: Model,
  message: RecordingMessage,
  events: RecordingEvents,
}).make({
  init: () => ({ read: null, failure: null, site: null }),
  update: ($, message) => {
    const show = (change: Partial<typeof Model.Type>) => {
      const next = { ...$.model, ...change };
      const shown = shownIn(next, $.props.recording);
      return $.evolve(change).emit(RecordingEvents.Named({ holder: next.site?.label ?? null, label: shown?.task ?? null, ended: shown !== null && shown.ended !== null && next.site !== null }));
    };
    return RecordingMessage.match(message, {
      Read: ({ read }) => show({ read, failure: null }),
      Failed: ({ failure }) => $.evolve({ failure }),
      SawSite: ({ site }) => show({ site: site ?? $.model.site }),
      Deleted: () => $.emit(RecordingEvents.Deleted()),
      Dismissed: () => $.emit(RecordingEvents.Dismissed()),
    });
  },
  subscriptions: ({ props: { account } }) => [
    Subscription.make(
      `recordings ${account}`,
      Stream.map(rereadRecordings(account), (read) => ("failure" in read ? RecordingMessage.Failed({ failure: read.failure }) : RecordingMessage.Read({ read: read.answer }))),
    ),
    Subscription.make(
      `site ${account}`,
      Stream.map(knowns, (known) => {
        const held = known.accounts?.find(({ selector }) => selector === account);
        const site = held === undefined ? null : siteIn(known, held.integration);
        return RecordingMessage.SawSite({ site: site === null ? null : { label: site.label, logo: site.logo } });
      }),
    ),
  ],
  view: (h, model) => {
    const { account, recording, waiting, asking } = h.props;
    const { read, failure, site } = model;
    const shown = shownIn(model, recording);
    const unread = read?.unread ?? null;
    const now = Date.now();
    return h.div.class("contents").children(
      read === null || shown !== null || unread !== null
        ? null
        : Empty(h, { class: "max-md:px-0" }).children(
            EmptyHeader(h).children(EmptyMedia(h, { variant: "icon" }).children(Icon(h, HistoryIcon)), EmptyTitle(h).children(recordingCopy.gone)),
            h.a.class(buttonVariants({ variant: "outline", size: "sm" })).attr("href", AppRoute.Account.href({ params: { selector: account } })).children(recordingCopy.back(site?.label ?? accountCopy.title)),
          ),
      shown === null
        ? null
        : h.div.key("head").class("flex gap-3").children(
            h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(site === null ? null : Logo(h, site.logo, { class: "size-5" })),
            texts(h).children(
              h.p.class("text-sm leading-5 font-medium text-pretty wrap-anywhere").children(shown.task),
              h.p.class("text-sm leading-5").children(resultText(shown, now)),
              shown.reason === null ? null : h.p.class("text-muted-foreground text-sm leading-5 text-pretty wrap-anywhere").children(shown.reason),
            ),
          ),
      shown === null
        ? null
        : panel(h).key("steps").children(
            h.ul.class("flex flex-col gap-1 px-4 py-3 text-sm leading-5").children(
              ...linesOf(shown, now).map(({ key, time, text, end }) =>
                h.li.key(key).class("flex gap-3").children(h.span.class("text-muted-foreground w-10 shrink-0 tabular-nums").children(time), h.span.class("min-w-0 grow text-pretty wrap-anywhere").children(text), end === null ? null : h.span.class("text-muted-foreground shrink-0").children(end)),
              ),
            ),
          ),
      unread === null ? null : h.p.attr("role", "status").class("text-muted-foreground text-sm leading-5 text-pretty").children(recordingCopy.unread[unread]),
      waitingOrFailure(h, { loaded: read !== null, waiting, failure }),
      shown === null || shown.ended === null || site === null
        ? null
        : DeleteQuestion(h, { key: "delete", props: { open: asking, waits: waiting !== null, recorded: shown, others: (read?.recordings.length ?? 1) - 1, site }, onEmit: { Deleted: () => RecordingMessage.Deleted(), Dismissed: () => RecordingMessage.Dismissed() } }),
    );
  },
});
