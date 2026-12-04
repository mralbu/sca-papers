// SCA Papers Explorer: plain JS, no build step.
// Data: data/papers.json + data/topics.json (from `just site-data`), figures lazy-loaded.
// All paper text comes from PDFs (untrusted): it only ever goes into the DOM via textContent.
"use strict";

const WORLD = 1000; // map coordinates are [0, 1] -> [0, WORLD]
const $ = (id) => document.getElementById(id);

const state = {
  papers: [],
  byId: new Map(),
  topics: new Map(),
  hiddenTopics: new Set(),
  method: "", // AI method label to show, or "" for all
  yearMin: 0,
  yearMax: 0,
  matches: null, // Set of ids matching the search, or null
  selected: null,
  hover: null,
  view: "list", // "list" | "map"
  sort: "newest",
  hitRank: null, // Map id -> search rank, or null
};
let deck;
let search;

function topicColor(index) {
  // Evenly spaced hues, alternating lightness so neighbours stay distinguishable.
  const h = (index * 360 * 0.618033) % 360;
  const l = index % 2 ? 58 : 46;
  return hslToRgb(h, 62, l);
}

function hslToRgb(h, s, l) {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

const css = (rgb) => `rgb(${rgb.join(",")})`;

// All filters, or all but one (`skip`: "topic" | "method"), which is what that
// filter's counts use: each option shows what it would give with the others applied.
function passes(p, skip) {
  return (
    (skip === "topic" || !state.hiddenTopics.has(p.topic)) &&
    (skip === "method" || !state.method || p.method === state.method) &&
    p.year >= state.yearMin &&
    p.year <= state.yearMax &&
    (!state.matches || state.matches.has(p.id))
  );
}

const visible = (p) => passes(p);

function radius(p) {
  // Point size from PageRank on the citation graph.
  return 2.5 + 2.2 * Math.sqrt(Math.max(0, p.pagerank - 0.5));
}

function render() {
  const shown = state.papers.filter(visible);
  document.body.classList.toggle("has-detail", !!state.selected);
  renderList(shown);
  renderMap(shown);
  renderResults();
  updateMethodCounts();
  updateTopicCounts();
  saveUrl();
}

function renderMap(shown) {
  if (!deck) return;
  const { ScatterplotLayer, LineLayer } = deck_gl();
  const sel = state.selected && state.byId.get(state.selected);
  const links = sel
    ? [...sel.cites.map((t) => [sel, t]), ...sel.cited.map((s) => [s, sel.id])]
        .map(([a, b]) => [typeof a === "string" ? state.byId.get(a) : a, state.byId.get(b)])
        .filter(([a, b]) => a && b)
    : [];
  const layers = [
    new ScatterplotLayer({
      id: "faded",
      data: state.papers.filter((p) => !visible(p)),
      getPosition: (p) => [p.x * WORLD, (1 - p.y) * WORLD],
      getRadius: 2,
      radiusUnits: "pixels",
      getFillColor: [128, 128, 128, 40],
    }),
    new LineLayer({
      id: "links",
      data: links,
      getSourcePosition: ([a]) => [a.x * WORLD, (1 - a.y) * WORLD],
      getTargetPosition: ([, b]) => [b.x * WORLD, (1 - b.y) * WORLD],
      getColor: ([a]) => (a.id === state.selected ? [36, 99, 199, 160] : [220, 120, 30, 160]),
      getWidth: 1.2,
    }),
    new ScatterplotLayer({
      id: "papers",
      data: shown,
      pickable: true,
      getPosition: (p) => [p.x * WORLD, (1 - p.y) * WORLD],
      getRadius: radius,
      radiusUnits: "pixels",
      getFillColor: (p) => [...state.topics.get(p.topic).rgb, p.outlier ? 150 : 215],
      stroked: true,
      lineWidthUnits: "pixels",
      getLineWidth: 0.4,
      getLineColor: [255, 255, 255, 120],
      onHover: ({ object, x, y }) => tooltip(object, x, y),
      onClick: ({ object }) => object && select(object.id),
    }),
    // Selection marker: an accent ring with a halo so it shows on light and dark maps.
    new ScatterplotLayer({
      id: "selected",
      data: sel ? [sel, sel] : [],
      getPosition: (p) => [p.x * WORLD, (1 - p.y) * WORLD],
      getRadius: (p) => radius(p) + 6,
      radiusUnits: "pixels",
      filled: false,
      stroked: true,
      lineWidthUnits: "pixels",
      getLineWidth: (_, { index }) => (index ? 2.5 : 6),
      getLineColor: (_, { index }) => (index ? labelTheme().accent : [...labelTheme().pill.slice(0, 3), 200]),
      updateTriggers: { getLineColor: labelTheme().key },
    }),
  ];
  state.baseLayers = layers;
  state.labelKey = null;
  updateLabels(true);
}

const LABEL_FONT = "600 14px system-ui, -apple-system, Segoe UI, sans-serif";
const LABEL_GAP = 4; // px between label pills

// Pill size in pixels (text + padding + border), measured once per label.
function labelBox(t) {
  if (!t.box) {
    const ctx = (labelBox.ctx ||= document.createElement("canvas").getContext("2d"));
    ctx.font = LABEL_FONT;
    t.box = [ctx.measureText(t.short).width + 15, 23];
  }
  return t.box;
}

// Greedy placement: biggest topics first, skip any label that would overlap
// one already placed at this zoom. Zooming in spreads them out and reveals more.
function placeLabels(zoom) {
  const scale = 2 ** zoom; // world units -> pixels
  const placed = [];
  const topics = [...state.topics.values()]
    .filter((t) => !state.hiddenTopics.has(t.id))
    .sort((a, b) => b.size - a.size);
  for (const t of topics) {
    const [w, h] = labelBox(t);
    const cx = t.x * WORLD * scale, cy = (1 - t.y) * WORLD * scale;
    const r = [cx - w / 2 - LABEL_GAP, cy - h / 2 - LABEL_GAP, cx + w / 2 + LABEL_GAP, cy + h / 2 + LABEL_GAP];
    if (placed.some(({ r: q }) => r[0] < q[2] && q[0] < r[2] && r[1] < q[3] && q[1] < r[3])) continue;
    placed.push({ t, r });
  }
  return placed.map(({ t }) => t);
}

function updateLabels(force = false) {
  if (!state.baseLayers) return;
  const data = placeLabels(state.mapView?.zoom ?? state.zoom);
  const key = data.map((t) => t.id).join(",");
  if (!force && key === state.labelKey) return;
  state.labelKey = key;
  const theme = labelTheme();
  const labels = new window.deck.TextLayer({
    id: "labels",
    data,
    getPosition: (t) => [t.x * WORLD, (1 - t.y) * WORLD],
    getText: (t) => t.short,
    getSize: 14,
    getColor: theme.text,
    fontWeight: 600,
    fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif",
    characterSet: "auto",
    getTextAnchor: "middle",
    getAlignmentBaseline: "center",
    // Opaque pill with a topic-coloured border: readable over dense points.
    background: true,
    getBackgroundColor: theme.pill,
    getBorderColor: (t) => [...t.rgb, 255],
    getBorderWidth: 1.5,
    backgroundPadding: [6, 3],
    backgroundBorderRadius: 4,
    updateTriggers: { getColor: theme.key, getBackgroundColor: theme.key },
  });
  deck.setProps({ layers: [...state.baseLayers, labels] });
}

function labelTheme() {
  const dark = document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === "dark"
    : matchMedia("(prefers-color-scheme: dark)").matches;
  return dark
    ? { key: "dark", text: [235, 235, 238, 255], pill: [24, 25, 30, 225], accent: [122, 167, 255, 255] }
    : { key: "light", text: [29, 29, 31, 255], pill: [255, 255, 255, 230], accent: [36, 99, 199, 255] };
}

// Header toggle: the icon shows the current theme; clicking switches and saves the choice.
function setupTheme() {
  const btn = $("theme");
  const isDark = () => labelTheme().key === "dark";
  const sync = () => {
    btn.setAttribute("aria-checked", isDark());
    btn.title = isDark() ? "Switch to light theme" : "Switch to dark theme";
  };
  btn.addEventListener("click", () => {
    const t = isDark() ? "light" : "dark";
    document.documentElement.dataset.theme = t;
    try {
      localStorage.setItem("theme", t);
    } catch {}
    sync();
    render();
  });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", sync);
  sync();
}

function deck_gl() {
  return window.deck;
}

function tooltip(p, x, y) {
  const el = $("tooltip");
  if (!p) {
    el.hidden = true;
    return;
  }
  el.replaceChildren();
  const b = document.createElement("b");
  b.textContent = plainTex(p.title);
  const s = document.createElement("div");
  s.className = "muted";
  s.textContent = `${p.year} · ${p.authors.slice(0, 3).join(", ")}${p.authors.length > 3 ? " et al." : ""}`;
  el.append(b, s);
  const box = $("map").getBoundingClientRect(); // x, y are relative to the map
  el.style.left = `${box.left + x + 14}px`;
  el.style.top = `${box.top + y + 14}px`;
  el.hidden = false;
}

function paperItem(p, onClick) {
  const li = document.createElement("li");
  li.textContent = plainTex(p.title);
  const small = document.createElement("small");
  small.textContent = ` ${p.year} · ${p.authors[0] || p.id}`;
  li.append(small);
  li.addEventListener("click", onClick);
  return li;
}

// Inline LaTeX in marker's text ($...$, $$...$$; \$ is a literal dollar). Must
// match metadata.MATH_SPAN_RE. Math goes through KaTeX (trust off, so no links or
// HTML); everything else stays textContent.
const MATH_SPLIT = /(\$\$[\s\S]+?\$\$|(?<!\\)\$[^$\n]+?(?<!\\)\$)/;

function setTex(el, text) {
  el.replaceChildren();
  const parts = (text || "").split(MATH_SPLIT);
  parts.forEach((part, i) => {
    if (i % 2 === 0) {
      if (part) el.append(part.replaceAll("\\$", "$"));
      return;
    }
    const display = part.startsWith("$$");
    const tex = part.slice(display ? 2 : 1, display ? -2 : -1);
    const span = document.createElement("span");
    if (window.katex) {
      try {
        katex.render(tex, span, { throwOnError: false, trust: false, displayMode: false });
      } catch {
        span.textContent = tex;
      }
    } else {
      span.textContent = tex;
    }
    el.append(span);
  });
}

// For one-line places (tooltips, compact lists): drop the math markup.
function plainTex(text) {
  return (text || "")
    .split(MATH_SPLIT)
    .map((part, i) =>
      i % 2 === 0
        ? part.replaceAll("\\$", "$")
        : part.replace(/^\$+|\$+$/g, "").replace(/\\(text|mathrm|mathbf|rm)\{([^}]*)\}/g, "$2").replace(/[{}\\]/g, ""),
    )
    .join("");
}

