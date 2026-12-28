"use strict";
const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
let current = null;
let connected = false;  // PoE account linked: needed to pull a build's latest data
const classOf = b => b.ascendancy && b.ascendancy !== "None" ? b.ascendancy : b.class;
const sentence = s => s ? s[0] + s.slice(1).toLowerCase() : "";

// Clickable rows and cards act like buttons from the keyboard too.
document.addEventListener("keydown", e => {
  if ((e.key === "Enter" || e.key === " ") && e.target.matches?.('[role="button"]')) { e.preventDefault(); if (!busy) e.target.click(); }
});

// Side panel: hide it to give the build the whole width. Remembered in this browser.
function setPanel(open, focus = false) {
  document.body.classList.toggle("panel-off", !open);
  for (const b of ["#panelShow", "#panelHide"]) $(b).setAttribute("aria-expanded", String(open));
  localStorage.setItem("pob.panel", open ? "open" : "closed");
  if (focus) $(open ? "#panelHide" : "#panelShow").focus();  // keep keyboard focus on a visible control
}
$("#panelHide").onclick = () => setPanel(false, true);
$("#panelShow").onclick = () => setPanel(true, true);
setPanel(localStorage.getItem("pob.panel") !== "closed");

async function api(path, opts = {}) {
  const r = await fetch("/api" + path, { headers: { "Content-Type": "application/json" }, ...opts });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}

function setStatus(msg, err = false) {
  $("#status").textContent = msg;
  $("#status").className = "status" + (err ? " err" : "");
}

// Item and gem pictures cached by the server at account import; builds pasted as code have none.
const skillIcon = (b, name, size = 20) => {
  const src = b.icons?.skills?.[name];
  return src ? `<img class="ico" src="${esc(src)}" width="${size}" height="${size}" alt="" loading="lazy">` : "";
};

// Tabs on the build screen. The open tab survives re-renders and reloads.
const TABS = [["overview", "Character"], ["skills", "Skills"], ["gear", "Inventory"], ["passives", "Passive tree"]];
let tab = TABS.some(([k]) => k === localStorage.getItem("pob.tab")) ? localStorage.getItem("pob.tab") : "overview";

function setTab(name, focus = false) {
  tab = name;
  localStorage.setItem("pob.tab", name);
  for (const t of document.querySelectorAll('.tabs [role="tab"]')) {
    const on = t.dataset.tab === name;
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    if (on && focus) t.focus();
  }
  for (const p of document.querySelectorAll(".panel")) p.hidden = p.id !== "tab-" + name;
}

// Allocated nodes by kind. Small passives with the same name fold into one row
// ("Spell Damage ×4") with each stat line counted.
function nodeList(b) {
  const nodes = b.tree.nodes || [];
  // Ascendancy nodes get their own section, whatever their type; its start node is not a pick.
  const kinds = [["Keystone", "Keystones"], ["Notable", "Notables"], ["Socket", "Jewel sockets"], ["Normal", "Small passives"], ["Ascendancy", "Ascendancy"]];
  const html = kinds.map(([type, title]) => {
    const list = type === "Ascendancy"
      ? nodes.filter(n => n.ascendancy && n.type !== "AscendClassStart")
      : nodes.filter(n => n.type === type && !n.ascendancy);
    if (!list.length) return "";
    const rows = new Map();
    for (const n of list) {
      const key = type === "Normal" || type === "Ascendancy" && n.type === "Normal" ? n.name : n.id;
      const row = rows.get(key) || { ...n, count: 0, lines: new Map() };
      row.count++;
      for (const line of n.stats || []) row.lines.set(line, (row.lines.get(line) || 0) + 1);
      rows.set(key, row);
    }
    const sorted = [...rows.values()].sort((a, c) => c.count - a.count || a.name.localeCompare(c.name));
    return `<section><h3 class="title">${title} <span class="num">${list.length}</span></h3>${sorted.map(r => `
      <button type="button" class="node ${esc(r.type)}" data-id="${r.id}" title="Show on the tree">
        <span class="nn">${esc(r.name)}${r.count > 1 ? `<small>×${r.count}</small>` : ""}${r.weaponSet ? `<small>weapon set ${r.weaponSet}</small>` : ""}</span>
        <ul>${[...r.lines].map(([line, k]) => `<li>${esc(line)}${k > 1 ? ` <small>×${k}</small>` : ""}</li>`).join("")}</ul>
      </button>`).join("")}</section>`;
  }).join("");
  return html ? `<div class="node-kinds">${html}</div>` : "";
}

