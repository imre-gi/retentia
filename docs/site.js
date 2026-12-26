const $ = (selector) => document.querySelector(selector);
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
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
  (_, i) => `hsla(${270 - i * 2.9},100%,${56 + i * 0.8}%,${0.28 + i * 0.022})`,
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

const sessions = [
  {
    topic: "basket → checkout",
    question: "Can I retry a timed-out basket payment?",
    answer:
      "Check the payment status first. The original charge may have succeeded. Test a late response and verify a single charge.",
    missing:
      "I need the payment provider’s timeout behavior and the team’s retry policy before I can suggest a safe retry.",
    notes: [
      "Design review · Check status before retrying. Hold the item for ten minutes, then release the reservation.",
      "Test log · The client timed out at 30 s. The payment succeeded at 32 s. An immediate retry charged twice.",
      "Regression test · Delay the first response past the timeout. Expect one charge and one reservation.",
    ],
  },
  {
    topic: "v1 → API",
    question: "Can we remove the old API route today?",
    answer:
      "Keep v1 for the mobile client. Check the last seven days of traffic before removing it. Yesterday’s log still shows v1 requests.",
    missing:
      "Which clients still use v1? I need the deprecation agreement and recent traffic logs.",
    notes: [
      "Migration plan · Remove v1 after seven consecutive days with no requests.",
      "Access summary · The previous mobile release still called v1 yesterday, after the web app switched to v2.",
      "Release checklist · Repeat the traffic check after the mobile update rolls out.",
    ],
  },
  {
    topic: "CI → runtime",
    question: "The build broke again. What fixed it last time?",
    answer:
      "Compare the Node version with the native module build. Last time a clean install under the current runtime fixed it. Check the cache key too.",
    missing:
      "Please share the earlier failure log, runtime versions and the fix you tried.",
    notes: [
      "Build notes · Key the dependency cache by Node version as well as the lockfile.",
      "Build log · A native module compiled under Node 20 failed to load under Node 22. A clean install passed.",
      "CI check · Run with a warm cache after changing Node versions and verify the native module loads.",
    ],
  },
];
const stream = $("#stream"),
  brush = stream.getContext("2d");
let enabled = true,
  active = 0,
  paused = reduced.matches,
  inView = false,
  clock = 0,
  stamp = 0,
  raf = 0;