// navigator.clipboard exists only in secure contexts (https, localhost); over plain
// http on the LAN (`just serve`) fall back to a selected textarea + execCommand.
async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to the legacy path
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

function listWords(words) {
  const w = words.map((x, i) => (i ? x : x[0].toUpperCase() + x.slice(1)));
  return w.length > 1 ? `${w.slice(0, -1).join(", ")} and ${w.at(-1)}` : w[0];
}

function select(id) {
  const p = state.byId.get(id);
  state.selected = p ? id : null;
  saveUrl();
  const panel = $("detail");
  if (!p) {
    panel.hidden = true;
    refreshSelection();
    return;
  }
  const topic = state.topics.get(p.topic);
  $("d-id").textContent = p.id + (p.series === "euro" ? " · European symposium" : "");
  $("d-year").textContent = p.year;
  $("d-topic").textContent = topic.label;
  $("d-topic").style.background = css(topic.rgb);
  setTex($("d-title"), p.title);
  $("d-authors").textContent = p.authors.join(", ") || "Authors not extracted";
  $("d-filled").hidden = !p.filled;
  $("d-filled").textContent = p.filled ? `${listWords(p.filled)} extracted by AI (not found by the rule-based parser)` : "";
  $("d-pdf").href = p.url;
  $("d-cited-n").textContent = p.cited.length;
  $("d-cites-n").textContent = p.cites.length;
  $("d-rank").textContent = `#${state.rankOf.get(p.id)}`;
  $("d-rank").title = `of ${state.papers.length} papers, by PageRank on the in-corpus citation graph`;
  const fig = $("d-figure");
  fig.hidden = !p.figure;
  if (p.figure) {
    $("d-img").src = p.figure;
    setTex($("d-caption"), p.caption);
    $("d-fig-reason").hidden = !p.figure_reason;
    $("d-fig-reason").textContent = p.figure_reason ? `Picked by AI: ${p.figure_reason}` : "";
  }
  $("d-summary-wrap").hidden = !p.summary;
  $("d-tldr").textContent = p.tldr || "";
  $("d-summary").textContent = p.summary || "";
  const kw = $("d-keywords");
  kw.replaceChildren();
  if (p.method) {
    const m = document.createElement("button");
    m.type = "button";
    m.className = "method";
    m.textContent = p.method;
    m.title = "Main approach (AI-assigned). Click to show only this method";
    m.addEventListener("click", () => setMethod(p.method));
    kw.append(m);
  }
  for (const k of p.keywords || []) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = k;
    b.title = "Search for this keyword";
    b.addEventListener("click", () => {
      $("search").value = k;
      $("search").dispatchEvent(new Event("input"));
    });
    kw.append(b);
  }
  $("d-abstract-wrap").hidden = !p.abstract;
  setTex($("d-abstract"), p.abstract);
  $("n-similar").textContent = p.similar.length;
  $("n-cited").textContent = p.cited.length;
  $("n-cites").textContent = p.cites.length;
  showRelated();
  panel.hidden = false;
  panel.querySelector(".d-body").scrollTop = 0;
  refreshSelection();
}

