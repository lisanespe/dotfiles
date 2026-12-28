// Passive tree on a canvas, drawn with PoB's own tree art (node icons, frames,
// class and ascendancy pictures). Geometry and sprite names come from
// GET /api/builds/<id>/tree; the art sheets from /api/art/<version>/.
"use strict";

const treeCache = new Map();   // tree version -> Promise<layout>
const artCache = new Map();    // tree version -> Promise<{ map, sheets }>
let treeState = null;          // the tree on screen, see drawTree()

async function loadArt(version) {
  if (!artCache.has(version)) artCache.set(version, (async () => {
    const r = await fetch(`/api/art/${version}/art.json`);
    if (!r.ok) throw new Error("tree art missing");
    return { map: await r.json(), sheets: new Map() };
  })());
  return artCache.get(version);
}

// One Image per sheet, loaded on first use; a redraw follows when it arrives.
function sheet(art, version, name) {
  let img = art.sheets.get(name);
  if (!img) {
    img = new Image();
    img.onload = () => treeState && treeState.version === version && requestDraw();
    img.src = `/api/art/${version}/${name}`;
    art.sheets.set(name, img);
  }
  return img.complete && img.naturalWidth ? img : null;
}

async function loadTree(b) {
  const status = document.getElementById("treeStatus");
  const version = b.tree.version || "unknown";
  try {
    if (!treeCache.has(version)) treeCache.set(version, api(`/builds/${b.id}/tree`));
    const [layout, art] = await Promise.all([treeCache.get(version), loadArt(version).catch(() => null)]);
    if (current !== b.id || !document.getElementById("treeCanvas")) return;  // another build opened meanwhile
    drawTree(b, layout, art, version);
    status?.remove();
  } catch (e) {
    treeCache.delete(version);
    if (status) status.textContent = "Tree not available: " + e.message;
  }
}

function drawTree(b, layout, art, version) {
  // This build's ascendancy only: its own, plus any whose nodes are allocated.
  const ascs = new Set((b.tree.nodes || []).map(n => n.ascendancy).filter(Boolean));
  if (b.ascendancy && b.ascendancy !== "None") ascs.add(b.ascendancy);
  const nodes = layout.nodes.filter(n => !n.ascendancy || ascs.has(n.ascendancy));
  const byId = new Map(nodes.map(n => [n.id, n]));
  const alloc = new Set((b.tree.nodes || []).map(n => n.id));
  const links = layout.links.filter(([a, c]) => byId.has(a) && byId.has(c));
  const pictures = (layout.pictures || []).filter(p => p.class === b.class || ascs.has(p.ascendancy));

  const box = list => {
    const xs = list.map(n => n.x), ys = list.map(n => n.y), pad = 700;
    const x = Math.min(...xs) - pad, y = Math.min(...ys) - pad;
    return { x, y, w: Math.max(...xs) + pad - x, h: Math.max(...ys) + pad - y };
  };
  // PoB puts ascendancy trees far outside the main tree, so they get their own view.
  const mine = nodes.filter(n => alloc.has(n.id) && !n.ascendancy);
  const ascNodes = nodes.filter(n => n.ascendancy);
  const canvas = document.getElementById("treeCanvas");
  treeState = {
    b, version, art, canvas, ctx: canvas.getContext("2d"), nodes, byId, alloc, links, pictures,
    hover: null, ring: null,
    all: box(nodes), fit: mine.length ? box(mine) : box(nodes), asc: ascNodes.length ? box(ascNodes) : null,
  };
  setView(treeState.fit);
  document.getElementById("treeFit").onclick = () => setView(treeState.fit);
  document.getElementById("treeAll").onclick = () => setView(treeState.all);
  document.getElementById("treeAsc").hidden = !treeState.asc;
  document.getElementById("treeAsc").onclick = () => setView(treeState.asc);
  document.getElementById("treeIn").onclick = () => zoomBy(1 / 1.4);
  document.getElementById("treeOut").onclick = () => zoomBy(1.4);
  if (!treeState.resize) {
    treeState.resize = new ResizeObserver(() => requestDraw());
    treeState.resize.observe(canvas);
  }
  wireTree();
}

// ---- View: a tree-space rectangle fitted ("meet") into the canvas ----
function setView(v) {
  treeState.vb = { ...v };
  treeState.canvas.dataset.view = `${v.x} ${v.y} ${v.w} ${v.h}`;  // read by tests
  requestDraw();
}

