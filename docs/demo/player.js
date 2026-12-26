// Plays the frames build.mjs made from a recorded session. Each frame replaces the screen rows that changed.
// Block and box-drawing characters are drawn as shapes that fill their cell, as terminals draw them, so the
// wordmark and borders join up whatever the font and line height.
const GLYPHS = { "█": "full", "▀": "up", "▄": "lo", "▌": "lh", "▐": "rh", "│": "v", "─": "h", "╭": "tl", "╮": "tr", "╰": "bl", "╯": "br" };

export function play(root, data, { onTime } = {}) {
  const { rows, styles, lines, frames, duration } = data;
  const screen = root.querySelector(".screen");
  const rowEls = Array.from({ length: rows }, () => screen.appendChild(document.createElement("div")));
  const cursor = screen.appendChild(document.createElement("span"));
  cursor.className = "cursor";
  const html = lines.map((runs) =>
    runs
      .map(([text, s]) => {
        const t = Array.from(text, (c) => (GLYPHS[c] ? `<i class="g ${GLYPHS[c]}"></i>` : c === "&" ? "&amp;" : c === "<" ? "&lt;" : c)).join("");
        return styles[s] ? `<span style="${styles[s]}">${t}</span>` : t;
      })
      .join(""),
  );

  // Size the text so the recorded width fills the terminal box, as a terminal window of that width would.
  const fit = () => {
    screen.style.fontSize = "";
    const probe = screen.appendChild(document.createElement("span"));
    probe.textContent = "0".repeat(100);
    const ch = probe.getBoundingClientRect().width / 100;
    probe.remove();
    const room = screen.parentElement.clientWidth - parseFloat(getComputedStyle(screen.parentElement).paddingLeft) * 2;
    const size = parseFloat(getComputedStyle(screen).fontSize);
    screen.style.fontSize = `${Math.min(15, (size * room) / (ch * data.cols))}px`;
  };
  fit();
  new ResizeObserver(fit).observe(screen.parentElement);

  let next = 0; // the first frame not yet drawn
  let time = 0;
  let playing = false;
  let from = 0; // performance.now() when time was 0, while playing

  const draw = (f) => {
    const [, changed, at] = frames[f];
    for (let i = 0; i < changed.length; i += 2) rowEls[changed[i]].innerHTML = html[changed[i + 1]];
    cursor.hidden = !at;
    if (at) cursor.style.transform = `translate(${at[0]}ch, ${at[1] * 100}%)`;
  };
  const advance = (t) => {
    if (t < time) {
      for (const el of rowEls) el.textContent = "";
      next = 0;
    }
    time = t;
    while (next < frames.length && frames[next][0] <= t) draw(next++);
    onTime?.(t, duration);
  };
  const tick = (now) => {
    if (!playing) return;
    const t = (now - from) / 1000;
    advance(Math.min(t, duration));
    if (t >= duration) return pause(true);
    requestAnimationFrame(tick);
  };
  const start = () => {
    if (time >= duration) advance(0);
    playing = true;
    from = performance.now() - time * 1000;
    root.dataset.state = "playing";
    requestAnimationFrame(tick);
  };
  const pause = (ended = false) => {
    playing = false;
    root.dataset.state = ended ? "ended" : "paused";
  };
  return {
    duration,
    start,
    pause: () => pause(),
    toggle: () => (playing ? pause() : start()),
    seek: (t) => {
      advance(Math.max(0, Math.min(t, duration)));
      if (playing) from = performance.now() - time * 1000;
      else root.dataset.state = time >= duration ? "ended" : "paused";
    },
    get playing() {
      return playing;
    },
  };
}