// Selection changes don't refilter anything: update the map and card highlight
// without rebuilding the list (which would lose its scroll position).
function refreshSelection() {
  document.body.classList.toggle("has-detail", !!state.selected);
  markSelectedCard();
  renderMap(state.papers.filter(visible));
}

const RELATED_EMPTY = {
  similar: "No similar papers.",
  cited: "Not cited by other papers in this corpus (as far as the reference matching can tell).",
  cites: "No references matched to papers in this corpus.",
};

function showRelated(tab = state.tab || "similar") {
  state.tab = tab;
  for (const b of document.querySelectorAll(".tabs button")) b.setAttribute("aria-selected", b.dataset.tab === tab);
  const p = state.byId.get(state.selected);
  if (!p) return;
  let items = p[tab].map((i) => state.byId.get(i)).filter(Boolean);
  if (tab !== "similar") items = items.sort((a, b) => b.year - a.year); // similar stays in rank order
  $("d-related").replaceChildren(...items.map(relatedCard));
  $("d-related-empty").hidden = items.length > 0;
  $("d-related-empty").textContent = RELATED_EMPTY[tab];
}

function relatedCard(q) {
  const li = document.createElement("li");
  li.tabIndex = 0;
  const t = document.createElement("span");
  t.className = "t";
  t.textContent = plainTex(q.title);
  const m = document.createElement("span");
  m.className = "m";
  const dot = document.createElement("span");
  dot.className = "dot";
  dot.style.background = css(state.topics.get(q.topic).rgb);
  const who = q.authors.length ? q.authors[0].split(" ").at(-1) + (q.authors.length > 1 ? " et al." : "") : q.id;
  m.append(dot, `${q.year} · ${who}` + (q.cited_by ? ` · cited ${q.cited_by}×` : ""));
  li.append(t, m);
  li.addEventListener("click", () => focus(q.id));
  li.addEventListener("keydown", (e) => e.key === "Enter" && focus(q.id));
  return li;
}

// "Show on map": map view, out of reading mode, zoomed in on the paper.
function showOnMap(id) {
  const p = state.byId.get(id);
  if (!p) return;
  setWide(false);
  setView("map");
  focus(id, state.zoom + 1, true);
  if (!visible(p)) {
    $("d-map").textContent = "Hidden by filters";
    setTimeout(() => ($("d-map").textContent = "Show on map"), 1800);
  }
}