// ---- Gear: inventory layout ----
// Grid cells (column, row, width, height) on a 10 x 8 board, like the game's equipment screen.
const DOLL = {
  "Weapon 1": [1, 1, 2, 4], "Helmet": [5, 1, 2, 2], "Weapon 2": [9, 1, 2, 4], "Amulet": [7, 2, 1, 1],
  "Ring 1": [4, 4, 1, 1], "Body Armour": [5, 3, 2, 3], "Ring 2": [7, 4, 1, 1],
  "Gloves": [1, 5, 2, 2], "Belt": [5, 6, 2, 1], "Boots": [9, 5, 2, 2],
  "Flask 1": [2, 7, 1, 2], "Charm 1": [4, 7, 1, 1], "Charm 2": [5, 7, 1, 1], "Charm 3": [6, 7, 1, 1], "Flask 2": [9, 7, 1, 2],
};
let weaponSet = 1;    // weapon set shown in the doll
let uiArt = false;    // PoE2 UI textures available (extract_ui_art.sh ran)
let portraitMap = {}; // class / ascendancy name -> portrait URL
let loadingArt = [];  // loading screen paintings (extract_ui_art.sh)
let globeArt = false; // HUD globes composed from the game's layers (compose_globes.py)

// Life and mana as the game's HUD globes; values sit on the liquid.
// Globe pictures are 600 x 528; the liquid's centre is at x 375 (life) / 225 (mana), y 292, radius 204.
function globesHtml(o, fmt) {
  const es = o.EnergyShield > 0;
  if (!globeArt || !uiArt) return `
        <div class="globes">
          <div class="globe"><div class="orb life ${es ? "es" : ""}"><b>${fmt(o.Life)}${es ? `<small>+${fmt(o.EnergyShield)} ES</small>` : ""}</b></div><span>Life${es ? " · Energy Shield" : ""}</span></div>
          <div class="globe"><div class="orb mana"><b>${fmt(o.Mana)}</b></div><span>Mana</span></div>
        </div>`;
  const pos = cx => `left:${cx / 600 * 100}%;top:${292 / 528 * 100}%`;
  const disc = cx => `left:${(cx - 204) / 600 * 100}%;top:${(292 - 204) / 528 * 100}%;width:${408 / 600 * 100}%;height:${408 / 528 * 100}%`;
  return `
        <div class="globes art">
          <div class="gart">
            <img src="/api/ui-art/globe-life.webp" alt="">
            ${es ? `<i class="es-veil" style="${disc(375)}" title="Energy Shield ${fmt(o.EnergyShield)}"></i>` : ""}
            <b style="${pos(375)}">${fmt(o.Life)}${es ? `<small>+${fmt(o.EnergyShield)} ES</small>` : ""}</b>
            <span>Life${es ? " · Energy Shield" : ""}</span>
          </div>
          <div class="gart">
            <img src="/api/ui-art/globe-mana.webp" alt="">
            <b style="${pos(225)}">${fmt(o.Mana)}</b>
            <span>Mana</span>
          </div>
        </div>`;
}

// The game's loading screen as the empty state: a random painting, the message on its bar.
function emptyState(msg) {
  const art = loadingArt.length && uiArt ? loadingArt[Math.floor(Math.random() * loadingArt.length)] : null;
  return art
    ? `<div class="empty-state loading-screen" style="background-image:url('/api/ui-art/${esc(art)}')"><p>${esc(msg)}</p></div>`
    : `<div class="empty-state">${esc(msg)}</div>`;
}

// Ascendancy portrait when the build has one, else the class portrait.
function portraitImg(b, cls) {
  const src = portraitMap[classOf(b)] || portraitMap[b.class];
  return src ? `<img class="${cls}" src="${esc(src)}" alt="" width="64" height="64">` : "";
}
let gearPick = null;  // slot whose tooltip is pinned

// The game's item tooltip: rarity header art, properties, separators, mods.
function itemTooltip(b, i) {
  if (!i) return `<div class="tt vacant">Point at an item to read it.</div>`;
  const sep = `<div class="tt-sep"></div>`;
  const twoLines = (i.rarity === "RARE" || i.rarity === "UNIQUE") && i.title && i.baseName;
  const head = twoLines
    ? `<span>${esc(i.title)}</span><span>${esc(i.baseName)}</span>`
    : `<span>${esc(i.name)}</span>`;
  const props = (i.props || []).map(([label, value, tone]) => value === undefined
    ? `<div class="prop cls">${esc(label)}</div>`
    : `<div class="prop">${esc(label)}: <b class="${tone || ""}">${esc(value)}</b></div>`).join("");
  const req = i.req && (i.req.level > 0 || i.req.str > 0 || i.req.dex > 0 || i.req.int > 0)
    ? `<div class="req">Requires: ${[["Level", i.req.level], ["Str", i.req.str], ["Dex", i.req.dex], ["Int", i.req.int]]
        .filter(([, v]) => v > 0).map(([k, v]) => k === "Level" ? `Level <b>${v}</b>` : `<b>${v}</b> ${k}`).join(", ")}</div>` : "";
  const ilvl = i.ilvl ? `<div class="prop">Item Level: <b>${esc(i.ilvl)}</b></div>` : "";
  const mods = (kind, list) => (list || []).map(m => `<div class="mod ${kind} ${m.fractured ? "fractured" : ""} ${m.crafted ? "crafted" : ""} ${m.desecrated ? "desecrated" : ""}">${esc(m.text)}</div>`).join("");
  const blocks = [props, ilvl + req, mods("enchant", i.enchants), mods("rune", i.runes), mods("implicit", i.implicits), mods("explicit", i.explicits),
    i.corrupted ? `<div class="corrupt">Corrupted</div>` : ""].filter(Boolean);
  return `<div class="tt ${esc(i.rarity)}">
    <div class="tt-head"><i></i><div>${head}</div><i></i></div>
    <div class="tt-body">${blocks.join(sep)}
      <div class="slotname">${esc(i.slot)}</div>
      <details><summary>Full item text</summary><pre>${esc(i.raw)}</pre></details>
    </div></div>`;
}

