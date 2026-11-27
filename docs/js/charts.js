// Small dependency-free charts (single series). Colors come from CSS tokens:
// --series-1 (data), --grid, --axis, --text, --text-2, --surface.
// Every chart: hover/focus tooltip + a data table view. Labels use textContent only.

const SVG_NS = "http://www.w3.org/2000/svg";

function svg(tag, attrs = {}) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
}
function h(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

/** Round a max value up to a "nice" axis maximum (1/2/2.5/5 × 10^n). */
export function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

function tableView(rows, headers) {
  const det = h("details", "chart-table");
  det.append(h("summary", null, "Show data table"));
  const t = h("table");
  const tr = h("tr");
  headers.forEach((x) => tr.append(h("th", null, x)));
  t.append(tr);
  rows.forEach((r) => {
    const row = h("tr");
    r.forEach((c) => row.append(h("td", null, c)));
    t.append(row);
  });
  det.append(t);
  return det;
}

function tooltipEl() {
  const tip = h("div", "chart-tip");
  tip.hidden = true;
  return tip;
}
function showTip(tip, wrap, x, y, value, label) {
  tip.replaceChildren(h("strong", null, value), h("span", null, label));
  tip.hidden = false;
  const w = wrap.clientWidth || 600;
  tip.style.left = `${Math.min(Math.max(x, 60), w - 60)}px`;
  tip.style.top = `${y}px`;
}

/**
 * Line + soft area chart with crosshair tooltip.
 * points: [{label, value}] in order. fmt: value -> string.
 */
export function lineChart(points, { fmt = String, height = 220, name = "Value" } = {}) {
  const wrap = h("div", "chart");
  const tip = tooltipEl();
  const draw = () => {
    wrap.querySelectorAll("svg").forEach((n) => n.remove());
    const W = Math.max(280, wrap.clientWidth || 600);
    const pad = { l: 44, r: 12, t: 12, b: 26 };
    const iw = W - pad.l - pad.r;
    const ih = height - pad.t - pad.b;
    const max = niceMax(Math.max(...points.map((p) => p.value), 0));
    const x = (i) => pad.l + (points.length > 1 ? (i / (points.length - 1)) * iw : iw / 2);
    const y = (v) => pad.t + ih - (v / max) * ih;

    const root = svg("svg", { width: W, height, viewBox: `0 0 ${W} ${height}`, role: "img", "aria-label": `${name} chart` });
    for (let k = 0; k <= 4; k++) {
      const v = (max / 4) * k;
      root.append(svg("line", { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: k ? "grid" : "axis" }));
      const t = svg("text", { x: pad.l - 8, y: y(v) + 4, "text-anchor": "end", class: "tick" });
      t.textContent = fmt(v);
      root.append(t);
    }
    [0, Math.floor((points.length - 1) / 2), points.length - 1].filter((v, i, a) => a.indexOf(v) === i && points[v]).forEach((i) => {
      const t = svg("text", { x: x(i), y: height - 6, "text-anchor": i === 0 ? "start" : i === points.length - 1 ? "end" : "middle", class: "tick" });
      t.textContent = points[i].label;
      root.append(t);
    });
    if (points.length) {
      const d = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join("");
      root.append(svg("path", { d: `${d}L${x(points.length - 1)},${y(0)}L${x(0)},${y(0)}Z`, class: "area" }));
      root.append(svg("path", { d, class: "line" }));
    }
    const cross = svg("line", { y1: pad.t, y2: pad.t + ih, class: "cross", visibility: "hidden" });
    const dot = svg("circle", { r: 4, class: "dot", visibility: "hidden" });
    const hit = svg("rect", { x: pad.l, y: pad.t, width: iw, height: ih, class: "hit", tabindex: 0 });
    root.append(cross, dot, hit);

    let idx = points.length - 1;
    const show = (i) => {
      if (!points.length) return;
      idx = Math.max(0, Math.min(points.length - 1, i));
      const px = x(idx);
      const py = y(points[idx].value);
      cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.setAttribute("visibility", "visible");
      dot.setAttribute("cx", px); dot.setAttribute("cy", py); dot.setAttribute("visibility", "visible");
      showTip(tip, wrap, px, py - 12, fmt(points[idx].value), points[idx].label);
    };
    const hide = () => { cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); tip.hidden = true; };
    hit.addEventListener("pointermove", (e) => {
      const r = root.getBoundingClientRect();
      const rel = ((e.clientX - r.left) * (W / (r.width || W)) - pad.l) / iw;
      show(Math.round(rel * (points.length - 1)));
    });
    hit.addEventListener("pointerleave", hide);
    hit.addEventListener("focus", () => show(idx));
    hit.addEventListener("blur", hide);
    hit.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") { e.preventDefault(); show(idx - 1); }
      if (e.key === "ArrowRight") { e.preventDefault(); show(idx + 1); }
    });
    wrap.prepend(root);
  };
  wrap.append(tip, tableView(points.map((p) => [p.label, fmt(p.value)]), ["Date", name]));
  wrap._draw = draw;
  requestAnimationFrame(draw);
  return wrap;
}