function setWide(on) {
  $("detail").classList.toggle("wide", on);
  $("wide").setAttribute("aria-pressed", on);
  $("wide").title = on ? "Restore (F)" : "Expand (F)";
  try {
    localStorage.setItem("wide", on ? "1" : "");
  } catch {}
}

// Select a paper and centre the map on it, at least at minZoom (exactly, if exact).
function focus(id, minZoom = 1.2, exact = false) {
  const p = state.byId.get(id);
  if (!p) return;
  select(id);
  scrollListTo(id);
  const zoom = exact ? minZoom : Math.max(state.mapView?.zoom ?? 0, minZoom);
  // The detail panel floats over the map's right side: centre the paper in the
  // part left uncovered (on narrow screens the panel covers the map anyway).
  const covered = innerWidth > 760 ? state.widths.right + 24 : 0;
  deck.setProps({
    initialViewState: {
      target: [p.x * WORLD + covered / 2 / 2 ** zoom, (1 - p.y) * WORLD, 0],
      zoom,
      transitionDuration: 500,
    },
  });
}

// Back to the entry view: no search, every filter cleared, nothing selected, the
// list from the top and the map zoomed out. Widths, theme and reading mode stay.
function resetApp() {
  $("search").blur();
  applyUrl("");
  saveUrl(true);
  deck?.setProps({ initialViewState: { target: [WORLD / 2, WORLD / 2, 0], zoom: state.zoom, minZoom: state.zoom - 1, maxZoom: 6, transitionDuration: 400 } });
  $("list-view").scrollTop = 0;
}

// Next/previous paper in the list's order (filters and sort applied), from the open one.
function step(delta) {
  const items = state.listItems || [];
  if (!items.length) return;
  const i = items.findIndex((p) => p.id === state.selected);
  const next = items[i < 0 ? (delta > 0 ? 0 : items.length - 1) : Math.max(0, Math.min(items.length - 1, i + delta))];
  if (!next || next.id === state.selected) return;
  if (state.view === "map") focus(next.id, 0);
  else {
    select(next.id);
    scrollListTo(next.id);
  }
}

// ---- State in the address ------------------------------------------------------
// #v=map&q=nmr&y=2010-2020&m=Experimental&t=1.4.9&sort=cited&id=SCA2014-051
// Only what differs from the entry view is written; t lists shown topics, or xt the
// hidden ones, whichever is shorter. Old links (#SCA2014-051) still work.
// Changes push a history entry, but changes in quick succession (typing) replace it.

let urlTimer;
let urlApplying = false;
let lastPush = 0;

function urlFromState() {
  const u = new URLSearchParams();
  if (state.view !== "list") u.set("v", state.view);
  const q = $("search").value.trim();
  if (q) u.set("q", q);
  if (state.yearMin !== state.yearLo || state.yearMax !== state.yearHi)
    u.set("y", state.yearMin === state.yearMax ? `${state.yearMin}` : `${state.yearMin}-${state.yearMax}`);
  if (state.method) u.set("m", state.method);
  if (state.hiddenTopics.size) {
    const shown = [...state.topics.keys()].filter((k) => !state.hiddenTopics.has(k));
    if (shown.length < state.hiddenTopics.size) u.set("t", shown.join(".") || "none");
    else u.set("xt", [...state.hiddenTopics].sort((a, b) => a - b).join("."));
  }
  if (state.sort !== (q ? "relevance" : "newest")) u.set("sort", state.sort);
  if (state.selected) u.set("id", state.selected);
  const h = u.toString();
  // A lone paper keeps the short form of the old links.
  return h === `id=${encodeURIComponent(state.selected)}` ? `#${state.selected}` : h ? `#${h}` : "";
}

function saveUrl(now = false) {
  if (urlApplying || !state.ready) return;
  clearTimeout(urlTimer);
  if (!now) return void (urlTimer = setTimeout(() => saveUrl(true), 250));
  const hash = urlFromState();
  if (hash === location.hash || (!hash && !location.hash)) return;
  const url = hash || location.pathname + location.search;
  if (Date.now() - lastPush < 1000) history.replaceState(null, "", url);
  else history.pushState(null, "", url);
  lastPush = Date.now();
}