// Slot rectangles on the game's own inventory picture (inventorypanelupperbackground,
// 980 x 764 px): [left, top, width, height] in pixels of that picture.
const ART_SLOTS = {
  "Weapon 1": [96, 72, 166, 323], "Helmet": [402, 54, 166, 165], "Weapon 2": [708, 72, 166, 323],
  "Amulet": [593, 209, 90, 89], "Ring 1": [287, 306, 90, 89], "Body Armour": [402, 228, 166, 244],
  "Ring 2": [593, 306, 90, 89], "Gloves": [210, 404, 166, 166], "Belt": [402, 482, 166, 88], "Boots": [594, 404, 166, 166],
};
// Flasks and charms sit on a strip under the picture: [left, top, width, height] in strip pixels (980 x 200).
const ART_BELT = { "Flask 1": [296, 12, 92, 176], "Charm 1": [404, 52, 56, 56], "Charm 2": [462, 52, 56, 56], "Charm 3": [520, 52, 56, 56], "Flask 2": [592, 12, 92, 176] };

// Inventory drawn over the game's equipment picture: items placed on its painted slots.
function dollArtHtml(b) {
  const bySlot = new Map(b.items.map(i => [i.slot, i]));
  const hasSwap = b.items.some(i => / Swap$/.test(i.slot));
  const pct = ([x, y, w, h], W, H) => `left:${x / W * 100}%;top:${y / H * 100}%;width:${w / W * 100}%;height:${h / H * 100}%`;
  // Belts give a number of charm slots (PoB: CharmLimit); the rest are locked, as in game.
  const charmLimit = b.output.CharmLimit ?? 3;
  const cell = (slot, rect, W, H) => {
    if (/^Charm (\d)$/.test(slot) && Number(slot.slice(-1)) > charmLimit)
      return `<div class="aslot locked" style="${pct(rect, W, H)}" aria-label="${esc(slot)}: locked by the belt"></div>`;
    const real = weaponSet === 2 && slot.startsWith("Weapon") ? slot + " Swap" : slot;
    const i = bySlot.get(real);
    const pic = i && b.icons?.items?.[i.name];
    if (i) return `<div class="aslot ${esc(i.rarity)}" style="${pct(rect, W, H)}" role="button" tabindex="0" data-slot="${esc(real)}" aria-pressed="${real === gearPick}" aria-label="${esc(real)}: ${esc(i.name)}">
        ${pic ? `<img src="${esc(pic.src)}" alt="" loading="lazy">` : `<span class="nm">${esc(i.name)}</span>`}</div>`;
    // A two-handed weapon fills the off-hand too: the game shows it there, faded.
    const main = slot === "Weapon 2" && !(b.emptySlots || []).includes("Weapon 2") && bySlot.get(real.replace("2", "1"));
    const ghost = main && b.icons?.items?.[main.name];
    return `<div class="aslot empty ${ghost ? "ghost" : ""}" style="${pct(rect, W, H)}" aria-label="${esc(real)}: ${main ? "held by the two-handed weapon" : "empty"}">${ghost ? `<img src="${esc(ghost.src)}" alt="">` : ""}</div>`;
  };
  return `<div class="doll-art">
      ${Object.entries(ART_SLOTS).map(([slot, r]) => cell(slot, r, 980, 764)).join("")}
    </div>
    <div class="belt-art">${Object.entries(ART_BELT).map(([slot, r]) => cell(slot, r, 980, 200)).join("")}</div>`
    + (hasSwap ? `<div class="weapon-sets">
      <button type="button" data-set="1" aria-pressed="${weaponSet === 1}" aria-label="Weapon set I"><span class="ws ws1"></span></button>
      <button type="button" data-set="2" aria-pressed="${weaponSet === 2}" aria-label="Weapon set II"><span class="ws ws2"></span></button></div>` : "");
}