/** Vertical columns (e.g. uploads per month) with per-column tooltip. */
export function columnChart(items, { fmt = String, height = 180, name = "Value" } = {}) {
  const wrap = h("div", "chart");
  const tip = tooltipEl();
  const draw = () => {
    wrap.querySelectorAll("svg").forEach((n) => n.remove());
    const W = Math.max(280, wrap.clientWidth || 600);
    const pad = { l: 36, r: 8, t: 12, b: 26 };
    const iw = W - pad.l - pad.r;
    const ih = height - pad.t - pad.b;
    const max = niceMax(Math.max(...items.map((p) => p.value), 0));
    const slot = iw / Math.max(1, items.length);
    const bw = Math.max(4, Math.min(28, slot - 6));
    const y = (v) => pad.t + ih - (v / max) * ih;
    const root = svg("svg", { width: W, height, viewBox: `0 0 ${W} ${height}`, role: "img", "aria-label": `${name} chart` });
    for (let k = 0; k <= 2; k++) {
      const v = (max / 2) * k;
      root.append(svg("line", { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: k ? "grid" : "axis" }));
      const t = svg("text", { x: pad.l - 6, y: y(v) + 4, "text-anchor": "end", class: "tick" });
      t.textContent = fmt(v);
      root.append(t);
    }
    items.forEach((it, i) => {
      const cx = pad.l + slot * i + slot / 2;
      const bh = Math.max(it.value ? 2 : 0, (it.value / max) * ih);
      const r = Math.min(4, bw / 2, bh);
      const top = y(0) - bh;
      // rounded top corners only (data end), square at the baseline
      const d = bh > 0
        ? `M${cx - bw / 2},${y(0)}V${top + r}Q${cx - bw / 2},${top} ${cx - bw / 2 + r},${top}H${cx + bw / 2 - r}Q${cx + bw / 2},${top} ${cx + bw / 2},${top + r}V${y(0)}Z`
        : "";
      if (d) root.append(svg("path", { d, class: "col" }));
      const hit = svg("rect", { x: pad.l + slot * i, y: pad.t, width: slot, height: ih, class: "hit", tabindex: 0 });
      const on = () => showTip(tip, wrap, cx, top - 8, fmt(it.value), it.label);
      hit.addEventListener("pointerenter", on);
      hit.addEventListener("focus", on);
      hit.addEventListener("pointerleave", () => { tip.hidden = true; });
      hit.addEventListener("blur", () => { tip.hidden = true; });
      root.append(hit);
      if (i === 0 || i === items.length - 1 || items.length <= 6 || i % 3 === 0) {
        const t = svg("text", { x: cx, y: height - 6, "text-anchor": "middle", class: "tick" });
        t.textContent = it.short || it.label;
        root.append(t);
      }
    });
    wrap.prepend(root);
  };
  wrap.append(tip, tableView(items.map((p) => [p.label, fmt(p.value)]), ["", name]));
  wrap._draw = draw;
  requestAnimationFrame(draw);
  return wrap;
}

/** Ranked horizontal bars, values directly labeled. items: [{label, value}] */
export function barList(items, { fmt = String, max } = {}) {
  const top = max || Math.max(...items.map((i) => i.value), 0) || 1;
  const list = h("ul", "bars");
  for (const it of items) {
    const li = h("li", "bar-row");
    li.tabIndex = 0;
    li.title = `${it.label}: ${fmt(it.value)}`;
    const label = h("span", "bar-label", it.label);
    label.dir = "auto";
    const track = h("span", "bar-track");
    const fill = h("span", "bar-fill");
    fill.style.width = `${Math.max(1.5, (it.value / top) * 100)}%`;
    track.append(fill);
    li.append(label, track, h("span", "bar-value", fmt(it.value)));
    list.append(li);
  }
  return list;
}

/** Re-draw all charts inside a container (call on resize). */
export function redrawCharts(root) {
  root.querySelectorAll(".chart").forEach((c) => c._draw && c._draw());
}
