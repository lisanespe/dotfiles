"""HTTP front for headless Path of Building. Standard library only."""
import base64
import hashlib
import json
import mimetypes
import os
import re
import subprocess
import threading
import time
import urllib.parse
import urllib.request
import zlib
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import account

POB_SRC = os.environ.get("POB_SRC", "/opt/pob/src")
DATA_DIR = Path(os.environ.get("DATA_DIR", "/data")) / "builds"
ICON_DIR = DATA_DIR.parent / "icons"
UI_DIR = Path(__file__).with_name("ui")
ART_DIR = Path(os.environ.get("POB_ART", "/opt/pob-art"))  # tree art decoded at image build
UI_ART_DIR = DATA_DIR.parent / "ui-art"  # PoE2 UI textures from the local game install (extract_ui_art.sh)
FONT_DIR = Path("/opt/fontin")  # Fontin, fetched at image build (not redistributable)
POB_ASSETS = Path(os.environ.get("POB_SRC", "/opt/pob/src")) / "Assets"  # PoB's UI pictures
PORT = int(os.environ.get("PORT", "8080"))
MARK = "@@POB@@"
DATA_DIR.mkdir(parents=True, exist_ok=True)
ICON_DIR.mkdir(parents=True, exist_ok=True)
# Python's table lacks woff2 on Alpine; serve the bundled UI fonts with their real type.
mimetypes.add_type("font/woff2", ".woff2")


class PobWorker:
    """One LuaJIT process holding PoB in memory. PoB is single-threaded, so requests are serialised."""

    def __init__(self):
        self.lock = threading.Lock()
        self.proc = None
        self.ready = threading.Event()

    def _start(self):
        started = time.monotonic()
        self.proc = subprocess.Popen(
            ["luajit", "bridge.lua"], cwd=POB_SRC, text=True, bufsize=1,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        )
        self._read()  # wait for the ready line
        print(f"PoB ready in {time.monotonic() - started:.1f}s", flush=True)
        self.ready.set()

    def _read(self):
        for line in self.proc.stdout:
            if line.startswith(MARK):
                return json.loads(line[len(MARK):])
        raise RuntimeError("PoB worker exited")

    def call(self, cmd, **kw):
        with self.lock:
            if self.proc is None or self.proc.poll() is not None:
                self.ready.clear()
                self._start()
            self.proc.stdin.write(json.dumps({"cmd": cmd, **kw}) + "\n")
            reply = self._read()
        if not reply["ok"]:
            raise ValueError(reply["error"])
        return reply["data"]


worker = PobWorker()


def fetch_text(url):
    req = urllib.request.Request(url, headers={"User-Agent": "pob-headless"})
    with urllib.request.urlopen(req, timeout=15) as r:
        return r.read().decode().strip()


def resolve_link(text):
    """Turn a build-sharing link into the raw export code."""
    if m := re.match(r"https?://pobb\.in/([\w-]+)", text):
        return fetch_text(f"https://pobb.in/{m[1]}/raw")
    if m := re.match(r"https?://pastebin\.com/(?:raw/)?(\w+)", text):
        return fetch_text(f"https://pastebin.com/raw/{m[1]}")
    raise ValueError("unsupported link: use a pobb.in or pastebin link, or paste the code")


def decode_code(text):
    """PoB export code = URL-safe base64 of zlib-compressed build XML."""
    text = text.strip()
    if text.startswith("http"):
        text = resolve_link(text)
    if not text.startswith("<"):
        try:
            raw = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
            text = zlib.decompress(raw).decode()
        except (ValueError, zlib.error):
            raise ValueError("not a valid PoB code") from None
    # PoB loads garbage as an empty default build, so reject it here instead.
    if "<PathOfBuilding" not in text[:500]:
        raise ValueError("not a Path of Building export")
    return text


def slugify(name):
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:60] or "build"


