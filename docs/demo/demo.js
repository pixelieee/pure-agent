// The demo page's controls around the player. The button's words come from its data-* attributes, so each
// language's page carries its own.
import { play } from "./player.js";

const root = document.querySelector(".player");
const data = await (await fetch(root.dataset.src)).json();
const button = root.querySelector("[data-toggle]");
const bar = root.querySelector("input[type=range]");
const clock = root.querySelector("output");
const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

const player = play(root, data, {
  onTime(t, d) {
    bar.value = String(t);
    clock.value = `${mmss(t)} / ${mmss(d)}`;
  },
});
bar.max = String(data.duration);
bar.step = "0.1";
bar.addEventListener("input", () => player.seek(Number(bar.value)));
button.addEventListener("click", () => player.toggle());
const label = () => (button.textContent = button.dataset[root.dataset.state === "playing" ? "pause" : root.dataset.state === "ended" ? "replay" : "play"]);
new MutationObserver(label).observe(root, { attributes: true, attributeFilter: ["data-state"] });

// #t=29 opens the session paused at 0:29. Without it the session plays once the terminal is in view, or shows
// its end when the reader prefers less motion.
const hashTime = () => /^#t=(\d+(?:\.\d+)?)$/.exec(location.hash)?.[1];
addEventListener("hashchange", () => hashTime() && (player.pause(), player.seek(Number(hashTime()))));
if (hashTime()) player.seek(Number(hashTime()));
else if (matchMedia("(prefers-reduced-motion: reduce)").matches) player.seek(data.duration);
else {
  player.seek(0);
  const io = new IntersectionObserver(
    ([e]) => {
      if (e.isIntersecting) player.start(), io.disconnect();
    },
    { threshold: 0.5 },
  );
  io.observe(root);
}
label();
