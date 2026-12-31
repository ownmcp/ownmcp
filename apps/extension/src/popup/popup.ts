import { openSurface } from "../state.ts";
import { lineOf } from "./line.ts";

const line = document.querySelector<HTMLParagraphElement>("#line");
const [grant, start, stop] = ["#grant", "#start", "#stop"].map((id) => document.querySelector<HTMLButtonElement>(id));

const surface = await openSurface(chrome, (state) => {
  const isRecording = state.recording !== null && state.recording.state !== "ended";
  if (line !== null) line.textContent = lineOf(state);
  if (grant) grant.disabled = state.tab === undefined || state.tab.isReleased;
  if (start) start.disabled = state.connection !== "ready" || state.tab?.isReleased !== true || isRecording;
  if (stop) stop.disabled = !isRecording;
});

grant?.addEventListener("click", () => surface.grant());
start?.addEventListener("click", surface.startRecording);
stop?.addEventListener("click", surface.stopRecording);