function applyUrl(hash) {
  const raw = decodeURIComponent(hash.replace(/^#/, ""));
  let u;
  if (!hash.includes("=")) {
    u = new URLSearchParams();
    if (raw) u.set("id", raw);
  } else u = new URLSearchParams(hash.replace(/^#/, ""));

  urlApplying = true;
  try {
    $("search").value = u.get("q") || "";
    updateMatches();
    const y = (u.get("y") || "").split("-").filter(Boolean).map(Number).filter(Number.isInteger);
    const clamp = (v) => Math.max(state.yearLo, Math.min(state.yearHi, v));
    const [a, b] = y.length ? [clamp(y[0]), clamp(y[1] ?? y[0])] : [state.yearLo, state.yearHi];
    showYears(Math.min(a, b), Math.max(a, b));
    const m = u.get("m") || "";
    state.method = [...$("method").options].some((o) => o.value === m) ? m : "";
    $("method").value = state.method;
    state.hiddenTopics.clear();
    const ids = (k) => new Set((u.get(k) || "").split(".").filter((x) => x !== "").map(Number));
    if (u.has("t")) {
      const shown = ids("t");
      for (const k of state.topics.keys()) if (!shown.has(k)) state.hiddenTopics.add(k);
    } else if (u.has("xt")) for (const k of ids("xt")) if (state.topics.has(k)) state.hiddenTopics.add(k);
    state.topics.sync?.();
    const sort = u.get("sort");
    const sortEl = $("sort");
    if (sort && [...sortEl.options].some((o) => o.value === sort && !o.disabled)) sortEl.value = state.sort = sort;
    else if (!state.matches) sortEl.value = state.sort = "newest";
    setView(u.get("v") === "map" ? "map" : "list");
    render();
    const id = u.get("id");
    if (id && state.byId.has(id)) {
      if (id !== state.selected) focus(id);
      else scrollListTo(id);
    } else select(null);
  } finally {
    urlApplying = false;
  }
}

// ---- List view -------------------------------------------------------------

const PAGE = 60; // cards rendered per batch; more are appended on scroll

const SORTS = {
  relevance: (a, b) => state.hitRank.get(a.id) - state.hitRank.get(b.id),
  newest: (a, b) => b.year - a.year || a.id.localeCompare(b.id),
  oldest: (a, b) => a.year - b.year || a.id.localeCompare(b.id),
  cited: (a, b) => b.cited_by - a.cited_by || b.pagerank - a.pagerank,
  pagerank: (a, b) => b.pagerank - a.pagerank,
};

function renderList(shown) {
  const sort = state.sort === "relevance" && !state.hitRank ? "newest" : state.sort;
  state.listItems = [...shown].sort(SORTS[sort]);
  state.listShown = 0;
  state.listSort = sort;
  $("list").replaceChildren();
  $("list-count").textContent = state.matches
    ? `${shown.length} matching paper${shown.length === 1 ? "" : "s"}`
    : `${shown.length} papers`;
  appendCards();
}

function appendCards(upTo = state.listShown + PAGE) {
  const items = state.listItems, list = $("list");
  const byYear = state.listSort === "newest" || state.listSort === "oldest";
  const frag = document.createDocumentFragment();
  for (let i = state.listShown; i < Math.min(upTo, items.length); i++) {
    const p = items[i];
    if (byYear && (i === 0 || items[i - 1].year !== p.year)) {
      const h = document.createElement("li");
      h.className = "year-head";
      h.textContent = p.year;
      frag.append(h);
    }
    frag.append(card(p));
  }
  state.listShown = Math.min(upTo, items.length);
  list.append(frag);
  const left = items.length - state.listShown;
  $("list-more").textContent = left > 0 ? `Scroll for ${left} more…` : items.length ? "" : "No papers match the filters.";
}

function card(p) {
  const li = document.createElement("li");
  li.className = "card" + (p.id === state.selected ? " on" : "");
  li.dataset.id = p.id;
  li.tabIndex = 0;
  const body = document.createElement("div");
  const meta = document.createElement("div");
  meta.className = "c-meta";
  const topic = state.topics.get(p.topic);
  const dot = document.createElement("span");
  dot.className = "dot";
  dot.style.background = css(topic.rgb);
  const metaText = document.createElement("span");
  metaText.textContent = `${topic.short} · ${p.year} · ${p.id}`;
  meta.append(dot, metaText);
  const h = document.createElement("h3");
  setTex(h, p.title);
  const au = document.createElement("p");
  au.className = "c-authors";
  au.textContent = p.authors.join(", ") || "Authors not extracted";
  body.append(meta, h, au);
  if (p.tldr || p.abstract) {
    const ab = document.createElement("p");
    ab.className = "c-abs";
    if (p.tldr) {
      ab.textContent = p.tldr;
      ab.title = "AI-generated summary";
    } else {
      setTex(ab, p.abstract);
    }
    body.append(ab);
  }
  if (p.cited_by) {
    const foot = document.createElement("div");
    foot.className = "c-foot";
    foot.textContent = `Cited by ${p.cited_by} in this corpus`;
    body.append(foot);
  }
  li.append(body);
  if (p.figure) {
    const img = document.createElement("img");
    img.loading = "lazy";
    img.alt = "";
    img.src = p.figure;
    li.append(img);
  }
  return li;
}

function scrollListTo(id) {
  if (state.view !== "list") return;
  let el = $("list").querySelector(`[data-id="${CSS.escape(id)}"]`);
  if (!el) {
    const i = (state.listItems || []).findIndex((p) => p.id === id);
    if (i < 0) return;
    appendCards(i + PAGE);
    el = $("list").querySelector(`[data-id="${CSS.escape(id)}"]`);
  }
  el?.scrollIntoView({ block: "nearest" });
}

function markSelectedCard() {
  for (const el of $("list").querySelectorAll(".card.on")) el.classList.remove("on");
  if (state.selected) $("list").querySelector(`[data-id="${CSS.escape(state.selected)}"]`)?.classList.add("on");
}

function setupList() {
  const list = $("list");
  const open = (e) => {
    const el = e.target.closest(".card");
    if (el) select(el.dataset.id);
  };
  list.addEventListener("click", open);
  list.addEventListener("keydown", (e) => e.key === "Enter" && open(e));
  $("list-view").addEventListener("scroll", (e) => {
    const v = e.target;
    if (v.scrollTop + v.clientHeight > v.scrollHeight - 800 && state.listShown < state.listItems.length) appendCards();
  });
  $("sort").addEventListener("change", (e) => {
    state.sort = e.target.value;
    $("list-view").scrollTop = 0;
    render();
  });
}

const VIEW_KEYS = { l: "list", m: "map" };

function setView(view) {
  state.view = view;
  document.body.classList.toggle("map", view === "map");
  $("list-view").hidden = view !== "list";
  $("map-view").hidden = view !== "map";
  for (const b of document.querySelectorAll(".views button")) b.setAttribute("aria-selected", b.dataset.view === view);
  if (view === "list" && state.selected) scrollListTo(state.selected);
  try {
    localStorage.setItem("view", view);
  } catch {}
  saveUrl();
}

// ---- Resizable sidebars -------------------------------------------------------

const WIDTHS = { left: [310, 220, 480], right: [560, 360, 1100] }; // default, min, max

function setWidth(side, px) {
  const [, min, max] = WIDTHS[side];
  const room = innerWidth - (side === "left" ? state.widths.right : state.widths.left) - 320;
  state.widths[side] = Math.round(Math.max(min, Math.min(px, max, room)));
  document.documentElement.style.setProperty(`--${side}-w`, `${state.widths[side]}px`);
}

function setupResizers() {
  state.widths = { left: WIDTHS.left[0], right: WIDTHS.right[0] };
  try {
    const saved = JSON.parse(localStorage.getItem("widths") || "{}");
    for (const side of ["left", "right"]) if (saved[side]) state.widths[side] = saved[side];
  } catch {}
  for (const side of ["left", "right"]) setWidth(side, state.widths[side]);
  const save = () => {
    try {
      localStorage.setItem("widths", JSON.stringify(state.widths));
    } catch {}
  };
  for (const el of document.querySelectorAll(".resizer")) {
    const side = el.dataset.side;
    el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      document.body.classList.add("resizing");
      const move = (ev) => setWidth(side, side === "left" ? ev.clientX - 12 : innerWidth - 12 - ev.clientX);
      const up = () => {
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", up);
        document.body.classList.remove("resizing");
        save();
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up);
    });
    el.addEventListener("dblclick", () => {
      setWidth(side, WIDTHS[side][0]);
      save();
    });
  }
  addEventListener("resize", () => ["left", "right"].forEach((side) => setWidth(side, state.widths[side])));
}

// A toggle list of categories (topics, methods). Click toggles one; double-click
// (or alt/cmd-click) shows only that one, and double-clicking the only visible one
// shows all again. Items: Map id -> {id, label, size, rgb, tip}. Returns a sync().
function buildFilterList(ul, countEl, items, hidden) {
  const sync = () => {
    for (const t of items.values()) t.li.classList.toggle("off", hidden.has(t.id));
    const all = items.size;
    const on = [...items.keys()].filter((k) => !hidden.has(k)).length;
    countEl.textContent = on < all ? `· ${on} of ${all}` : `· ${all}`;
  };
  const sorted = [...items.values()].sort((a, b) => b.size - a.size);
  ul.replaceChildren(
    ...sorted.map((t) => {
      const li = document.createElement("li");
      li.title = `${t.tip}\n\nClick to toggle, double-click to show only this one`;
      const sw = document.createElement("span");
      sw.className = "swatch";
      sw.style.background = css(t.rgb);
      const name = document.createElement("span");
      name.textContent = t.label;
      const n = document.createElement("span");
      n.className = "n";
      n.textContent = t.size;
      t.n = n;
      li.append(sw, name, n);
      li.addEventListener("click", (e) => {
        if (e.altKey || e.metaKey) return showOnly(items, hidden, t.id);
        if (hidden.has(t.id)) hidden.delete(t.id);
        else hidden.add(t.id);
        sync();
        render();
      });
      // The two clicks before a double-click cancel out.
      li.addEventListener("dblclick", () => {
        const solo = !hidden.has(t.id) && [...items.keys()].every((k) => k === t.id || hidden.has(k));
        if (solo) hidden.clear();
        showOnly(items, hidden, solo ? null : t.id);
      });
      t.li = li;
      return li;
    })
  );
  sync();
  items.sync = sync;
  return sync;
}

// Hide every item but `id` (null: hide none), then resync the list and redraw.
function showOnly(items, hidden, id) {
  hidden.clear();
  if (id !== null) for (const k of items.keys()) if (k !== id) hidden.add(k);
  items.sync?.();
  render();
}

function setupFilters() {
  for (const t of state.topics.values()) t.tip = t.keywords.join(", ");
  buildFilterList($("topics"), $("topics-n"), state.topics, state.hiddenTopics);
  $("topics-all").addEventListener("click", () => showOnly(state.topics, state.hiddenTopics, null));
  $("topics-none").addEventListener("click", () => {
    for (const k of state.topics.keys()) state.hiddenTopics.add(k);
    state.topics.sync();
    render();
  });
  setupMethods();
}

// AI method labels as a dropdown, largest first, with paper counts.
function setupMethods() {
  const sizes = new Map();
  for (const p of state.papers) if (p.method) sizes.set(p.method, (sizes.get(p.method) || 0) + 1);
  const el = $("method");
  // Fixed order (largest in the whole corpus first); counts follow the other filters.
  el.append(...[...sizes].sort((a, b) => b[1] - a[1]).map(([m]) => new Option(m, m)));
  el.addEventListener("change", () => setMethod(el.value));
  updateMethodCounts();
}

// Option counts = papers each method would show under the current topic/year/search
// filters. Methods with none keep their option, showing (0).
function updateMethodCounts() {
  const counts = new Map();
  let all = 0;
  for (const p of state.papers) {
    if (!passes(p, "method")) continue;
    all++;
    counts.set(p.method, (counts.get(p.method) || 0) + 1);
  }
  for (const o of $("method").options) {
    const label = o.value || "All methods";
    o.textContent = `${label} (${o.value ? counts.get(o.value) || 0 : all})`;
  }
}

// Topic counts follow the year/method/search filters (not the topic toggles, so
// clicking a topic never reorders the list under the cursor), and the list is
// re-sorted by them: most papers first, ties by size in the whole corpus.
function updateTopicCounts() {
  const counts = new Map();
  for (const p of state.papers) if (passes(p, "topic")) counts.set(p.topic, (counts.get(p.topic) || 0) + 1);
  const n = (t) => counts.get(t.id) || 0;
  const sorted = [...state.topics.values()].filter((t) => t.li).sort((a, b) => n(b) - n(a) || b.size - a.size);
  for (const t of sorted) t.n.textContent = n(t);
  const ul = $("topics");
  if (sorted.some((t, i) => ul.children[i] !== t.li)) ul.append(...sorted.map((t) => t.li));
}

function setMethod(m) {
  $("method").value = state.method = m;
  render();
}

// Years without the change event (no render): for restoring a state.
function showYears(a, b) {
  [state.yearMin, state.yearMax] = [a, b];
  $("year-min").value = a;
  $("year-max").value = b;
  for (const id of ["year-min", "year-max"]) $(id).classList.remove("bad");
  $("years-reset").hidden = a === state.yearLo && b === state.yearHi;
}

function setupYears() {
  const years = state.papers.map((p) => p.year);
  const lo = Math.min(...years);
  const hi = Math.max(...years);
  [state.yearLo, state.yearHi] = [lo, hi];
  const minEl = $("year-min"), maxEl = $("year-max");
  for (const el of [minEl, maxEl]) Object.assign(el, { min: lo, max: hi, step: 1, placeholder: "" });
  minEl.placeholder = lo;
  maxEl.placeholder = hi;
  minEl.value = state.yearMin = lo;
  maxEl.value = state.yearMax = hi;

  // Parse a box: empty means the default end; anything else must be a year in range.
  const read = (el, fallback) => {
    const v = el.value.trim();
    if (!v) return fallback;
    const n = Number(v);
    return Number.isInteger(n) && n >= lo && n <= hi ? n : null;
  };
  // Apply while typing once both boxes hold valid years (so "20" mid-typing doesn't filter).
  const apply = () => {
    const a = read(minEl, lo), b = read(maxEl, hi);
    minEl.classList.toggle("bad", a === null);
    maxEl.classList.toggle("bad", b === null);
    if (a === null || b === null) return;
    [state.yearMin, state.yearMax] = a <= b ? [a, b] : [b, a];
    $("years-reset").hidden = state.yearMin === lo && state.yearMax === hi;
    render();
  };
  // On leaving a box (or Enter), tidy up: fill empty/invalid boxes and order the pair.
  const settle = () => {
    apply();
    minEl.value = state.yearMin;
    maxEl.value = state.yearMax;
    minEl.classList.remove("bad");
    maxEl.classList.remove("bad");
  };
  for (const el of [minEl, maxEl]) {
    el.addEventListener("input", apply);
    el.addEventListener("change", settle);
    el.addEventListener("keydown", (e) => e.key === "Enter" && settle());
    el.addEventListener("focus", () => el.select());
  }
  $("years-reset").addEventListener("click", () => {
    minEl.value = lo;
    maxEl.value = hi;
    settle();
  });
}

function setupSearch() {
  search = new MiniSearch({
    fields: ["title", "authorText", "keywordText", "abstract", "summaryText", "id"],
    storeFields: [],
    searchOptions: {
      boost: { title: 3, authorText: 2, keywordText: 2, id: 3 },
      prefix: true,
      fuzzy: 0.15,
      combineWith: "AND",
    },
  });
  search.addAll(
    state.papers.map((p) => ({
      ...p,
      authorText: p.authors.join(" "),
      keywordText: (p.keywords || []).join(" "),
      abstract: p.abstract || "",
      summaryText: `${p.tldr || ""} ${p.summary || ""}`,
    })),
  );
  let timer;
  $("search").addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(runSearch, 120);
  });
  // Esc clears the box, a second Esc leaves it (the page's Esc then closes the paper).
  $("search").addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    clearTimeout(timer);
    if ($("search").value) {
      $("search").value = "";
      runSearch();
    } else $("search").blur();
  });
}