function dollHtml(b) {
  if (uiArt) return dollArtHtml(b);
  const bySlot = new Map(b.items.map(i => [i.slot, i]));
  const hasSwap = b.items.some(i => / Swap$/.test(i.slot));
  return Object.entries(DOLL).map(([slot, [c, r, w, h]]) => {
    const real = weaponSet === 2 && slot.startsWith("Weapon") ? slot + " Swap" : slot;
    const i = bySlot.get(real);
    const pic = i && b.icons?.items?.[i.name];
    const label = slot.replace("Body Armour", "Body").replace(/ (\d)$/, " $1");
    const style = `grid-column:${c} / span ${w};grid-row:${r} / span ${h}`;
    return i
      ? `<div class="slot ${esc(i.rarity)}" style="${style}" role="button" tabindex="0" data-slot="${esc(real)}" aria-pressed="${real === gearPick}" aria-label="${esc(real)}: ${esc(i.name)}">
          ${pic ? `<img src="${esc(pic.src)}" alt="" loading="lazy">` : ""}<span class="nm">${esc(i.name)}</span></div>`
      // A two-handed weapon fills the off-hand too: the game shows it there, faded.
      : slot === "Weapon 2" && !(b.emptySlots || []).includes("Weapon 2") && bySlot.get(real.replace("2", "1"))
        ? `<div class="slot empty ghost" style="${style}" aria-label="Off-hand: held by the two-handed weapon">${(p => p ? `<img src="${esc(p.src)}" alt="" loading="lazy">` : "")(b.icons?.items?.[bySlot.get(real.replace("2", "1")).name])}</div>`
        : `<div class="slot empty" style="${style}" data-label="${esc(label)}" aria-label="${esc(real)}: empty"></div>`;
  }).join("") + (hasSwap ? `<div class="weapon-sets">
      <button type="button" data-set="1" aria-pressed="${weaponSet === 1}">Weapon set I</button>
      <button type="button" data-set="2" aria-pressed="${weaponSet === 2}">Weapon set II</button></div>` : "");
}

// One skill group on the game's skill-row strip (skillpanelcollapsegem, 848 x 88 px):
// item slot, active gem socket, five support sockets, name plate. Positions in strip pixels.
function skillRowArt(b, g, i, name, gemLevel) {
  const at = (x, y, w, h) => `left:${x / 848 * 100}%;top:${y / 88 * 100}%;width:${w / 848 * 100}%;height:${h / 88 * 100}%`;
  const lead = g.gems.find(x => x.name === name) || g.gems.find(x => !x.support) || g.gems[0];
  const supports = g.gems.filter(x => x !== lead);
  const item = g.slot && b.items.find(it => it.slot === g.slot);
  const itemPic = item && b.icons?.items?.[item.name];
  const gemPic = (x, kind) => {
    const src = b.icons?.skills?.[x.name];
    return src ? `<img src="${esc(src)}" alt="">` : `<img src="/api/ui-art/skillpanelgem${kind}collapse${x.color || "white"}.png" alt="">`;
  };
  const pick = g.enabled && !g.main;
  return `
    <div class="skillrow ${g.main ? "main" : ""} ${g.enabled ? "pick" : "off"}" data-index="${i + 1}" ${pick ? `role="button" tabindex="0" title="Make main skill"` : ""}>
      <div class="strip">
        <span class="sr-item" style="${at(76, 10, 62, 62)}">${itemPic ? `<img src="${esc(itemPic.src)}" alt="" title="${esc(item.name)}">` : ""}</span>
        ${lead ? `<span class="sr-active ${g.main ? "gold" : ""}" style="${at(150, 4, 76, 76)}" title="${esc(lead.name)} ${gemLevel(lead)}">${gemPic(lead, "active")}</span>` : ""}
        ${supports.slice(0, 5).map((x, k) => `<span class="sr-support ${x.color || "white"} ${x.enabled ? "" : "off"}" style="${at(234 + 68 * k, 14, 56, 56)}" title="${esc(x.name)} ${gemLevel(x)}">${gemPic(x, "support")}</span>`).join("")}
        <span class="sr-name" style="${at(582, 18, 176, 52)}"><b>${esc(name)}</b><small>${g.main ? "Main skill · " : ""}${lead ? "Level " + gemLevel(lead) : ""}${supports.length > 5 ? ` · +${supports.length - 5} more` : ""}</small></span>
      </div>
      ${supports.length ? `<p class="sr-supports">${supports.map(x => `<span class="${x.color || "white"} ${x.enabled ? "" : "off"}">${esc(x.name)} <b>${gemLevel(x)}</b></span>`).join("")}</p>` : ""}
    </div>`;
}