const selectors = document.querySelectorAll(".deck .cases button");
const records = document.querySelectorAll("#records button");
function reveal(el) {
  if (!paused && !reduced.matches)
    el.animate(
      [
        { opacity: 0.18, transform: "translateY(12px)", filter: "blur(6px)" },
        { opacity: 1, transform: "none", filter: "none" },
      ],
      { duration: 480, easing: "ease-out" },
    );
}
function inspect(n) {
  records.forEach((b, i) => b.setAttribute("aria-pressed", i === n));
  $("#source").textContent = sessions[active].notes[n];
  reveal($("#source"));
}
function updateHandoff() {
  const item = sessions[active];
  selectors.forEach((b, i) => b.setAttribute("aria-pressed", i === active));
  $("#bridge").setAttribute("aria-checked", enabled);
  $("#bridge span").textContent = enabled ? "ON" : "OFF";
  $("#demo").classList.toggle("offline", !enabled);
  $("#topic").textContent = enabled ? item.topic : "Disconnected";
  $("#prompt").textContent = item.question;
  $("#found").textContent = enabled
    ? "Claude Code / 3 records recalled"
    : "Claude Code / No shared records";
  $("#reply").textContent = enabled ? item.answer : item.missing;
  $("#records").hidden = !enabled;
  inspect(0);
  reveal($(".handoff"));
  clock = 0;
  requestStream();
}
selectors.forEach(
  (b, i) =>
    (b.onclick = () => {
      active = i;
      updateHandoff();
    }),
);
records.forEach((b, i) => (b.onclick = () => inspect(i)));
$("#bridge").onclick = () => {
  enabled = !enabled;
  updateHandoff();
};
function setPaused(value) {
  paused = value;
  $("#freeze").textContent = paused ? "▷ Play" : "Ⅱ Pause";
  requestStream();
}
$("#freeze").onclick = () => setPaused(!paused);
$("#restart").onclick = () => {
  setPaused(false);
  updateHandoff();
};
reduced.addEventListener("change", () => setPaused(reduced.matches));
function requestStream() {
  if (!raf) raf = requestAnimationFrame(renderStream);
}
// Project helical strands around a shared axis. Each packet converges on
// the local store, then diverges toward the next session.
function renderStream(now) {
  raf = 0;
  if (!inView && stream.width === stream.clientWidth) return;
  if (!paused) clock += Math.min(50, now - stamp) / 1000;
  stamp = now;
  const w = stream.clientWidth,
    h = stream.clientHeight,
    mid = h / 2;
  const ratio = Math.min(2, devicePixelRatio);
  if (
    stream.width !== Math.round(w * ratio) ||
    stream.height !== Math.round(h * ratio)
  ) {
    stream.width = Math.round(w * ratio);
    stream.height = Math.round(h * ratio);
    brush.setTransform(ratio, 0, 0, ratio, 0, 0);
  }
  brush.clearRect(0, 0, w, h);
  brush.globalCompositeOperation = "lighter";
  const time = clock,
    phase = (time % 7) / 7;
  const colors = ["#9c7aff", "#5da6ff", "#38ffda"];
  const grad = brush.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, colors[active]);
  grad.addColorStop(0.5, "#57efef");
  grad.addColorStop(1, "#ff9866");
  const label = enabled
    ? ["01 / Save records", "02 / Resolve topic", "03 / Restore context"][
        Math.min(2, Math.floor(phase * 3))
      ]
    : "No memory transfer";
  if ($("#trace").textContent !== label) {
    $("#trace").textContent = label;
    document
      .querySelectorAll(".port")
      .forEach((port, i) =>
        port.classList.toggle("lit", enabled && i === Math.floor(phase * 3)),
      );
  }
  for (let i = 0; i < 320; i++) {
    const x = ((i * 0.618 + time * 0.012) % 1) * w;
    brush.fillStyle = "rgba(170,200,255," + (0.25 + 0.21 * sin(time + i)) + ")";
    brush.fillRect(x, h * (0.5 + 0.49 * sin(i * 127)), 1.4, 1.4);
  }
  function position(u, k) {
    const radius = h * (0.035 + 0.31 * Math.pow(Math.sin(tau * u), 2));
    const theta = u * (10 + active * 2) - time * 1.35 + k * 0.09;
    return (
      mid +
      radius *
        (0.68 * sin(theta) + 0.32 * sin(theta * 1.8 + time * 0.56 + active))
    );
  }
  brush.strokeStyle = grad;
  for (let k = 0; k < 76; k++) {
    brush.beginPath();
    for (let j = 0; j <= 180; j++) {
      const u = j / 180;
      if (!enabled && u > 0.32) break;
      const x = w * (0.1 + 0.8 * u);
      brush.lineTo(x, position(u, k));
    }
    brush.globalAlpha = enabled ? 0.19 + 0.08 * cos(k) : 0.025;
    brush.lineWidth = k % 8 === 0 ? 1.6 : 0.65;
    brush.stroke();
  }
  brush.fillStyle = grad;
  for (let k = 0; k < 1150; k++) {
    const u = (k * 0.381966 + time * (0.095 + 0.031 * sin(k))) % 1;
    if (!enabled && u > 0.32) continue;
    const punch = Math.exp(-350 * (phase - u) ** 2);
    brush.globalAlpha = 0.32 + 0.64 * punch;
    const size = 1 + 2 * punch + cos(k) * 0.55;
    brush.fillRect(w * (0.1 + 0.8 * u), position(u, k % 76), size, size);
  }
  brush.translate(w / 2, mid);
  for (let k = 0; k < 32; k++) {
    const angle = (tau * k) / 32;
    brush.beginPath();
    brush.ellipse(
      0,
      0,
      h * (0.31 + 0.041 * sin(angle * 3 + time)),
      h * (0.1 + 0.05 * cos(time + angle)),
      time * 0.28 + angle,
      0,
      tau,
    );
    brush.globalAlpha = enabled ? 0.32 : 0.04;
    brush.lineWidth = 0.85;
    brush.stroke();
  }
  brush.translate(-w / 2, -mid);
  brush.globalAlpha = 1;
  if (!paused && inView) requestStream();
}
new IntersectionObserver(([entry]) => {
  inView = entry.isIntersecting;
  if (inView) requestStream();
}).observe(stream);
new ResizeObserver(requestStream).observe(stream);
setPaused(paused);
updateHandoff();

const ribbon = $("#ribbon");
for (let i = 0; i < 42; i++) {
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute(
    "d",
    `M0 ${170 + i * 3} C310 ${-100 + i * 9},360 ${690 - i * 12},600 ${220 - i * 2} S810 ${20 + i * 10},930 ${260 - i * 4}`,
  );
  path.setAttribute("opacity", 0.22 + (0.5 * i) / 42);
  ribbon.append(path);
}
