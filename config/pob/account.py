"""Link a Path of Exile account through GGG's OAuth 2 API (PKCE).

Uses the same public client and localhost redirect as PoB desktop, so no app
registration is needed. Set POE_CLIENT_ID if you register your own client.
Tokens are stored in DATA_DIR/account.json (mode 0600).
"""
import base64
import hashlib
import json
import os
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

CLIENT_ID = os.environ.get("POE_CLIENT_ID", "pob")
CALLBACK_PORT = int(os.environ.get("POE_CALLBACK_PORT", "49082"))
REDIRECT_URI = f"http://localhost:{CALLBACK_PORT}"
SCOPES = "account:profile account:characters"
AUTH_URL = "https://www.pathofexile.com/oauth/authorize"
TOKEN_URL = "https://www.pathofexile.com/oauth/token"
API = "https://api.pathofexile.com"
REALM = "poe2"
USER_AGENT = "OAuth pob-headless/1.0"
TOKEN_FILE = Path(os.environ.get("DATA_DIR", "/data")) / "account.json"


class ApiError(ValueError):
    pass


class NotConnected(ApiError):
    def __init__(self):
        super().__init__("account not connected")


_lock = threading.Lock()
_pending = {}  # OAuth state -> PKCE code verifier, for logins in progress


def _b64(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _request(url, form=None, token=None):
    headers = {"User-Agent": USER_AGENT}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = urllib.parse.urlencode(form).encode() if form else None
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data, headers), timeout=20) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        if e.code == 401:
            raise NotConnected() from None
        if e.code == 429:
            raise ApiError(f"rate limited by GGG, retry in {e.headers.get('Retry-After', '?')}s") from None
        raise ApiError(f"GGG API {e.code}: {e.read()[:200].decode(errors='replace')}") from None


def _save(tok):
    data = {
        "access_token": tok["access_token"],
        "refresh_token": tok.get("refresh_token"),
        "expires_at": int(time.time()) + int(tok.get("expires_in", 0)),
        "username": tok.get("username"),
    }
    fd = os.open(TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(data, f)
    return data


def _load():
    try:
        return json.loads(TOKEN_FILE.read_text())
    except FileNotFoundError:
        raise NotConnected() from None


def _access_token(force_refresh=False):
    with _lock:
        tok = _load()
        if force_refresh or tok["expires_at"] - 60 < time.time():
            if not tok.get("refresh_token"):
                raise NotConnected()
            new = _request(TOKEN_URL, form={
                "client_id": CLIENT_ID, "grant_type": "refresh_token", "refresh_token": tok["refresh_token"],
            })
            new.setdefault("username", tok.get("username"))
            tok = _save(new)
        return tok["access_token"]


def _get(path):
    try:
        return _request(API + path, token=_access_token())
    except NotConnected:
        # Access token rejected early: refresh once, then give up.
        return _request(API + path, token=_access_token(force_refresh=True))


def login_url():
    verifier = _b64(secrets.token_bytes(32))
    state = secrets.token_hex(16)
    with _lock:
        _pending.clear()  # only the newest login attempt is valid
        _pending[state] = verifier
    query = urllib.parse.urlencode({
        "client_id": CLIENT_ID, "response_type": "code", "scope": SCOPES, "state": state,
        "redirect_uri": REDIRECT_URI,
        "code_challenge": _b64(hashlib.sha256(verifier.encode()).digest()), "code_challenge_method": "S256",
    }, quote_via=urllib.parse.quote)
    return f"{AUTH_URL}?{query}"


def finish_login(code, state):
    with _lock:
        verifier = _pending.pop(state, None)
    if not verifier:
        raise ApiError("login expired or state mismatch: start again")
    tok = _request(TOKEN_URL, form={
        "client_id": CLIENT_ID, "grant_type": "authorization_code", "code": code,
        "redirect_uri": REDIRECT_URI, "scope": SCOPES, "code_verifier": verifier,
    })
    return _save(tok)


def status():
    try:
        tok = _load()
    except NotConnected:
        return {"connected": False}
    return {"connected": True, "username": tok.get("username")}


def logout():
    TOKEN_FILE.unlink(missing_ok=True)


def characters():
    return _get(f"/character/{REALM}").get("characters", [])


def character(name):
    return _get(f"/character/{REALM}/{urllib.parse.quote(name)}")["character"]


PAGE = """<!DOCTYPE html><meta charset="utf-8"><title>PoB login</title>
<body style="font:16px system-ui;background:#0f0e0c;color:#d8d0c0;display:grid;place-items:center;height:90vh">
<p>{}</p></body>"""


class _CallbackHandler(BaseHTTPRequestHandler):
    """Receives GGG's redirect after the user approves access."""

    def do_GET(self):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        if "code" in q:
            try:
                tok = finish_login(q["code"][0], q.get("state", [""])[0])
                msg = f"Connected as {tok.get('username') or 'your account'}. You can close this tab."
            except ApiError as e:
                msg = f"Login failed: {e}"
        elif "error" in q:
            msg = f"Login refused: {q.get('error_description', q['error'])[0]}"
        else:
            self.send_error(404)
            return
        body = PAGE.format(msg.replace("<", "&lt;")).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def start_callback_server():
    server = ThreadingHTTPServer(("0.0.0.0", CALLBACK_PORT), _CallbackHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