function zoomBy(k, p) {
  const vb = treeState.vb;
  p ??= { x: vb.x + vb.w / 2, y: vb.y + vb.h / 2 };
  const w = Math.min(Math.max(vb.w * k, 800), treeState.all.w * 1.5);
  const s = w / vb.w;
  setView({ x: p.x - (p.x - vb.x) * s, y: p.y - (p.y - vb.y) * s, w, h: vb.h * s });
}

// Screen pixels per tree unit, and the tree point at the canvas's top-left.
function transform() {
  const { canvas, vb } = treeState;
  const cw = canvas.clientWidth, ch = canvas.clientHeight;
  const scale = Math.min(cw / vb.w, ch / vb.h);
  return { scale, ox: vb.x + vb.w / 2 - cw / 2 / scale, oy: vb.y + vb.h / 2 - ch / 2 / scale, cw, ch };
}

function treePoint(e) {
  const r = treeState.canvas.getBoundingClientRect(), t = transform();
  return { x: t.ox + (e.clientX - r.left) / t.scale, y: t.oy + (e.clientY - r.top) / t.scale };
}

function screenPoint(n) {
  const r = treeState.canvas.getBoundingClientRect(), t = transform();
  return { x: r.left + (n.x - t.ox) * t.scale, y: r.top + (n.y - t.oy) * t.scale };
}

let drawQueued = false;
function requestDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; if (treeState) paint(); });
}

// ---- Painting ----
function sprite(name) {
  const st = treeState;
  const s = st.art && name && st.art.map[name];
  if (!s) return null;
  const img = sheet(st.art, st.version, s.sheet);
  return img ? { img, s } : null;
}

// Draw a sprite centred on (x, y), `size` tree units across (keeps the sprite's aspect).
function blit(ctx, name, x, y, size, alpha = 1) {
  const sp = sprite(name);
  if (!sp) return false;
  const { img, s } = sp;
  const w = size, h = size * (s.oh / s.ow);
  ctx.globalAlpha = alpha;
  ctx.drawImage(img, s.x, s.y, s.w, s.h, x - w / 2, y - h / 2, w, h);
  ctx.globalAlpha = 1;
  return true;
}