function render(b) {
  window.currentBuild = b;
  const o = b.output;
  const fmt = n => n === undefined || n === null ? "–" : Math.round(n).toLocaleString("en-US");
  const resTone = v => v < 0 ? "bad" : v < 75 ? "warn" : "ok";
  const dps = [["Full DPS", o.FullDPS], ["Combined DPS", o.CombinedDPS], ["Total DPS", o.TotalDPS]].find(([, v]) => v > 0);
  const figures = [
    dps && `<div class="figure dps"><b>${fmt(dps[1])}</b><span>${dps[0]}</span></div>`,
    ...[["Effective Hit Pool", "TotalEHP"], ["Spirit", "Spirit"], ["Armour", "Armour"], ["Evasion", "Evasion"]]
      .filter(([, k]) => o[k] > 0).map(([label, k]) => `<div class="figure"><b>${fmt(o[k])}</b><span>${label}</span></div>`),
  ].filter(Boolean).join("");
  const resists = ["Fire", "Cold", "Lightning", "Chaos"].map(el => {
    const v = o[el + "Resist"];
    return `<div class="res ${el.toLowerCase()}"><i></i><b class="tone-${resTone(v ?? 0)}">${v ?? 0}%</b><span>${el}</span></div>`;
  }).join("");
  const stats = b.sidebar.map(s => s.value
    ? `<div class="row"><span>${esc(s.label)}</span><span>${esc(s.value)}</span></div>`
    : `<div class="row sub"><span>${esc(s.label)}</span></div>`).join("");

  const groupName = g => g.label || g.gems.map(x => x.name).find(Boolean) || "Skill group";
  const mainOptions = b.skills.map((g, i) =>
    `<option value="${i + 1}" ${g.main ? "selected" : ""} ${g.enabled ? "" : "disabled"}>${esc(groupName(g))}</option>`).join("");
  const gemLevel = x => `${x.level ?? ""}${x.quality ? "/" + x.quality : ""}`;
  const skills = uiArt ? b.skills.map((g, i) => skillRowArt(b, g, i, groupName(g), gemLevel)).join("") : b.skills.map((g, i) => {
    const pick = g.enabled && !g.main;
    const name = groupName(g);
    const lead = g.gems.find(x => x.name === name);
    const rest = g.gems.filter(x => x !== lead);
    const src = b.icons?.skills?.[name];
    return `
    <div class="group ${g.main ? "main" : ""} ${g.enabled ? "pick" : "off"}" data-index="${i + 1}" ${pick ? `role="button" tabindex="0" title="Make main skill"` : ""}>
      <div class="socket">${src ? `<img src="${esc(src)}" alt="" loading="lazy">` : `<span class="blank"></span>`}</div>
      <div class="gl"><span>${esc(name)}</span><small>${g.main ? "Main skill" : esc(g.slot || "")}</small>${lead ? `<b>Level ${gemLevel(lead)}</b>` : ""}</div>
      <div class="gems">${rest.map(x => `<span class="gem ${x.enabled ? "" : "off"}">${skillIcon(b, x.name, 16)}${esc(x.name)} <b>${gemLevel(x)}</b></span>`).join("")}</div>
    </div>`; }).join("");

  if (!b.items.some(i => i.slot === gearPick)) gearPick = b.items[0]?.slot ?? null;
  const allTooltips = b.items.map(i => itemTooltip(b, i)).join("")
    + (b.emptySlots || []).map(s => `<div class="tt vacant">${esc(s)}: empty</div>`).join("");
  const nodeKinds = nodeList(b);
  const counts = { skills: b.skills.length, gear: b.items.length, passives: b.tree.allocated };
  const es = o.EnergyShield > 0;

  $("#view").innerHTML = `
    <header>
      ${portraitImg(b, "portrait")}
      <div class="plate"><h1>${esc(b.name)}</h1><p>Level <span class="num">${esc(b.level)}</span> ${esc(classOf(b))}</p></div>
      <div class="main-pick"><label class="label" for="mainSkill">Main skill</label><select id="mainSkill">${mainOptions}</select></div>
      <div class="actions">
        ${connected ? `<button id="reimport" type="button" title="Pull current gear, tree and gems for ${esc(b.character || b.name)} from your PoE account">Import latest</button>` : ""}
        <button id="copy" type="button">Copy PoB code</button>
        <button id="refresh" type="button">Recalculate</button>
        <button id="del" type="button" class="btn-close" aria-label="Delete build" title="Delete build"><span>Delete</span></button>
      </div>
    </header>
    <div class="tabs" role="tablist" aria-label="Build sections">
      ${TABS.map(([k, label]) => `<button type="button" role="tab" id="tabbtn-${k}" data-tab="${k}" aria-controls="tab-${k}">${label}${counts[k] !== undefined ? ` <small>${esc(counts[k])}</small>` : ""}</button>`).join("")}
    </div>

    <div class="panel frame overview" id="tab-overview" role="tabpanel" aria-labelledby="tabbtn-overview" tabindex="0">
      <div class="vitals">
        ${globesHtml(o, fmt)}
        <div class="figures">${figures}</div>
        <div><h3 class="title">Resistances</h3><div class="resists">${resists}</div></div>
      </div>
      <div class="sheet">
        <div class="stats-head"><h2 class="title">Character</h2>
          <input id="statFilter" class="stats-filter" type="search" placeholder="Filter stats" aria-label="Filter stats" autocomplete="off"></div>
        <div class="stats" id="stats">${stats}</div>
      </div>
    </div>

    <div class="panel frame" id="tab-skills" role="tabpanel" aria-labelledby="tabbtn-skills" tabindex="0">
      <div class="skills-tab">
        <div>
          <h2 class="title">Skill comparison</h2>
          <p class="note">Each skill calculated as the main skill. Nothing is saved. Select a row to make it main.</p>
          <div class="table-wrap"><table id="compare" class="skeleton" aria-busy="true" aria-label="Calculating skill comparison">
            <tbody>${"<tr><td><span></span></td><td><span></span></td><td><span></span></td></tr>".repeat(5)}</tbody>
          </table></div>
        </div>
        <div>
          <h2 class="title">Skill gems</h2>
          <div class="groups" style="--n:${b.skills.length || 1};--k:${b.skills.filter(g => g.gems.length > 1).length}">${skills || "<p class=status>No skills</p>"}</div>
        </div>
      </div>
    </div>

    <div class="panel frame" id="tab-gear" role="tabpanel" aria-labelledby="tabbtn-gear" tabindex="0">
      <div class="gear-tab">
        <div><h2 class="title">Equipment</h2><div class="doll ${uiArt ? "art" : ""}" id="doll">${dollHtml(b)}</div></div>
        <div class="tooltip-pane" id="itemPane" aria-live="polite"></div>
        <div class="all-items"><h2 class="title">All items</h2><div class="tooltips">${allTooltips || "<p class=status>No items</p>"}</div></div>
      </div>
    </div>

    <div class="panel frame tree-tab" id="tab-passives" role="tabpanel" aria-labelledby="tabbtn-passives" tabindex="0">
      <div class="tree-view" id="treeView" tabindex="0" role="img" aria-label="Passive tree with ${esc(b.tree.allocated)} allocated nodes. Arrow keys move, plus and minus zoom.">
        <canvas id="treeCanvas"></canvas>
        <p class="tree-count"><b class="num">${esc(b.tree.allocated)}</b> points allocated</p>
        <div class="tree-tools">
          <button id="treeIn" type="button" aria-label="Zoom in" title="Zoom in (+)">+</button><button id="treeOut" type="button" aria-label="Zoom out" title="Zoom out (−)">−</button>
          <button id="treeFit" type="button">My nodes</button><button id="treeAsc" type="button" hidden>Ascendancy</button><button id="treeAll" type="button">Whole tree</button>
        </div>
        <div class="tree-tip" id="treeTip" hidden></div>
        <p class="status" id="treeStatus">Loading tree…</p>
      </div>
      ${nodeKinds || "<p class=status>No nodes. Re-import the build if PoB lost its tree.</p>"}
    </div>`;

  // Tab strip: click, or arrow keys / Home / End when a tab has focus.
  const tabBtns = [...document.querySelectorAll('.tabs [role="tab"]')];
  for (const t of tabBtns) t.onclick = () => setTab(t.dataset.tab);
  $(".tabs").onkeydown = e => {
    const i = tabBtns.indexOf(document.activeElement);
    if (i < 0) return;
    const j = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabBtns.length - 1 }[e.key];
    if (j === undefined) return;
    e.preventDefault();
    setTab(tabBtns[(j + tabBtns.length) % tabBtns.length].dataset.tab, true);
  };
  setTab(tab);

  // Gear: point at an item to read it, click to keep it shown.
  const wireDoll = () => {
    const pane = $("#itemPane");
    const show = slot => { pane.innerHTML = itemTooltip(b, b.items.find(i => i.slot === slot)); };
    for (const el of document.querySelectorAll(":is(.slot, .aslot)[data-slot]")) {
      el.onmouseenter = el.onfocus = () => show(el.dataset.slot);
      el.onmouseleave = el.onblur = () => show(gearPick);
      el.onclick = () => {
        gearPick = el.dataset.slot;
        for (const s of document.querySelectorAll(":is(.slot, .aslot)[data-slot]")) s.setAttribute("aria-pressed", String(s.dataset.slot === gearPick));
        show(gearPick);
      };
    }
    for (const btn of document.querySelectorAll(".weapon-sets button")) btn.onclick = () => {
      weaponSet = Number(btn.dataset.set);
      $("#doll").innerHTML = dollHtml(b);
      wireDoll();
    };
    show(gearPick);
  };
  wireDoll();

  for (const el of document.querySelectorAll(".node[data-id]")) el.onclick = () => treeFocus(Number(el.dataset.id));
  loadTree(b);

  const setMain = index => run("Recalculating…", async () =>
    show(await api(`/builds/${b.id}/main`, { method: "POST", body: JSON.stringify({ index: Number(index) }) })));
  $("#mainSkill").onchange = e => setMain(e.target.value);
  for (const el of document.querySelectorAll(":is(.group, .skillrow).pick:not(.main)")) el.onclick = () => setMain(el.dataset.index);

  loadCompare(b, setMain);

  // Stats filter: hide rows that do not match; hide a heading when none of its rows match.
  $("#statFilter").oninput = e => {
    const q = e.target.value.trim().toLowerCase();
    let head = null, any = false;
    const close = () => { if (head) head.hidden = q && !any; };
    for (const row of $("#stats").children) {
      if (row.classList.contains("sub")) { close(); head = row; any = false; continue; }
      const hit = !q || row.textContent.toLowerCase().includes(q);
      row.hidden = !hit; any ||= hit;
    }
    close();
  };

  $("#copy").onclick = () => run("Copying…", async () => {
    const { code } = await api(`/builds/${b.id}/code`);
    await navigator.clipboard.writeText(code);
    return "Code copied. Paste it into PoB with Import.";
  });
  if ($("#reimport")) $("#reimport").onclick = () =>
    run(`Importing latest ${b.character || b.name}…`, async () => show(await api(`/builds/${b.id}/reimport`, { method: "POST" })));
  $("#refresh").onclick = () => run("Recalculating…", async () => show(await api(`/builds/${b.id}/refresh`, { method: "POST" })));
  $("#del").onclick = () => confirm(`Delete ${b.name}?`) && run("Deleting…", async () => {
    await api(`/builds/${b.id}`, { method: "DELETE" });
    current = null;
    history.replaceState(null, "", location.pathname);
    $("#view").innerHTML = emptyState(`Deleted ${esc(b.name)}.`);
    await loadList();
  });
}

