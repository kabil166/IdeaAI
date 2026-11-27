// Studio: content board (Idea → Published), script editor, upload kit, teleprompter.
// Render functions take a ctx from app.js and return DOM nodes.

export const STAGES = [
  ["idea", "💡 Idea"], ["script", "✍ Script"], ["shoot", "🎥 Shoot"], ["edit", "✂ Edit"], ["published", "✅ Published"],
];
const FORMATS = [["short30", "30s Short"], ["short60", "60s Short"], ["long", "Long video (8–10 min)"]];
const TONES = [["satire", "Funny / satire"], ["serious", "Serious"], ["explainer", "Explainer"]];

/** Script object {hook?, beats:[{time, say, onscreen, broll}], cta?} -> editable text. */
export function scriptToText(script) {
  if (!script) return "";
  const out = [];
  if (script.hook) out.push(`[HOOK] ${script.hook}`);
  for (const b of script.beats || []) {
    out.push(`[${b.time || "…"}] ${b.say}`);
    if (b.onscreen) out.push(`   ↳ On screen: ${b.onscreen}`);
    if (b.broll) out.push(`   ↳ B-roll: ${b.broll}`);
  }
  if (script.cta) out.push(`[CTA] ${script.cta}`);
  return out.join("\n");
}

/** Only the spoken lines, without [labels] or ↳ notes (for the teleprompter). */
export function spokenText(text) {
  return String(text || "").split("\n")
    .filter((l) => !/^\s*↳/.test(l))
    .map((l) => l.replace(/^\s*\[[^\]]*\]\s*/, "").trim())
    .filter(Boolean)
    .join("\n\n");
}