def build_paths(build_id):
    if not re.fullmatch(r"[a-z0-9-]+", build_id):
        raise ValueError("bad build id")
    base = DATA_DIR / build_id
    return base.with_suffix(".xml"), base.with_suffix(".json"), base.with_suffix(".code")


def encode_code(xml):
    return base64.urlsafe_b64encode(zlib.compress(xml.encode())).decode()


def store_build(name, xml, code, summary):
    build_id = slugify(name)
    xml_p, json_p, code_p = build_paths(build_id)
    summary.update(id=build_id, name=name, saved=int(time.time()))
    xml_p.write_text(xml)
    code_p.write_text(code.strip())
    json_p.write_text(json.dumps(summary))
    return summary


def save_build(name, code):
    xml = decode_code(code)
    summary = worker.call("load", xml=xml, name=name)
    if not name:
        name = f"{summary.get('ascendancy') or summary.get('class')} lvl {summary.get('level')}"
    return store_build(name, xml, code, summary)


def cache_icon(url):
    """Download a GGG item or gem picture once; return the local path the UI loads.
    Only GGG's CDN is fetched, so a crafted character can't point the server elsewhere."""
    if not url or urllib.parse.urlparse(url).hostname != "web.poecdn.com":
        return None
    name = hashlib.sha1(url.encode()).hexdigest()[:20] + ".png"
    path = ICON_DIR / name
    if not path.exists():
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "pob-headless"})
            with urllib.request.urlopen(req, timeout=15) as r:
                path.write_bytes(r.read())
        except OSError:
            return None  # no picture is fine; the build still imports
    return f"/api/icons/{name}"


def character_icons(char):
    """Pictures keyed the way PoB names things: items by PoB's item name, skills by gem name."""
    items, skills = {}, {}
    for it in char.get("equipment", []):
        # PoB names rares and uniques "Name, Base"; magic and normal items by their type line.
        key = f"{it['name']}, {it.get('baseType') or it['typeLine']}" if it.get("name") else it.get("typeLine")
        if key and (icon := cache_icon(it.get("icon"))):
            items[key] = {"src": icon, "w": it.get("w", 1), "h": it.get("h", 1)}
    for sk in char.get("skills", []):
        if sk.get("typeLine") and (icon := cache_icon(sk.get("icon"))):
            skills[sk["typeLine"]] = icon
    return {"items": items, "skills": skills}


# Fields a build keeps across recalculation and main-skill changes.
CARRY = ("character", "icons")


def import_character(name, build_name=None):
    char = account.character(name)
    summary = worker.call("import_character", character=char)
    xml = summary.pop("xml")
    summary["character"] = name  # remembered so the build can pull fresh data later
    summary["icons"] = character_icons(char)
    return store_build(build_name or name, xml, encode_code(xml), summary)


def reimport_build(build_id):
    """Pull the character's current gear, tree and gems from the account.
    Keeps the build's name and, when the skill still exists, its main skill."""
    _, json_p, _ = build_paths(build_id)
    old = json.loads(json_p.read_text())
    # Builds imported before "character" was stored: their name is the character name.
    char = old.get("character") or old["name"]
    old_main = next((g["label"] for g in old.get("skills", []) if g.get("main")), None)
    summary = import_character(char, old["name"])
    labels = [g.get("label") for g in summary["skills"]]
    if old_main in labels and not summary["skills"][labels.index(old_main)].get("main"):
        summary = set_main_skill(summary["id"], labels.index(old_main) + 1)
    return summary


def list_characters():
    keys = ("name", "class", "level", "league")
    return [{k: c.get(k) for k in keys} for c in account.characters()]


def refresh_build(build_id):
    xml_p, json_p, _ = build_paths(build_id)
    old = json.loads(json_p.read_text())
    summary = worker.call("load", xml=xml_p.read_text(), name=old["name"])
    summary.update(id=build_id, name=old["name"], saved=int(time.time()))
    summary.update({k: old[k] for k in CARRY if k in old})
    json_p.write_text(json.dumps(summary))
    return summary