// Read-only: GET /compare runs every skill group as main without saving.
async function loadCompare(b, setMain) {
  let rows;
  try { rows = await api(`/builds/${b.id}/compare`); }
  catch (e) { if (current === b.id && $("#compare")) $("#compare").outerHTML = `<p id="compare" class="status err">Comparison failed: ${esc(e.message)}. Try Recalculate.</p>`; return; }
  if (current !== b.id || !$("#compare")) return;  // user moved to another build meanwhile
  compareRows = rows;
  drawCompare(b, setMain);
}

// Ledger columns: header label and how to read the sort value from a row.
const COLUMNS = [
  ["Skill", r => r.label], ["DPS", r => r.output.CombinedDPS], ["Hit", r => r.output.AverageHit],
  ["Casts/s", r => r.output.Speed], ["Crit", r => r.output.CritChance], ["Mana", r => r.output.ManaCost],
  ["DPS/mana", r => r.dps_per_mana], ["Supports", r => r.supports],
];
let compareRows = [];
let compareSort = { col: 1, dir: "descending" };  // server order is DPS, high first

// Order the ledger rows for the chosen column.
// rows: compare rows; get: reads the column value (number, string, or undefined/null/0 when PoB has none);
// dir: "ascending" | "descending". Return a new array, do not sort `rows` in place.
function sortRows(rows, get, dir) {
  // Rows with no value ("–") always sink to the bottom, whichever way the column sorts.
  const missing = v => v === undefined || v === null || v === 0 || v === "";
  const sign = dir === "ascending" ? 1 : -1;
  return rows.toSorted((a, b) => {
    const x = get(a), y = get(b);
    if (missing(x) || missing(y)) return missing(x) - missing(y);
    return sign * (typeof x === "string" ? x.localeCompare(y) : x - y);
  });
}