export function newBoardItem(fields) {
  const now = new Date().toISOString();
  return {
    id: `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    storyId: null, title: "Untitled video", stage: "idea", createdAt: now, updatedAt: now,
    story: null, brief: null, briefLang: "", scriptText: "", kit: null, notes: "",
    ...fields,
  };
}

/* ------------------------------------------------------------------ board */
function boardColumns(ctx) {
  const { el, board, selectedId } = ctx;
  return el("div", { class: "board" }, STAGES.map(([stage, label], si) => {
    const items = board.filter((b) => b.stage === stage);
    return el("section", { class: "board-col" },
      el("header", null, el("span", null, label), el("span", { class: "count" }, String(items.length))),
      items.map((b) => el("div", { class: `bitem${b.id === selectedId ? " active" : ""}` },
        el("button", { class: "bitem-main", type: "button", onclick: () => ctx.select(b.id) },
          b.story && b.story.safety && el("span", { class: `dot ${b.story.safety.level}`, title: "Safety level" }),
          el("span", { dir: "auto" }, b.title)),
        el("div", { class: "bitem-move" },
          si > 0 && el("button", { type: "button", "aria-label": "Move left", onclick: () => ctx.move(b.id, -1) }, "◀"),
          si < STAGES.length - 1 && el("button", { type: "button", "aria-label": "Move right", onclick: () => ctx.move(b.id, 1) }, "▶")))),
      !items.length && el("p", { class: "muted small" }, "Empty"));
  }));
}

/* ------------------------------------------------------------------ kit */
function copyRow(ctx, label, text) {
  const { el } = ctx;
  if (!text) return null;
  return el("div", { class: "kit-row" },
    el("div", null, el("span", { class: "idea-label" }, label), el("p", { dir: "auto" }, text)),
    el("button", { class: "copy", type: "button", onclick: (e) => ctx.copyText(text, e.currentTarget) }, "Copy"));
}

function kitPanel(ctx, item) {
  const { el } = ctx;
  const k = item.kit;
  const b = item.brief;
  if (!k && !b) return null;
  const titles = (k && k.titles) || (b && b.titles) || [];
  const tags = (k && k.hashtags) || (b && b.hashtags) || [];
  return el("section", { class: "panel" },
    el("h3", null, "Upload kit"),
    el("p", { class: "panel-sub" }, k ? "Written by AI for this video. Edit before posting." : "From the shared brief. Write with AI for a full kit."),
    titles.map((t, i) => copyRow(ctx, `Title ${i + 1}`, t)),
    k && k.hooks.map((t, i) => copyRow(ctx, `Alt hook ${i + 1}`, t)),
    k && copyRow(ctx, "Description", k.description),
    copyRow(ctx, "Hashtags", tags.join(" ")),
    k && copyRow(ctx, "Tags", k.tags.join(", ")),
    k && copyRow(ctx, "Pinned comment", k.pinned_comment),
    k && k.thumbnail_text.length > 0 && copyRow(ctx, "Thumbnail text", k.thumbnail_text.join("  ·  ")),
    k && el("details", { class: "more" }, el("summary", null, "Repurpose for other platforms"),
      copyRow(ctx, "Instagram caption", k.repurpose.instagram_caption),
      copyRow(ctx, "X thread", k.repurpose.x_thread.map((t, i) => `${i + 1}/ ${t}`).join("\n\n")),
      copyRow(ctx, "YouTube community post", k.repurpose.community_post),
      copyRow(ctx, "WhatsApp channel", k.repurpose.whatsapp)));
}

/* ------------------------------------------------------------------ editor */
function editor(ctx, item) {
  const { el, icon } = ctx;
  const st = item.story;
  const pending = ctx.pending[item.id];
  const textarea = el("textarea", { class: "script-box", rows: "18", dir: "auto", spellcheck: "true",
    placeholder: "Write your script here, or use the shared script / Write with AI.",
    oninput: (e) => ctx.update(item.id, { scriptText: e.target.value }, false) });
  textarea.value = item.scriptText || "";

  const sel = (name, options, value) => el("select", { name, "aria-label": name },
    options.map(([v, l]) => el("option", { value: v, selected: v === value }, l)));
  const fmtSel = sel("format", FORMATS, ctx.opts.format);
  const toneSel = sel("tone", TONES, ctx.opts.tone);
  const langSel = sel("language", Object.entries(ctx.langs), ctx.opts.lang);
  const generate = () => ctx.generate(item, { format: fmtSel.value, tone: toneSel.value, lang: langSel.value });

  const scriptPanel = el("section", { class: "panel" },
    el("div", { class: "editor-head" },
      el("input", { class: "input title-input", value: item.title, dir: "auto", "aria-label": "Video title",
        onchange: (e) => ctx.update(item.id, { title: e.target.value.trim() || "Untitled video" }) }),
      el("select", { "aria-label": "Stage", onchange: (e) => ctx.update(item.id, { stage: e.target.value }) },
        STAGES.map(([v, l]) => el("option", { value: v, selected: v === item.stage }, l)))),
    el("div", { class: "toolbar" },
      el("button", { class: "btn primary", type: "button", onclick: () => ctx.teleprompter(textarea.value) }, icon("play", 16), "Teleprompter"),
      el("button", { class: "btn", type: "button", onclick: (e) => ctx.copyText(textarea.value, e.currentTarget) }, "Copy script"),
      item.brief && el("button", { class: "btn", type: "button",
        onclick: () => ctx.update(item.id, { scriptText: scriptToText(item.brief.script) }) }, "Use shared script"),
      el("button", { class: "btn ghost", type: "button", onclick: () => ctx.remove(item.id) }, "Delete")),
    textarea,
    el("div", { class: "gen" },
      el("h3", null, "✨ Write with AI"),
      ctx.workerReady
        ? el("div", { class: "toolbar" }, fmtSel, toneSel, langSel,
          el("button", { class: "btn primary", type: "button", disabled: pending === "loading", onclick: generate },
            pending === "loading" ? "Writing…" : item.kit ? "Rewrite" : "Write script + kit"))
        : el("p", { class: "muted small" }, "AI script writing needs the Ideas Worker (see worker/README.md). You can still use the shared script and edit it here."),
      pending && pending !== "loading" && el("p", { class: "error" }, pending),
      item.kit && el("p", { class: "muted small" }, "Writing again replaces the script text above.")));

  const storyPanel = st && el("section", { class: "panel" },
    el("h3", null, "Story"),
    el("p", { class: "sugg-story", dir: "auto" }, st.headline),
    st.safety && ctx.safetyCard(st.safety, st.facts, st.unconfirmed, true),
    st.links && st.links.length > 0 && el("ul", { class: "src-list" }, st.links.map((l) => el("li", null,
      el("span", { class: "src-name" }, l.source), " · ",
      ctx.safeUrl(l.url) ? el("a", { href: ctx.safeUrl(l.url), target: "_blank", rel: "noopener noreferrer", dir: "auto" }, l.title) : l.title))));

  return el("div", { class: "studio-grid" }, scriptPanel, el("div", { class: "studio-side" }, storyPanel, kitPanel(ctx, item)));
}

export function renderStudio(ctx) {
  const { el } = ctx;
  const nodes = [el("div", { class: "section-head" },
    el("div", null, el("h2", null, "Content board"),
      el("p", null, "Every video from idea to published. Add stories with ✍ Create video, or ideas from Next videos.")),
    el("button", { class: "btn", type: "button", onclick: ctx.addBlank }, "+ New idea"))];
  if (!ctx.board.length) {
    nodes.push(el("div", { class: "empty" }, el("strong", null, "Your board is empty"),
      "Open a story and press ✍ Create video. Your script, facts and upload kit live here.",
      el("div", null, el("button", { class: "btn primary", type: "button", onclick: () => ctx.go("stories") }, "Browse stories"))));
    return nodes;
  }
  nodes.push(boardColumns(ctx));
  const item = ctx.board.find((b) => b.id === ctx.selectedId);
  nodes.push(item ? editor(ctx, item) : el("p", { class: "muted" }, "Select a card to open its script."));
  return nodes;
}

/* ------------------------------------------------------------------ teleprompter */
export function openTeleprompter(el, text) {
  const body = spokenText(text) || "Your script is empty.";
  let speed = 40;       // px per second
  let size = 40;
  let playing = false;
  let mirror = false;
  let last = 0;
  let raf = 0;

  const scroller = el("div", { class: "tp-scroll" }, el("div", { class: "tp-pad" }), el("div", { class: "tp-text", dir: "auto" }, body), el("div", { class: "tp-pad" }));
  const playBtn = el("button", { class: "btn primary", type: "button" }, "▶ Start");
  const speedIn = el("input", { type: "range", min: "10", max: "160", value: String(speed), "aria-label": "Speed" });
  const overlay = el("div", { class: "tp", role: "dialog", "aria-label": "Teleprompter" },
    scroller,
    el("div", { class: "tp-guide", "aria-hidden": "true" }),
    el("div", { class: "tp-bar" },
      playBtn,
      el("label", null, "Speed ", speedIn),
      el("button", { class: "btn", type: "button", onclick: () => setSize(size - 4) }, "A−"),
      el("button", { class: "btn", type: "button", onclick: () => setSize(size + 4) }, "A+"),
      el("button", { class: "btn", type: "button", onclick: () => { mirror = !mirror; scroller.classList.toggle("mirror", mirror); } }, "Mirror"),
      el("button", { class: "btn", type: "button", onclick: () => { scroller.scrollTop = 0; } }, "⟲ Top"),
      el("button", { class: "btn ghost", type: "button", onclick: close }, "✕ Close")));

  function setSize(v) { size = Math.max(20, Math.min(96, v)); scroller.style.fontSize = `${size}px`; }
  function frame(t) {
    if (!playing) return;
    if (last) scroller.scrollTop += (speed * (t - last)) / 1000;
    last = t;
    raf = requestAnimationFrame(frame);
  }
  function toggle() {
    playing = !playing;
    playBtn.textContent = playing ? "❚❚ Pause" : "▶ Start";
    last = 0;
    if (playing) raf = requestAnimationFrame(frame); else cancelAnimationFrame(raf);
  }
  function onKey(e) {
    if (e.key === "Escape") close();
    else if (e.key === " ") { e.preventDefault(); toggle(); }
    else if (e.key === "ArrowUp") { speed = Math.min(160, speed + 10); speedIn.value = String(speed); }
    else if (e.key === "ArrowDown") { speed = Math.max(10, speed - 10); speedIn.value = String(speed); }
  }
  function close() {
    playing = false;
    cancelAnimationFrame(raf);
    document.removeEventListener("keydown", onKey);
    overlay.remove();
    document.body.classList.remove("no-scroll");
  }
  playBtn.addEventListener("click", toggle);
  speedIn.addEventListener("input", () => { speed = Number(speedIn.value); });
  document.addEventListener("keydown", onKey);
  setSize(size);
  document.body.append(overlay);
  document.body.classList.add("no-scroll");
  return { overlay, close, toggle };
}