def set_main_skill(build_id, index):
    xml_p, json_p, _ = build_paths(build_id)
    old = json.loads(json_p.read_text())
    summary = worker.call("set_main", xml=xml_p.read_text(), name=old["name"], index=int(index))
    xml = summary.pop("xml")
    summary.update({k: old[k] for k in CARRY if k in old})
    # Code is regenerated too, so "Copy PoB code" carries the new main skill.
    return store_build(old["name"], xml, encode_code(xml), summary)


def rank_skills(rows):
    """Order compare rows for display. Each row: {index, label, current, supports, output}.
    output holds AverageHit, Speed, CritChance, TotalDPS, TotalDot, CombinedDPS, ManaCost
    (a key is missing when PoB gives no number for that skill)."""
    # CombinedDPS, not TotalDPS: it caps skills like Living Bomb that can't repeat
    # on one target and adds burns. Zero-damage skills (auras, minions, buffs) sort
    # last instead of being dropped, so nothing silently disappears.
    for row in rows:
        out = row["output"]
        dps, cost = out.get("CombinedDPS", 0), out.get("ManaCost", 0)
        row["dps_per_mana"] = round(dps / cost, 2) if cost else None
    return sorted(rows, key=lambda r: -r["output"].get("CombinedDPS", 0))


def compare_skills(build_id):
    """Read-only: the stored XML, JSON and code are not touched."""
    xml_p, json_p, _ = build_paths(build_id)
    name = json.loads(json_p.read_text())["name"]
    return rank_skills(worker.call("compare", xml=xml_p.read_text(), name=name))


def tree_layout(build_id):
    """Whole-tree geometry for the build's tree version. Same for every build on
    that version, so it is calculated once and kept on disk (about 1 MB)."""
    xml_p, json_p, _ = build_paths(build_id)
    version = json.loads(json_p.read_text())["tree"].get("version") or "unknown"
    cache = DATA_DIR.parent / f"tree-{re.sub(r'[^0-9A-Za-z_.-]', '_', str(version))}.json"
    if not cache.exists():
        cache.write_text(json.dumps(worker.call("tree_layout", xml=xml_p.read_text()), separators=(",", ":")))
    return cache.read_bytes()


def portraits():
    """Class and ascendancy portraits from the newest tree art: {name: url}."""
    versions = sorted((d for d in ART_DIR.glob("*_*") if d.is_dir()), key=lambda d: [int(x) for x in d.name.split("_")])
    if not versions:
        return {}
    art = json.loads((versions[-1] / "art.json").read_text())
    return {name: f"/api/art/{versions[-1].name}/{file}" for name, file in art.get("@portraits", {}).items()}