function drawCompare(b, setMain) {
  const dps = r => r.output.CombinedDPS || 0;
  const top = Math.max(...compareRows.map(dps), 1);
  const n = (v, d = 0) => v ? Number(v).toLocaleString("en-US", { maximumFractionDigits: d }) : "–";
  const rows = sortRows(compareRows, COLUMNS[compareSort.col][1], compareSort.dir);
  // DPS rank, shown with the game's gold number medallions (1 to 15) when the textures exist.
  const rank = new Map(compareRows.filter(dps).toSorted((x, y) => dps(y) - dps(x)).map((r, k) => [r, k + 1]));
  const medal = r => uiArt && rank.get(r) <= 15
    ? `<img class="rank" src="/api/ui-art/goldennumber${rank.get(r)}.png" alt="Rank ${rank.get(r)}" title="DPS rank ${rank.get(r)}">`
    : uiArt ? `<span class="rank"></span>` : "";  // keeps names in line with ranked rows
  // Keep labels in line when some skills (Thorns) have no picture and others do.
  const icon = r => skillIcon(b, r.label) || (b.icons?.skills ? '<span class="ico"></span>' : "");
  $("#compare").outerHTML = `<table id="compare" class="compare"><thead><tr>
      ${COLUMNS.map(([label], i) => `<th ${i === compareSort.col ? `aria-sort="${compareSort.dir}"` : ""}><button type="button" data-col="${i}">${label}</button></th>`).join("")}
    </tr></thead><tbody>${rows.map(r => `
      <tr class="${r.current ? "main" : "pick"} ${dps(r) ? "" : "zero"}" data-index="${r.index}" ${r.current ? `aria-current="true"` : `role="button" tabindex="0" title="Make main skill"`}>
        <td>${medal(r)}${icon(r)}${esc(r.label)}</td>
        <td class="bar"><i style="width:calc(${(dps(r) / top * 100).toFixed(1)}% - 1.2rem)"></i><b>${n(dps(r), 1)}</b></td>
        <td>${n(r.output.AverageHit, 1)}</td><td>${n(r.output.Speed, 2)}</td>
        <td>${r.output.CritChance ? n(r.output.CritChance, 1) + "%" : "–"}</td>
        <td>${n(r.output.ManaCost)}</td><td>${n(r.dps_per_mana, 1)}</td><td>${r.supports}</td>
      </tr>`).join("")}</tbody></table>`;
  for (const tr of document.querySelectorAll("table.compare tr.pick")) tr.onclick = () => setMain(tr.dataset.index);
  for (const btn of document.querySelectorAll("table.compare th button")) btn.onclick = () => {
    const col = Number(btn.dataset.col);
    // Same column flips direction; a new column starts high-to-low (A-to-Z for names).
    compareSort = col === compareSort.col
      ? { col, dir: compareSort.dir === "descending" ? "ascending" : "descending" }
      : { col, dir: col === 0 ? "ascending" : "descending" };
    drawCompare(b, setMain);
    $(`table.compare th button[data-col="${col}"]`).focus();
  };
}

