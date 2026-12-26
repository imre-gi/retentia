const $ = (selector) => document.querySelector(selector);
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const answers = [
  ["Reserve stock before payment.", "Decision"],
  ["Release the reservation after ten minutes.", "Constraint"],
  ["Verify retries after a payment timeout.", "Open task"],
];
const reasons = [
  $(".result p").textContent,
  "An abandoned payment should not keep the last item unavailable to other shoppers.",
  "Let the first request finish late. Confirm that retrying leaves one charge and one reservation.",
];
const questions = document.querySelectorAll("#questions button");
questions.forEach((button, index) => {
  button.onclick = () => {
    questions.forEach((item) =>
      item.setAttribute("aria-pressed", item === button),
    );
    $(".result h3").textContent = answers[index][0];
    $(".result p").textContent = reasons[index];
    $(".result code").textContent = answers[index][1] + " / 0" + (index + 1);
    if (!reduced.matches)
      $(".result h3").animate(
        [
          { opacity: 0, transform: "translateY(15px)", filter: "blur(5px)" },
          { opacity: 1, transform: "none", filter: "none" },
        ],
        { duration: 420, easing: "ease-out" },
      );
  };
});
let copyTimer;
$("#copy").onclick = async function () {
  const commands = $("pre code");
  try {
    await navigator.clipboard.writeText(commands.textContent);
    this.textContent = "Copied!";
  } catch {
    window.getSelection().selectAllChildren(commands);
    this.textContent = "Selected — copy manually";
  }
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => (this.textContent = "Copy"), 3000);
};

// Sweep a circular cross-section along each closed path. Matching point
// indices across the surfaces let the particles travel between shapes.
const { sin, cos, PI, hypot } = Math;
const tau = PI * 2;
const rows = 440,
  columns = 88;
const paths = [
  (t) => [sin(t) + 2 * sin(2 * t), cos(t) - 2 * cos(2 * t), -1.14 * sin(3 * t)],
  (t) => [2.65 * cos(t), 1.65 * sin(2 * t), 1.3 * sin(t)],
  (t) => [2.4 * cos(t), 2.4 * sin(t), 1.24 * sin(4 * t)],
];
function surface(path) {
  const points = new Float32Array(rows * columns * 3);
  let k = 0;
  for (let i = 0; i < rows; i++) {
    const t = (tau * i) / rows;
    const [x, y, z] = path(t);
    const [a, b, c] = path(t + 0.001);
    const dx = a - x,
      dy = b - y,
      dz = c - z;
    const horizontal = hypot(dx, dy),
      length = hypot(dx, dy, dz);
    for (let j = 0; j < columns; j++) {
      const angle = (tau * j) / columns + 2 * t;
      const r = 0.82 * cos(angle),
        s = 0.82 * sin(angle);
      points[k++] = x + (-dy * r - (dx * dz * s) / length) / horizontal;
      points[k++] = y + (dx * r - (dy * dz * s) / length) / horizontal;
      points[k++] = z + (horizontal * s) / length;
    }
  }
  return points;
}
const shapes = paths.map(surface);
const names = ["Memory loop", "Context flow", "Recall wave"];
const canvas = $("canvas"),
  ctx = canvas.getContext("2d");
const current = shapes[0].slice();
let start,
  index = 0,
  elapsed = 0,
  previous = 0,
  frame = 0,
  morph = 1;
let yaw = 0,
  pitch = 0,
  drag,
  visible = true,
  playing = !reduced.matches;
