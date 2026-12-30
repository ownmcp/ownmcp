import { openSurface } from "../state.ts";
import { lineOf } from "./line.ts";

const line = document.querySelector<HTMLParagraphElement>("#line");
const grant = document.querySelector<HTMLButtonElement>("#grant");

const surface = await openSurface(chrome, (state) => {
  if (line !== null) line.textContent = lineOf(state);
  if (grant !== null) grant.disabled = state.tab === undefined || state.tab.isReleased;
});

grant?.addEventListener("click", () => surface.grant());