def list_builds():
    out = []
    for p in sorted(DATA_DIR.glob("*.json")):
        s = json.loads(p.read_text())
        out.append({k: s.get(k) for k in ("id", "name", "class", "ascendancy", "level", "saved")})
    return sorted(out, key=lambda b: -b["saved"])


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(UI_DIR), **kw)

    def _json(self, obj, status=HTTPStatus.OK):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _file(self, path, ctype, max_age=86400):
        body = path.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", f"max-age={max_age}")
        self.end_headers()
        self.wfile.write(body)

    def _icon(self, name):
        if not re.fullmatch(r"[0-9a-f]{20}\.png", name):
            raise FileNotFoundError
        body = (ICON_DIR / name).read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "image/png")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "max-age=31536000, immutable")  # name is a hash of the source URL
        self.end_headers()
        self.wfile.write(body)

    def _route(self, method):
        parts = [urllib.parse.unquote(p) for p in self.path.split("?")[0].split("/") if p]
        if not parts or parts[0] != "api":
            return False
        try:
            match method, parts[1:]:
                case "GET", ["status"]:
                    self._json({
                        "ready": worker.ready.is_set(), "ui_art": (UI_ART_DIR / "ornatetopleft.png").exists(),
                        "globes": (UI_ART_DIR / "globe-life.webp").exists(),
                        "loading": sorted(p.name for p in UI_ART_DIR.glob("loading-*") if p.suffix in (".png", ".webp")),
                    })
                case "GET", ["portraits"]:
                    self._json(portraits())
                case "GET", ["builds"]:
                    self._json(list_builds())
                case "GET", ["builds", bid]:
                    self._json(json.loads(build_paths(bid)[1].read_text()))
                case "GET", ["builds", bid, "compare"]:
                    self._json(compare_skills(bid))
                case "GET", ["builds", bid, "tree"]:
                    body = tree_layout(bid)
                    self.send_response(HTTPStatus.OK)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                case "GET", ["art", ver, name] if re.fullmatch(r"\d+_\d+", ver) and re.fullmatch(r"[\w.-]+\.(webp|json)", name):
                    self._file(ART_DIR / ver / name, "image/webp" if name.endswith(".webp") else "application/json")
                case "GET", ["ui-art", name] if re.fullmatch(r"[a-z0-9_-]+\.(png|webp)", name):
                    self._file(UI_ART_DIR / name, "image/webp" if name.endswith(".webp") else "image/png")
                case "GET", ["fonts", name] if re.fullmatch(r"Fontin-[A-Za-z]+\.otf", name):
                    self._file(FONT_DIR / name, "font/otf", 31536000)
                case "GET", ["pob-assets", name] if re.fullmatch(r"[\w-]+\.png", name):
                    self._file(POB_ASSETS / name, "image/png")
                case "GET", ["icons", icon]:
                    self._icon(icon)
                case "GET", ["builds", bid, "code"]:
                    self._json({"code": build_paths(bid)[2].read_text()})
                case "POST", ["builds"]:
                    length = int(self.headers.get("Content-Length", 0))
                    body = json.loads(self.rfile.read(length) or b"{}")
                    self._json(save_build(body.get("name", "").strip(), body["code"]))
                case "POST", ["builds", bid, "main"]:
                    length = int(self.headers.get("Content-Length", 0))
                    self._json(set_main_skill(bid, json.loads(self.rfile.read(length))["index"]))
                case "POST", ["builds", bid, "reimport"]:
                    self._json(reimport_build(bid))
                case "POST", ["builds", bid, "refresh"]:
                    self._json(refresh_build(bid))
                case "GET", ["account"]:
                    self._json(account.status())
                case "POST", ["account", "login"]:
                    self._json({"url": account.login_url()})
                case "POST", ["account", "logout"]:
                    account.logout()
                    self._json(account.status())
                case "GET", ["account", "characters"]:
                    self._json(list_characters())
                case "POST", ["account", "characters", name, "import"]:
                    self._json(import_character(name))
                case "DELETE", ["builds", bid]:
                    for p in build_paths(bid):
                        p.unlink(missing_ok=True)
                    self._json({"deleted": bid})
                case _:
                    self._json({"error": "not found"}, HTTPStatus.NOT_FOUND)
        except account.NotConnected as e:
            self._json({"error": str(e)}, HTTPStatus.UNAUTHORIZED)
        except FileNotFoundError:
            self._json({"error": "build not found"}, HTTPStatus.NOT_FOUND)
        except (ValueError, KeyError, zlib.error, OSError) as e:
            self._json({"error": str(e)}, HTTPStatus.BAD_REQUEST)
        return True

    def do_GET(self):
        if not self._route("GET"):
            super().do_GET()

    def do_POST(self):
        self._route("POST")

    def do_DELETE(self):
        self._route("DELETE")


if __name__ == "__main__":
    # Warm PoB up in the background so the first import is fast.
    threading.Thread(target=worker.call, args=("ping",), daemon=True).start()
    account.start_callback_server()
    print(f"listening on :{PORT}, OAuth callback on :{account.CALLBACK_PORT}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