function runSearch() {
  updateMatches();
  if ($("search").value.trim()) $("list-view").scrollTop = 0;
  render();
}

// Search state from the box's text (no render).
function updateMatches() {
  const q = $("search").value.trim();
  const sortEl = $("sort");
  if (!q) {
    state.matches = state.hitRank = state.hits = null;
    sortEl.querySelector('[value="relevance"]').disabled = true;
    if (state.sort === "relevance") sortEl.value = state.sort = state.sortBeforeSearch || "newest";
    return;
  }
  const hits = search.search(q);
  state.hits = hits.map((h) => h.id);
  state.matches = new Set(state.hits);
  state.hitRank = new Map(hits.map((h, i) => [h.id, i]));
  sortEl.querySelector('[value="relevance"]').disabled = false;
  if (state.sort !== "relevance") {
    state.sortBeforeSearch = state.sort;
    sortEl.value = state.sort = "relevance";
  }
}

// Search results under the box (map view): best matches that pass the filters.
function renderResults() {
  const list = $("results");
  if (!state.hits) return list.replaceChildren();
  const ids = state.hits.filter((id) => visible(state.byId.get(id)));
  list.replaceChildren(...ids.slice(0, 40).map((id) => paperItem(state.byId.get(id), () => focus(id))));
  const note = (text) => {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = text;
    list.append(li);
  };
  if (ids.length > 40) note(`… ${ids.length - 40} more on the map`);
  const hidden = state.hits.length - ids.length;
  if (hidden) note(`${hidden} more hidden by the filters`);
}

