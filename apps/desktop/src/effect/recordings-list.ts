import { Schema, Stream } from "effect";
import { Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { failureLine, stoppedText } from "./pages/lines.ts";
import { panel, row, texts } from "./panel.ts";
import { rereadRecordings, RecordingsRead } from "./recording-reads.ts";
import { recordingCopy, rowText, shownRows } from "./recordings.ts";
import { AppRoute } from "./routes.ts";
import { Button } from "./ui/button.ts";
import { Icon } from "./ui/icon.ts";
import { ChevronRightIcon } from "./ui/icons.ts";

const RecordingsMessage = UiSchema.TaggedEnum({
  Read: { read: RecordingsRead },
  Failed: { failure: Schema.NullOr(Schema.String) },
  Toggled: {},
});

export const Recordings = Html.component({
  name: "Recordings",
  props: Schema.Struct({ account: Schema.String }),
  model: Schema.Struct({ read: Schema.NullOr(RecordingsRead), failure: Schema.NullOr(Schema.String), all: Schema.Boolean }),
  message: RecordingsMessage,
}).make({
  init: () => ({ read: null, failure: null, all: false }),
  update: ($, message) =>
    RecordingsMessage.match(message, {
      Read: ({ read }) => $.evolve({ read, failure: null }),
      Failed: ({ failure }) => $.evolve({ failure: failure === stoppedText ? null : failure }),
      Toggled: () => $.evolve({ all: !$.model.all }),
    }),
  subscriptions: ({ props: { account } }) => [
    Subscription.make(
      `recordings ${account}`,
      Stream.map(rereadRecordings(account), (read) => ("failure" in read ? RecordingsMessage.Failed({ failure: read.failure }) : RecordingsMessage.Read({ read: read.answer }))),
    ),
  ],
  view: (h, { read, failure, all }) => {
    const recordings = read?.recordings ?? [];
    const unread = read?.unread ?? null;
    if (recordings.length === 0 && unread === null && failure === null) return h.div.class("contents");
    const now = Date.now();
    return h.section.attrs({ "aria-labelledby": "account-recordings", "data-part": "recordings" }).class("flex flex-col gap-2").children(
      h.h2.attr("id", "account-recordings").class("text-muted-foreground text-xs leading-4 font-medium").children(recordingCopy.list),
      recordings.length === 0
        ? null
        : panel(h).children(
            h.ul.class("divide-y").children(
              ...(all ? recordings : recordings.slice(0, shownRows)).map((recorded) => {
                const { word, rest } = rowText(recorded, now);
                return h.li.key(recorded.id).children(
                  h.a.class("flex min-h-14 items-center gap-3 px-4 py-2").attr("href", AppRoute.Recording.href({ params: { selector: h.props.account, recording: recorded.id } })).children(
                    texts(h).children(h.p.class("truncate text-sm leading-5 font-medium").children(h.bdi.children(recorded.task)), h.p.class("text-muted-foreground truncate text-xs leading-4").children(h.span.class("text-foreground").children(word), rest)),
                    Icon(h, ChevronRightIcon, { class: "text-muted-foreground size-4 shrink-0" }),
                  ),
                );
              }),
            ),
            recordings.length <= shownRows
              ? null
              : row(h).key("more").class("justify-center").children(Button(h, { variant: "ghost-muted", size: "sm", onPress: RecordingsMessage.Toggled() }).attr("aria-expanded", all ? "true" : "false").children(all ? recordingCopy.fewer : recordingCopy.all(recordings.length))),
          ),
      unread === null ? null : h.p.attr("role", "status").class("text-muted-foreground text-sm leading-5 text-pretty").children(recordingCopy.unread[unread]),
      failure === null ? null : failureLine(h, failure),
    );
  },
});
