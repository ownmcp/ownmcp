const cue = `const cue = (name) => new Promise((resolve) => {
  const waiting = new EventSource("/stalled/" + name + "?as=events&begun&once");
  waiting.addEventListener("message", () => {
    waiting.close();
    resolve();
  });
});`;

const leavingMillis = 200;

export const movingButton = `<style>
@keyframes leaving { to { opacity: 0; transform: translateX(200px) } }
.leaving { animation: leaving ${leavingMillis}ms forwards }
</style>
<section><button id="save">Save</button><button>Share</button></section>
<section id="elsewhere" style="margin-top: 300px"><p>Further down</p></section><script>
${cue}
document.addEventListener("click", ({ target }) => target.closest("#save") !== null && fetch("/controls/saved", { method: "POST" }).then((response) => response.text()));
const move = async () => {
  await cue("leaves");
  const button = document.querySelector("#save");
  const next = button.cloneNode(true);
  button.className = "leaving";
  await new Promise((resolve) => setTimeout(resolve, ${leavingMillis}));
  button.remove();
  await cue("returns");
  document.querySelector("#elsewhere").append(next);
};
move();
</script>`;