async function main() {
  setupTheme();
  setupResizers(); // before measuring the map, so it starts at its final size
  const [papers, topics] = await Promise.all([
    fetch("data/papers.json").then((r) => r.json()),
    fetch("data/topics.json").then((r) => r.json()),
  ]);
  state.papers = papers;
  for (const p of papers) state.byId.set(p.id, p);
  const bySize = [...topics].sort((a, b) => b.size - a.size);
  bySize.forEach((t, i) => {
    t.rgb = topicColor(i);
    t.short ||= t.label.split(" / ").slice(0, 2).join(" / ");
    state.topics.set(t.id, t);
  });
  state.rankOf = new Map(
    [...papers].sort((a, b) => b.pagerank - a.pagerank).map((p, i) => [p.id, i + 1])
  );

  // Fit the map to the viewport. Pass everything at construction: calling
  // setProps before deck.gl has created its GPU device throws.
  const box = $("map").getBoundingClientRect();
  const zoom = Math.log2(Math.min(box.width, box.height) / (WORLD * 1.08));
  state.zoom = zoom;
  deck = new window.deck.Deck({
    parent: $("map"),
    views: new window.deck.OrthographicView({ flipY: false }),
    initialViewState: { target: [WORLD / 2, WORLD / 2, 0], zoom, minZoom: zoom - 1, maxZoom: 6 },
    controller: { doubleClickZoom: true, keyboard: false }, // arrows step through papers
    onViewStateChange: ({ viewState }) => {
      state.mapView = viewState;
      updateLabels();
      return viewState;
    },
    getCursor: ({ isHovering }) => (isHovering ? "pointer" : "grab"),
    layers: [],
  });

  setupFilters();
  setupList();
  for (const b of document.querySelectorAll(".views button")) b.addEventListener("click", () => setView(b.dataset.view));
  try {
    setView(localStorage.getItem("view") === "map" ? "map" : "list");
  } catch {
    setView("list");
  }
  setupYears();
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => render());
  setupSearch();
  $("close").addEventListener("click", () => select(null));
  $("wide").addEventListener("click", () => setWide(!$("detail").classList.contains("wide")));
  try {
    setWide(localStorage.getItem("wide") === "1");
  } catch {}
  for (const b of document.querySelectorAll(".tabs button")) b.addEventListener("click", () => showRelated(b.dataset.tab));
  $("d-topic").addEventListener("click", () => {
    const t = state.byId.get(state.selected)?.topic;
    if (t === undefined) return;
    showOnly(state.topics, state.hiddenTopics, t);
  });
  $("d-map").addEventListener("click", () => showOnMap(state.selected));
  $("d-copy").addEventListener("click", async () => {
    saveUrl(true);
    $("d-copy").textContent = (await copyText(location.href)) ? "Copied" : "Copy failed";
    setTimeout(() => ($("d-copy").textContent = "Copy link"), 1500);
  });
  $("home").addEventListener("click", (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; // new tab etc.
    e.preventDefault();
    resetApp();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Home" && (e.ctrlKey || e.metaKey) && !e.target.matches("textarea, input:not([type=search])")) {
      e.preventDefault();
      return resetApp();
    }
    if (e.target.matches("input, select, textarea") || e.target.isContentEditable) return;
    if (e.ctrlKey || e.metaKey || e.altKey || $("keys").open) return;
    if (e.key === "?") {
      e.preventDefault();
      $("keys").showModal();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      step(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "/") {
      e.preventDefault();
      $("search").focus();
      $("search").select();
    } else if (["PageDown", "PageUp", "Home", "End"].includes(e.key) && state.selected && $("detail").classList.contains("wide")) {
      // The expanded paper covers the list, so paging (and Home/End) scrolls the paper.
      e.preventDefault();
      const body = $("detail").querySelector(".d-body");
      const behavior = matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
      if (e.key === "Home") body.scrollTo({ top: 0, behavior });
      else if (e.key === "End") body.scrollTo({ top: body.scrollHeight, behavior });
      else body.scrollBy({ top: (e.key === "PageDown" ? 1 : -1) * body.clientHeight * 0.9, behavior });
    } else if (e.key === "Escape") select(null);
    else if (e.key.toLowerCase() === "f" && state.selected) setWide(!$("detail").classList.contains("wide"));
    else if (VIEW_KEYS[e.key.toLowerCase()]) setView(VIEW_KEYS[e.key.toLowerCase()]);
  });
  $("keys-open").addEventListener("click", () => $("keys").showModal());
  $("keys").addEventListener("click", (e) => {
    // A click on the backdrop (outside the box) or on × closes it.
    const r = $("keys").getBoundingClientRect();
    const outside = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    if (outside || e.target.closest("[data-close]")) $("keys").close();
  });
  // Back/Forward and edited addresses (hashchange alone covers browsers that skip popstate).
  const onUrl = () => {
    if (location.hash === urlFromState() || (!location.hash && !urlFromState())) return;
    clearTimeout(urlTimer);
    applyUrl(location.hash);
  };
  window.addEventListener("popstate", onUrl);
  window.addEventListener("hashchange", onUrl);
  if (location.hash.length > 1) applyUrl(location.hash);
  else render();
  state.ready = true;
}

main().catch((err) => {
  $("count").textContent = `Failed to load data: ${err.message}`;
});