const colors = Array.from(
  { length: 32 },
  (_, i) => "rgba(15,57,255," + (0.23 + i * 0.024) + ")",
);
function draw(now) {
  frame = 0;
  const delta = Math.min(48, now - previous);
  previous = now;
  if (playing && !drag) elapsed += delta * 0.001;
  if (morph < 1) {
    morph = playing ? Math.min(1, morph + delta / 1350) : 1;
    const mix = morph * morph * (3 - 2 * morph);
    const target = shapes[index];
    for (let i = 0; i < current.length; i++)
      current[i] = start[i] + mix * (target[i] - start[i]);
  }
  const w = canvas.width,
    h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  const xRot = pitch + 0.21 * sin(elapsed * 0.52);
  const yRot = yaw + 0.36 * sin(elapsed * 0.42) + tau * morph;
  const spin = 0.28 + 0.23 * sin(elapsed * 0.32);
  const cx = cos(xRot),
    sx = sin(xRot),
    cy = cos(yRot),
    sy = sin(yRot),
    cz = cos(spin),
    sz = sin(spin);
  const scale = h / 8.35;
  for (let i = 0; i < current.length; i += 3) {
    const x = current[i],
      y = current[i + 1],
      z = current[i + 2];
    const u = x * cy + z * sy,
      v = z * cy - x * sy;
    const depth = v * cx + y * sx,
      vertical = y * cx - v * sx;
    const size = scale * (0.024 + 0.0038 * depth);
    ctx.fillStyle =
      colors[Math.max(0, Math.min(31, Math.floor(16 + depth * 6)))];
    ctx.fillRect(
      w / 2 + (u * cz - vertical * sz) * scale,
      h / 2 + (u * sz + vertical * cz + 0.23) * scale,
      size,
      size,
    );
  }
  if (playing && visible && !drag) schedule();
}
function schedule() {
  if (!frame) frame = requestAnimationFrame(draw);
}
new ResizeObserver(() => {
  const ratio = Math.min(2, devicePixelRatio);
  canvas.width = Math.round(canvas.clientWidth * ratio);
  canvas.height = Math.round(canvas.clientHeight * ratio);
  schedule();
}).observe(canvas);
new IntersectionObserver(([entry]) => {
  visible = entry.isIntersecting;
  if (visible) schedule();
}).observe(canvas);
function changeShape(step) {
  index = (index + step + shapes.length) % shapes.length;
  start = current.slice();
  morph = 0;
  $("#figure").textContent = "Fig. 0" + (index + 1) + "  /  " + names[index];
  schedule();
}
$("#prev").onclick = () => changeShape(-1);
$("#next").onclick = () => changeShape(1);
function motion(enabled) {
  playing = enabled;
  $("#motion").setAttribute(
    "aria-label",
    playing ? "Pause animation" : "Play animation",
  );
  $("#motion path").setAttribute(
    "d",
    playing ? "M6 5h4v14H6zm8 0h4v14h-4z" : "M6 3v18l15-9Z",
  );
  schedule();
}
motion(playing);
$("#motion").onclick = () => motion(!playing);
reduced.onchange = () => motion(!reduced.matches);
canvas.onpointerdown = (e) => {
  canvas.setPointerCapture(e.pointerId);
  drag = { x: e.clientX, y: e.clientY, yaw, pitch };
};
canvas.onpointermove = (e) => {
  if (!drag) return;
  yaw = drag.yaw + (e.clientX - drag.x) * 0.009;
  pitch = drag.pitch - (e.clientY - drag.y) * 0.009;
  schedule();
};
canvas.onlostpointercapture = () => {
  drag = null;
  schedule();
};

const views = document.querySelectorAll("#modes button");
views.forEach((button, index) => {
  button.onclick = () => {
    views.forEach((item) => item.setAttribute("aria-pressed", item === button));
    $("#budget").textContent =
      button.firstChild.textContent.trim() +
      " · " +
      button
        .querySelector("small")
        .textContent.replace("characters", "character budget");
    $(".meter").style.setProperty("--amount", [0.25, 0.75, 1][index]);
    document
      .querySelectorAll(".sample p")
      .forEach((line, i) => (line.hidden = i > index));
  };
});
$("#filter").oninput = function () {
  const term = this.value.trim().toLowerCase();
  let total = 0;
  document.querySelectorAll(".group").forEach((group) => {
    let hits = 0;
    group.querySelectorAll("dl > div").forEach((row) => {
      const match = [...row.children].some((el) =>
        el.textContent.toLowerCase().includes(term),
      );
      row.hidden = !match;
      if (match) hits++;
    });
    group.hidden = hits === 0;
    total += hits;
  });
  $("#count").textContent =
    total === 0
      ? "No matches. Try “search” or “task”."
      : total + (total === 1 ? " tool" : " tools");
};
const menu = $("#menu");
function setMenu(open) {
  menu.setAttribute("aria-expanded", open);
  menu.textContent = open ? "Close ×" : "Menu ☰";
}
menu.onclick = () => setMenu(menu.getAttribute("aria-expanded") !== "true");
document.addEventListener("click", (event) => {
  if (event.target !== menu) setMenu(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && menu.getAttribute("aria-expanded") === "true") {
    setMenu(false);
    menu.focus();
  }
});