function paint() {
  const st = treeState, { canvas, ctx } = st;
  const dpr = window.devicePixelRatio || 1;
  const t = transform();
  if (canvas.width !== Math.round(t.cw * dpr) || canvas.height !== Math.round(t.ch * dpr)) {
    canvas.width = Math.round(t.cw * dpr); canvas.height = Math.round(t.ch * dpr);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = "#020201";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(dpr * t.scale, 0, 0, dpr * t.scale, -t.ox * dpr * t.scale, -t.oy * dpr * t.scale);
  const px = 1 / t.scale;  // one screen pixel in tree units
  const view = { x0: t.ox - 300, y0: t.oy - 300, x1: t.ox + t.cw * px + 300, y1: t.oy + t.ch * px + 300 };
  const inView = n => n.x > view.x0 && n.x < view.x1 && n.y > view.y0 && n.y < view.y1;

  // Class and ascendancy pictures (drawn at twice their stated size, as PoB does).
  for (const p of st.pictures) blit(ctx, p.image, p.x, p.y, p.w * 2, 0.85);

  // Links: the game's own connector textures (dark when off, gold when both ends are
  // allocated). Far out, textures would be sub-pixel: plain strokes instead.
  const textured = t.scale >= 0.06 && st.art && st.art.map["@lines"];
  const visible = st.links.filter(([a, c]) => inView(st.byId.get(a)) || inView(st.byId.get(c)));
  if (textured) {
    for (const l of visible) drawLink(ctx, l, st.alloc.has(l[0]) && st.alloc.has(l[1]));
  } else {
    for (const on of [false, true]) {
      ctx.beginPath();
      for (const l of visible) {
        if ((st.alloc.has(l[0]) && st.alloc.has(l[1])) !== on) continue;
        const p = st.byId.get(l[0]), q = st.byId.get(l[1]);
        ctx.moveTo(p.x, p.y);
        if (l[3]) arcPath(ctx, p, q, l[4], l[5], l[3]); else ctx.lineTo(q.x, q.y);
      }
      ctx.strokeStyle = on ? "#e9c176" : "rgba(92, 78, 56, 0.85)";
      ctx.lineWidth = on ? Math.max(11, 2.4 * px) : Math.max(7, 1.6 * px);
      ctx.lineCap = "round";
      ctx.stroke();
    }
  }

  // Nodes. Far out, icons would be a few pixels: draw dots instead.
  const tiny = t.scale < 0.06;
  for (const n of st.nodes) {
    if (!inView(n)) continue;
    const on = st.alloc.has(n.id) || st.hover === n;
    if (n.type === "ClassStart") continue;  // the class picture covers it
    if (tiny || !st.art) { dot(ctx, n, on, px); continue; }
    if (n.type === "AscendClassStart") { blit(ctx, "AscendancyMiddle", n.x, n.y, (n.osize || 50) * 2); continue; }
    const iconSize = (n.size || 37) * 2, frameSize = (n.osize || n.size || 37) * 2;
    if (n.icon) {
      // Unallocated icons use PoB's greyed sheet, like the game.
      blit(ctx, on ? n.icon : "disabled:" + n.icon, n.x, n.y, iconSize, on ? 1 : 0.6) || blit(ctx, n.icon, n.x, n.y, iconSize, on ? 1 : 0.4);
    }
    const frame = n.overlay && (on ? n.overlay.alloc : n.overlay.unalloc);
    if (frame) blit(ctx, frame, n.x, n.y, frameSize) || dot(ctx, n, on, px);
    else if (!n.icon) dot(ctx, n, on, px);
  }

  // Quest reward picks with variants carry the chosen option's gold number (as in PoB).
  for (const m of st.b.tree.nodes || []) {
    const n = m.variant && st.byId.get(m.id);
    if (n && inView(n) && !tiny) blit(ctx, "GoldenNumber" + m.variant, n.x, n.y, (n.nsize || 46) * 2);
  }

  // Focus ring from the node list.
  if (st.ring) {
    ctx.beginPath(); ctx.arc(st.ring.x, st.ring.y, (st.ring.osize || st.ring.size || 40) * 1.4 + 20, 0, Math.PI * 2);
    ctx.strokeStyle = "#fff"; ctx.lineWidth = 3 * px; ctx.stroke();
  }
}

function dot(ctx, n, on, px) {
  const r = { Keystone: 60, Notable: 42, Socket: 40, AscendClassStart: 45 }[n.type] || 26;
  ctx.beginPath(); ctx.arc(n.x, n.y, Math.max(r, 2 * px), 0, Math.PI * 2);
  ctx.fillStyle = on ? "#e9c176" : n.type === "Normal" ? "#3d342a" : "#6b5d49";
  ctx.fill();
}

// Short arc from p to q around (cx, cy). Canvas angles run clockwise on screen.
function arcSpan(p, q, cx, cy) {
  let a1 = Math.atan2(p.y - cy, p.x - cx), a2 = Math.atan2(q.y - cy, q.x - cx);
  let d = ((a2 - a1) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
  if (d > Math.PI) { [a1, a2] = [a2, a1]; d = 2 * Math.PI - d; }
  return [a1, d];
}

function arcPath(ctx, p, q, cx, cy, r) {
  const [a1, d] = arcSpan(p, q, cx, cy);
  ctx.moveTo(cx + r * Math.cos(a1), cy + r * Math.sin(a1));
  ctx.arc(cx, cy, r, a1, a1 + d);
}

const patterns = new WeakMap();  // line image -> CanvasPattern

// One link with PoB's textures. Straight: the connector strip repeated along the line.
// Arc: the orbit texture is a quarter circle whose centre is its bottom-right corner;
// it is rotated onto the arc and clipped to the arc's wedge (two quarters past 90°).
function drawLink(ctx, link, on) {
  const st = treeState;
  const [a, c, orbit, r, cx, cy] = link;
  const p = st.byId.get(a), q = st.byId.get(c);
  const prefix = p.ascendancy ? "CharacterAscendancy" : "Character";
  const state = on ? "Active" : "Normal";
  const lines = st.art.map["@lines"];
  if (orbit) {
    const tex = lines[`${prefix}Orbit${orbit}${state}`];
    const img = tex && sheet(st.art, st.version, tex.file);
    if (!img) return;
    const [a1, d] = arcSpan(p, q, cx, cy);
    const outer = Math.max(tex.w, tex.h) * 1.5;
    ctx.save();
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.arc(cx, cy, outer, a1, a1 + d); ctx.closePath(); ctx.clip();
    for (let k = 0; k * Math.PI / 2 < d; k++) {
      ctx.save();
      ctx.translate(cx, cy); ctx.rotate(a1 + k * Math.PI / 2 - Math.PI);
      ctx.drawImage(img, -tex.w, -tex.h, tex.w, tex.h);
      ctx.restore();
    }
    ctx.restore();
    return;
  }
  const tex = lines[`${prefix}LineConnector${state}`];
  const img = tex && sheet(st.art, st.version, tex.file);
  if (!img) return;
  let pat = patterns.get(img);
  if (!pat) { pat = ctx.createPattern(img, "repeat-x"); patterns.set(img, pat); }
  const dist = Math.hypot(q.x - p.x, q.y - p.y);
  ctx.save();
  ctx.translate(p.x, p.y); ctx.rotate(Math.atan2(q.y - p.y, q.x - p.x));
  // The sheet is stored at half size: scale the pattern back to tree units.
  pat.setTransform(new DOMMatrix().translate(0, -tex.h / 2).scale(tex.w / img.naturalWidth, tex.h / img.naturalHeight));
  ctx.fillStyle = pat;
  ctx.fillRect(0, -tex.h / 2, dist, tex.h);
  ctx.restore();
}

// ---- Input ----
function wireTree() {
  const view = document.getElementById("treeView"), tip = document.getElementById("treeTip");
  let drag = null;
  view.onwheel = e => { e.preventDefault(); zoomBy(e.deltaY > 0 ? 1.15 : 1 / 1.15, treePoint(e)); };
  view.onkeydown = e => {
    const vb = treeState.vb, step = vb.w / 8;
    const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (move) setView({ ...vb, x: vb.x + move[0], y: vb.y + move[1] });
    else if (e.key === "+" || e.key === "=") zoomBy(1 / 1.4);
    else if (e.key === "-") zoomBy(1.4);
    else return;
    e.preventDefault();
  };
  view.onpointerdown = e => {
    if (e.target.closest("button")) return;
    drag = { x: e.clientX, y: e.clientY, vb: { ...treeState.vb }, scale: transform().scale };
    view.setPointerCapture(e.pointerId);
    view.classList.add("dragging");
    tip.hidden = true;
  };
  view.onpointerup = view.onpointercancel = () => { drag = null; view.classList.remove("dragging"); };
  view.onpointerleave = () => { tip.hidden = true; setHover(null); };
  view.onpointermove = e => {
    if (drag) {
      setView({ ...drag.vb, x: drag.vb.x - (e.clientX - drag.x) / drag.scale, y: drag.vb.y - (e.clientY - drag.y) / drag.scale });
      return;
    }
    if (e.target.closest(".tree-tools")) { tip.hidden = true; setHover(null); return; }
    const p = treePoint(e);
    let best = null, bestD = Infinity;
    for (const n of treeState.nodes) {
      const d = (n.x - p.x) ** 2 + (n.y - p.y) ** 2;
      if (d < bestD) { bestD = d; best = n; }
    }
    const reach = Math.max((best?.osize || best?.size || 30) * 1.1, 12 / transform().scale);
    if (!best || bestD > reach * reach || best.type === "ClassStart") { tip.hidden = true; setHover(null); return; }
    setHover(best);
    showTip(best, e, view, tip);
  };
}

function setHover(n) {
  if (treeState.hover === n) return;
  treeState.hover = n;
  requestDraw();
}

function showTip(n, e, view, tip) {
  const allocated = treeState.alloc.has(n.id);
  // Allocated attribute nodes carry the stat picked in game.
  const mine = allocated && (treeState.b.tree.nodes || []).find(x => x.id === n.id);
  const shown = mine || n;
  const kind = n.ascendancy ? "Ascendancy" : n.type === "AscendClassStart" ? "Ascendancy" : n.type;
  tip.className = "tree-tip " + kind;
  tip.innerHTML = `<div class="tt-head"><i></i><div><span>${esc(shown.name)}</span></div><i></i></div>
    <div class="tt-body">${(shown.stats || []).map(l => `<div class="line">${esc(l)}</div>`).join("")}
    <div class="state ${allocated ? "on" : ""}">${allocated ? "Allocated" : "Not allocated"}</div></div>`;
  const r = view.getBoundingClientRect();
  tip.hidden = false;
  const x = Math.min(e.clientX - r.left + 16, r.width - tip.offsetWidth - 8);
  const y = e.clientY - r.top + 16 + tip.offsetHeight > r.height ? e.clientY - r.top - tip.offsetHeight - 12 : e.clientY - r.top + 16;
  tip.style.left = Math.max(8, x) + "px"; tip.style.top = Math.max(8, y) + "px";
}

// From the node list: centre the tree on a node and ring it.
function treeFocus(id) {
  if (!treeState) return;
  const n = treeState.byId.get(id);
  if (!n) return;
  const w = Math.min(treeState.vb.w, 4000), h = treeState.vb.h * (w / treeState.vb.w);
  treeState.ring = n;
  setView({ x: n.x - w / 2, y: n.y - h / 2, w, h });
  document.getElementById("treeView").scrollIntoView({ block: "nearest", behavior: "smooth" });
}