function show(b) { current = b.id; render(b); loadList(); location.hash = b.id; }

// One action at a time: PoB is a single worker, so a second click would only queue behind the first.
let busy = false, statusTimer;
async function run(msg, fn) {
  if (busy) return;
  busy = true;
  clearTimeout(statusTimer);
  setStatus(msg);
  document.body.classList.add("busy");
  document.body.setAttribute("aria-busy", "true");
  for (const el of document.querySelectorAll("main button, main select, aside button")) el.disabled = true;
  try {
    setStatus((await fn()) || "Done.");
    statusTimer = setTimeout(() => setStatus(""), 4000);
  }
  catch (e) { setStatus(e.message, true); }
  finally {
    busy = false;
    document.body.classList.remove("busy");
    document.body.removeAttribute("aria-busy");
    for (const el of document.querySelectorAll("main button, main select, aside button")) el.disabled = false;
  }
}

async function loadList() {
  const list = await api("/builds");
  $("#builds").innerHTML = list.map(b => `
    <li data-id="${esc(b.id)}" class="${b.id === current ? "active" : ""}" role="button" tabindex="0" ${b.id === current ? `aria-current="true"` : ""}>
      ${portraitImg(b, "mini")}<span>${esc(b.name)}<small>${esc(classOf(b))}, level ${esc(b.level)}</small></span>
    </li>`).join("");
  for (const li of $("#builds").children)
    li.onclick = () => run("Loading…", async () => show(await api(`/builds/${li.dataset.id}`)));
}

async function loadAccount() {
  const a = await api("/account");
  const changed = a.connected !== connected;
  connected = a.connected;
  $("#acct").textContent = a.connected ? (a.username || "Connected") : "Not connected";
  $("#login").hidden = a.connected;
  $("#chars").hidden = $("#logout").hidden = !a.connected;
  // Show or hide "Import latest" on the open build.
  if (changed && current) api(`/builds/${current}`).then(render).catch(() => {});
  return a;
}

async function loadCharacters() {
  const chars = await api("/account/characters");
  chars.sort((a, b) => b.level - a.level);
  $("#charList").innerHTML = chars.map(c => `
    <li><div>${esc(c.name)}<small>${esc(c.class)} ${esc(c.level)}, ${esc(c.league)}</small></div>
    <button type="button" data-name="${esc(c.name)}">Import</button></li>`).join("");
  for (const b of $("#charList").querySelectorAll("button"))
    b.onclick = () => run(`Importing ${b.dataset.name}…`, async () =>
      show(await api(`/account/characters/${encodeURIComponent(b.dataset.name)}/import`, { method: "POST" })));
}

$("#login").onclick = () => run("Waiting for pathofexile.com login…", async () => {
  // Open the tab synchronously so the popup blocker allows it, then point it at GGG.
  const tab = window.open("about:blank");
  if (!tab) throw new Error("Popup blocked. Allow popups for this page and try again.");
  const { url } = await api("/account/login", { method: "POST" });
  tab.location = url;
  for (let i = 0; i < 150; i++) {          // up to 5 minutes
    await new Promise(r => setTimeout(r, 2000));
    if ((await loadAccount()).connected) return loadCharacters();
  }
  throw new Error("Login timed out.");
});
$("#chars").onclick = () => run("Loading characters…", loadCharacters);
$("#logout").onclick = () => run("Disconnecting…", async () => {
  await api("/account/logout", { method: "POST" });
  $("#charList").innerHTML = "";
  await loadAccount();
});

$("#import").onsubmit = e => {
  e.preventDefault();
  run("Calculating in PoB…", async () => {
    show(await api("/builds", { method: "POST", body: JSON.stringify({ name: $("#name").value, code: $("#code").value }) }));
    $("#code").value = ""; $("#name").value = "";
  });
};

window.addEventListener("hashchange", () => {
  const id = location.hash.slice(1);
  if (id && id !== current) run("Loading…", async () => show(await api(`/builds/${id}`)));
});

(async function boot() {
  const { ready, ui_art, loading, globes } = await api("/status").catch(() => ({ ready: false }));
  loadingArt = loading || [];
  globeArt = !!globes;
  // Game textures pulled from the local PoE2 install switch on the textured look.
  uiArt = !!ui_art;
  document.body.classList.toggle("game-art", uiArt);
  if (!current && $(".empty-state")) $("#view").innerHTML = emptyState(ready ? "Import a build or pick one on the left." : "Path of Building is starting…");
  setStatus(ready ? "PoB ready." : "PoB is starting…");
  if (!ready) return setTimeout(boot, 2000);
  portraitMap = await api("/portraits").catch(() => ({}));
  await loadList();
  loadAccount();
  if (location.hash.length > 1) run("Loading…", async () => show(await api(`/builds/${location.hash.slice(1)}`)));
})();
