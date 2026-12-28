---@diagnostic disable: undefined-global
-- Long-lived PoB worker. Run from PoB's src/ directory with LuaJIT.
-- Protocol: one JSON request per stdin line, one reply per stdout line
-- prefixed with MARK. PoB itself prints to stdout, so the prefix separates
-- our replies from its log noise.
package.path = "../runtime/lua/?.lua;../runtime/lua/?/init.lua;" .. package.path

dofile("HeadlessWrapper.lua")

local json = require("dkjson")
local MARK = "@@POB@@"

local function strip(s)
	if type(s) ~= "string" then return s end
	return (s:gsub("%^x%x%x%x%x%x%x", ""):gsub("%^%d", ""))
end

-- Sidebar stats, exactly as the desktop app lists them.
local function sidebar()
	local out = {}
	for _, line in ipairs(build.controls.statBox.list) do
		if line[1] then
			out[#out + 1] = { label = strip(line[1]):gsub(":$", ""), value = strip(line[2]) }
		end
	end
	return out
end

local function numbers(t)
	local out = {}
	for k, v in pairs(t or {}) do
		if type(v) == "number" and v == v and v ~= math.huge and v ~= -math.huge then out[k] = v end
	end
	return out
end

local function skills()
	local out = {}
	for i, group in ipairs(build.skillsTab.socketGroupList) do
		local gems = {}
		for _, gem in ipairs(group.gemList) do
			-- Skills granted by items (e.g. Thorns) have no nameSpec, only a granted effect.
			local name = gem.nameSpec ~= "" and gem.nameSpec or (gem.grantedEffect and gem.grantedEffect.name) or "?"
			-- Gem colour as the game shows it: 1 strength (red), 2 dexterity (green), 3 intelligence (blue).
			local effect = gem.grantedEffect or (gem.gemData and gem.gemData.grantedEffect) or {}
			gems[#gems + 1] = {
				name = name, level = gem.level, quality = gem.quality, enabled = gem.enabled ~= false,
				color = ({ "red", "green", "blue" })[effect.color] or "white", support = effect.support or nil,
			}
		end
		out[#out + 1] = {
			label = group.displayLabel or group.label, slot = group.slot,
			enabled = group.enabled ~= false, main = (i == build.mainSocketGroup), gems = gems,
		}
	end
	return out
end

-- Mod lines as PoB's item tooltip prints them (rolled values, colour codes removed).
local function modLines(lines)
	local out = {}
	for _, modLine in ipairs(lines or {}) do
		local text = itemLib.formatModLine(modLine)
		if text then
			out[#out + 1] = {
				text = strip(text),
				fractured = modLine.fractured or nil, crafted = modLine.crafted or nil,
				desecrated = modLine.desecrated or nil, corrupted = modLine.corrupted or nil,
			}
		end
	end
	return out
end

-- Property lines under the item name, as the game tooltip shows them:
-- {label, value, colour hint}. A line with only a label is the item class.
local function itemProps(item)
	local out = {}
	local base = item.base or {}
	if base.type then out[#out + 1] = { base.type } end
	if (item.quality or 0) > 0 then out[#out + 1] = { "Quality", "+" .. item.quality .. "%" } end
	local a = item.armourData
	if a then
		for _, k in ipairs({ { "Armour", "Armour" }, { "Evasion", "Evasion Rating" }, { "EnergyShield", "Energy Shield" }, { "Ward", "Runic Ward" } }) do
			if (a[k[1]] or 0) > 0 then out[#out + 1] = { k[2], tostring(a[k[1]]) } end
		end
	end
	local w = item.weaponData and item.weaponData[1]
	if w and w.AttackRate then
		if w.PhysicalMin then out[#out + 1] = { "Physical Damage", w.PhysicalMin .. "-" .. w.PhysicalMax } end
		for _, el in ipairs({ "Fire", "Cold", "Lightning", "Chaos" }) do
			if w[el .. "Min"] then out[#out + 1] = { el .. " Damage", w[el .. "Min"] .. "-" .. w[el .. "Max"], el:lower() } end
		end
		if w.CritChance then out[#out + 1] = { "Critical Hit Chance", string.format("%.2f%%", w.CritChance) } end
		out[#out + 1] = { "Attacks per Second", string.format("%.2f", w.AttackRate) }
	end
	return out
end

-- Slots every character has; an empty one is listed so gaps are visible.
local MAIN_SLOTS = {
	"Weapon 1", "Weapon 2", "Helmet", "Body Armour", "Gloves", "Boots", "Amulet", "Ring 1", "Ring 2", "Belt",
	"Flask 1", "Flask 2", "Charm 1", "Charm 2", "Charm 3",
}

local function items()
	local out, filled = {}, {}
	for _, slot in ipairs(build.itemsTab.orderedSlots) do
		local item = slot.selItemId and build.itemsTab.items[slot.selItemId]
		if item then
			filled[slot.slotName] = item
			out[#out + 1] = {
				slot = slot.slotName, name = item.name, rarity = item.rarity, raw = item:BuildRaw(),
				corrupted = item.corrupted or nil, title = item.title, baseName = item.baseName,
				props = itemProps(item), ilvl = item.itemLevel,
				req = item.requirements and {
					level = item.requirements.level, str = item.requirements.strMod or item.requirements.str,
					dex = item.requirements.dexMod or item.requirements.dex, int = item.requirements.intMod or item.requirements.int,
				} or nil,
				enchants = modLines(item.enchantModLines), runes = modLines(item.runeModLines),
				implicits = modLines(item.implicitModLines), explicits = modLines(item.explicitModLines),
			}
		end
	end
	local empty = {}
	local main = filled["Weapon 1"]
	-- A two-handed weapon blocks the off-hand: that slot is not a gap.
	local twoHanded = main and main.base and main.base.tags and main.base.tags.twohand
	for _, name in ipairs(MAIN_SLOTS) do
		local slot = build.itemsTab.slots[name]
		local shown = slot and (not slot.shown or slot:shown())
		if not filled[name] and shown and not (name == "Weapon 2" and twoHanded) then
			empty[#empty + 1] = name
		end
	end
	return out, empty
end

local function tree()
	local spec = build.spec
	local keystones, notables, nodes, count = {}, {}, {}, 0
	for id, node in pairs(spec.allocNodes) do
		count = count + 1
		-- Attribute nodes take the stat chosen in game (e.g. +5 Intelligence) from hashOverrides.
		local shown = spec.hashOverrides and spec.hashOverrides[id] or node
		if node.type == "Keystone" then keystones[#keystones + 1] = shown.dn
		elseif node.type == "Notable" then notables[#notables + 1] = shown.dn end
		nodes[#nodes + 1] = {
			id = id, name = shown.dn, type = node.type, stats = shown.sd or {},
			ascendancy = node.ascendancyName, weaponSet = (node.allocMode or 0) > 0 and node.allocMode or nil,
			-- Quest reward picks: the game marks the chosen option with a gold number.
			variant = node.isQuestReward and spec.hashOverrides and spec.hashOverrides[id] and spec.hashOverrides[id].variantIndex or nil,
		}
	end
	table.sort(keystones); table.sort(notables)
	table.sort(nodes, function(a, b) return a.name < b.name end)
	return {
		allocated = count, keystones = keystones, notables = notables, nodes = nodes,
		version = spec.treeVersion,
	}
end

-- Geometry of the whole tree for drawing: every node's position and every link.
-- Links between two nodes on the same orbit of the same group are arcs in game;
-- they carry {id, id, radius, sweep} so the client can draw the arc.
local function treeLayout()
	-- spec.nodes, not tree.nodes: only the spec's copies carry the `linked` lists.
	local tree, specNodes = build.spec.tree, build.spec.nodes
	local nodes, links = {}, {}
	local function drawn(node)
		return node and node.x and node.type ~= "OnlyImage" and node.type ~= "Mastery"
	end
	for id, node in pairs(specNodes) do
		if drawn(node) then
			-- Art: icon and frame sprite names, and PoB's target sizes (drawn at 2x, centred).
			local size = node.targetSize or {}
			nodes[#nodes + 1] = {
				id = id, x = math.floor(node.x + 0.5), y = math.floor(node.y + 0.5), type = node.type,
				name = node.dn, stats = node.sd, ascendancy = node.ascendancyName,
				icon = node.icon, overlay = node.overlay, quest = node.isQuestReward or nil,
				size = size.width, osize = size.overlay and size.overlay.width or nil,
				nsize = size.number and size.number.width or nil,
			}
		end
	end
	-- Links, built the way PoB's BuildConnector does: a connection with an orbit
	-- value is an arc of that orbit's radius between two different groups; two nodes
	-- on the same orbit of one group are an arc around the group; anything else is
	-- straight. Arcs carry {a, b, orbit, radius, centreX, centreY}.
	local seen = {}
	local function addLink(node, other, orbit)
		if not (drawn(node) and drawn(other)) or node.ascendancyName ~= other.ascendancyName
			or node.type == "ClassStart" or other.type == "ClassStart" then return end
		local key = math.min(node.id, other.id) .. ":" .. math.max(node.id, other.id)
		if seen[key] then return end
		seen[key] = true
		local link = { node.id, other.id }
		local r = orbit and orbit ~= 0 and tree.orbitRadii[math.abs(orbit) + 1]
		if r then
			local dx, dy = other.x - node.x, other.y - node.y
			local dist = math.sqrt(dx * dx + dy * dy)
			if dist < r * 2 then
				local perp = math.sqrt(r * r - dist * dist / 4) * (orbit > 0 and 1 or -1)
				link[3], link[4] = math.abs(orbit), r
				link[5] = node.x + dx / 2 + perp * (dy / dist)
				link[6] = node.y + dy / 2 - perp * (dx / dist)
			end
		elseif node.group and node.group == other.group and node.o == other.o and (node.o or 0) > 0 then
			link[3], link[4], link[5], link[6] = node.o, tree.orbitRadii[node.o + 1], node.group.x, node.group.y
		end
		links[#links + 1] = link
	end
	for id, node in pairs(specNodes) do
		for _, c in ipairs((tree.nodes[id] or {}).connections or {}) do
			if specNodes[c.id] then addLink(node, specNodes[c.id], c.orbit) end
		end
	end
	for _, node in pairs(specNodes) do
		for _, other in ipairs(node.linked or {}) do addLink(node, other, nil) end
	end
	-- Group backgrounds (the stone discs behind clusters).
	local groups = {}
	for _, group in pairs(tree.groups) do
		local bg = group.background
		if bg and bg.image then
			groups[#groups + 1] = {
				x = math.floor((group.x + (bg.offsetX or 0)) + 0.5), y = math.floor((group.y + (bg.offsetY or 0)) + 0.5),
				image = bg.image, half = bg.isHalfImage and true or nil,
			}
		end
	end
	-- Class and ascendancy pictures: {name, image, x, y, w, h}, drawn w x h at 2x around x, y.
	local pictures = {}
	for _, class in pairs(tree.classes) do
		if class.background then
			pictures[#pictures + 1] = { class = class.name, image = class.background.image,
				x = class.background.x, y = class.background.y, w = class.background.width, h = class.background.height }
		end
		for _, asc in pairs(class.classes or {}) do
			if asc.background then
				pictures[#pictures + 1] = { ascendancy = asc.name or asc.id, image = asc.background.image,
					x = asc.background.x, y = asc.background.y, w = asc.background.width, h = asc.background.height }
			end
		end
	end
	return { version = build.spec.treeVersion, nodes = nodes, links = links, groups = groups, pictures = pictures }
end

local function summary()
	local itemList, emptySlots = items()
	return {
		class = build.spec.curClassName,
		ascendancy = build.spec.curAscendClassName,
		level = build.characterLevel,
		sidebar = sidebar(),
		output = numbers(build.calcsTab.mainOutput),
		skills = skills(),
		items = itemList,
		emptySlots = emptySlots,
		tree = tree(),
	}
end

local handlers = {
	ping = function() return { pong = true } end,
	tree_layout = function(req)
		if req.xml then loadBuildFromXML(req.xml, "layout") end
		return treeLayout()
	end,
	-- `character` is the "character" object from GET /character/poe2/<name>.
	-- Same calls the desktop Import tab makes after its own download.
	import_character = function(req)
		newBuild()
		build.importTab:ImportPassiveTreeAndJewels(req.character)
		build.importTab:ImportItemsAndSkills(req.character)
		runCallback("OnFrame")
		local out = summary()
		out.xml = build:SaveDB("code")
		return out
	end,
	-- Same effect as the "Main skill" dropdown in the desktop sidebar.
	set_main = function(req)
		loadBuildFromXML(req.xml, req.name or "build")
		if not build.skillsTab.socketGroupList[req.index] then error("no skill group " .. tostring(req.index)) end
		build.mainSocketGroup = req.index
		build.modFlag = true
		build.buildFlag = true
		runCallback("OnFrame")
		local out = summary()
		out.xml = build:SaveDB("code")
		return out
	end,
	-- Calculates every skill group as main skill, one after another. Nothing is
	-- saved: the build lives only in this worker's memory until the next load.
	compare = function(req)
		loadBuildFromXML(req.xml, req.name or "build")
		runCallback("OnFrame")
		local original = build.mainSocketGroup
		local rows = {}
		for i, group in ipairs(build.skillsTab.socketGroupList) do
			build.mainSocketGroup = i
			build.modFlag = true
			build.buildFlag = true
			runCallback("OnFrame")
			local o = build.calcsTab.mainOutput
			rows[#rows + 1] = {
				index = i, label = group.displayLabel or group.label, current = (i == original),
				supports = #group.gemList - 1, output = numbers({
					AverageHit = o.AverageHit, Speed = o.Speed, CritChance = o.CritChance,
					TotalDPS = o.TotalDPS, TotalDot = o.TotalDot, CombinedDPS = o.CombinedDPS, ManaCost = o.ManaCost,
				}),
			}
		end
		return rows
	end,
	load = function(req)
		loadBuildFromXML(req.xml, req.name or "build")
		runCallback("OnFrame")
		return summary()
	end,
}

io.stdout:write(MARK, json.encode({ ok = true, ready = true }), "\n"); io.stdout:flush()

for line in io.stdin:lines() do
	local req = json.decode(line)
	local handler = req and handlers[req.cmd]
	local ok, res
	if handler then
		ok, res = pcall(handler, req)
	else
		ok, res = false, "unknown command"
	end
	local reply = ok and { ok = true, data = res } or { ok = false, error = tostring(res) }
	io.stdout:write(MARK, json.encode(reply), "\n"); io.stdout:flush()
end
