"""本地 HTTP 路由、输入约束和浏览器隔离。"""

import http.client
import json
import re
import socket
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit

from . import VERSION
from .config import MODELS, normalize_cookie
from .history import ID
from .upstream import ApiError, describe

MAX_REQUEST = 1024 * 1024
MAX_MESSAGE = 100000
MARKER = "X-OI-Client"
CSP = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
       "font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; "
       "frame-ancestors 'none'; form-action 'none'; object-src 'none'")
ASSETS = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
          ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
          ".woff2": "font/woff2", ".svg": "image/svg+xml"}
DETAIL = re.compile(r"/api/conversations/([0-9]{1,24})\Z")
DELETE = re.compile(r"/api/conversations/([0-9]{1,24})/delete\Z")
STREAM = re.compile(r"/api/stream/([0-9]{1,24})\Z")
CANCEL = re.compile(r"/api/cancel/([0-9]{1,24})\Z")


def model_id(value):
    if type(value) not in {str, int} or str(value) not in MODELS:
        raise ApiError(400, "不支持这个模型 ID。")
    return str(value)


def numeric_id(value, nullable=False):
    if value is None and nullable:
        return None
    if type(value) not in {str, int} or not ID.fullmatch(str(value)):
        raise ApiError(400, "消息或对话 ID 格式不正确。")
    return int(value)


def send_payload(body, fallback):
    data = {"model_id": model_id(body.get("model_id", fallback))}
    if "regenerate_message_id" in body:
        if set(body) - {"regenerate_message_id", "model_id"}:
            raise ApiError(400, "重新生成请求包含不支持的字段。")
        data["regenerate_message_id"] = numeric_id(body["regenerate_message_id"])
    else:
        if set(body) - {"content", "conversation_id", "model_id", "attachment_ids"}:
            raise ApiError(400, "发送请求包含不支持的字段。")
        if body.get("attachment_ids", []) != []:
            raise ApiError(400, "当前版本不支持发送附件。")
        text = body.get("content")
        if not isinstance(text, str) or not text.strip() or len(text) > MAX_MESSAGE:
            raise ApiError(400, "消息不能为空，且最多允许 100000 个字符。")
        try:
            text.encode("utf-8")
        except UnicodeError:
            raise ApiError(400, "消息包含无效字符。") from None
        data.update(content=text, attachment_ids=[],
                    conversation_id=numeric_id(body.get("conversation_id"), nullable=True))
    return data


class LocalServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, port, config, upstream, static, demo=False):
        self.config, self.upstream, self.static = config, upstream, static.resolve()
        self.demo = demo
        super().__init__(("127.0.0.1", port), Handler)
        port = self.server_port
        self.hosts = {"127.0.0.1:" + str(port), "localhost:" + str(port)}
        if port == 80:
            self.hosts.update({"127.0.0.1", "localhost"})

    def get_request(self):
        conn, addr = super().get_request()
        conn.settimeout(20)
        return conn, addr


class Handler(BaseHTTPRequestHandler):
    server_version = "OIDebugLocal/" + VERSION
    sys_version = ""

    def log_message(self, fmt, *args):
        # 本地日志不记录 URL、对话 ID、请求头、聊天正文或 Cookie。
        pass

    def do_GET(self):
        self._dispatch("GET")

    def do_HEAD(self):
        self._dispatch("HEAD")

    def do_POST(self):
        self._dispatch("POST")

    def _dispatch(self, method):
        try:
            host = self.headers.get("Host", "").lower()
            if len(self.headers.get_all("Host", [])) != 1 or host not in self.server.hosts:
                raise ApiError(403, "只允许通过本机访问该服务。")
            target = urlsplit(self.path)
            if target.scheme or target.netloc or target.fragment:
                raise ApiError(400, "请求路径无效。")
            path = target.path
            if path.startswith("/api/"):
                origin = self.headers.get("Origin")
                if (self.headers.get(MARKER) != "1"
                        or (origin is not None and origin.lower() != "http://" + host)
                        or self.headers.get("Sec-Fetch-Site") not in {None, "same-origin"}):
                    raise ApiError(403, "只接受来自客户端界面的同源请求。")
                self._api(method, path)
            elif method in {"GET", "HEAD"}:
                self._asset(path, method == "HEAD")
            else:
                raise ApiError(405, "此路径不支持这个方法。")
        except ApiError as exc:
            self._error(exc.status, exc.message)
        except (BrokenPipeError, ConnectionResetError, socket.timeout):
            self.close_connection = True
        except (ValueError, RecursionError):
            self._error(400, "请求格式无效。")
        except OSError:
            self._error(500, "本地文件读写失败，请检查配置文件与目录权限。")

    def _error(self, status, message):
        try:
            self._json(status, {"code": status, "msg": message})
        except OSError:
            self.close_connection = True

    def _headers(self, status, ctype, length=None, cache="no-store"):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", cache)
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        if length is not None:
            self.send_header("Content-Length", str(length))
        self.end_headers()

    def _json(self, status, data):
        raw = json.dumps(data, ensure_ascii=True, allow_nan=False).encode("utf-8")
        self._headers(status, "application/json; charset=utf-8", len(raw))
        if self.command != "HEAD":
            self.wfile.write(raw)

    def _asset(self, path, head):
        if path in {"/", "/index.html"}:
            rel = "index.html"
        elif path.startswith("/static/"):
            rel = unquote(path[8:], errors="strict")
        else:
            raise ApiError(404, "页面不存在。")
        if "\\" in rel or ":" in rel or any(p in {"", ".", ".."} for p in rel.split("/")):
            raise ApiError(404, "文件不存在。")
        root = self.server.static
        full = (root / rel).resolve()
        if root not in full.parents or full.suffix not in ASSETS or not full.is_file():
            raise ApiError(404, "文件不存在。")
        cache = "private, max-age=3600" if rel.startswith(("vendor/", "css/")) else "no-store"
        with full.open("rb") as f:
            length = full.stat().st_size
            self._headers(200, ASSETS[full.suffix], length, cache)
            if not head:
                try:
                    self.wfile.write(f.read())
                except OSError:
                    self.close_connection = True

    def _body(self):
        if self.headers.get_content_type() != "application/json" or self.headers.get("Transfer-Encoding"):
            raise ApiError(415, "请求正文必须为 JSON。")
        lengths = self.headers.get_all("Content-Length", [])
        if len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,10}", lengths[0]):
            raise ApiError(400, "请求长度无效。")
        length = int(lengths[0])
        if length > MAX_REQUEST:
            raise ApiError(413, "请求正文过大。")
        try:
            raw = self.rfile.read(length)
        except TimeoutError:
            raise ApiError(408, "读取请求超时。") from None
        if len(raw) != length:
            raise ApiError(400, "请求正文不完整。")
        try:
            value = json.loads(raw.decode("utf-8"))
        except (ValueError, RecursionError):
            raise ApiError(400, "请求正文不是有效 JSON。") from None
        if not isinstance(value, dict):
            raise ApiError(400, "请求正文必须是 JSON 对象。")
        return value

    def _api(self, method, path):
        store = self.server.config
        upstream = self.server.upstream
        cfg = store.snapshot()
        cookie = cfg["cookie"]
        if method == "GET":
            if path == "/api/state":
                return self._json(200, {"configured": bool(cookie) or self.server.demo, "demo": self.server.demo,
                                        "model": cfg["model"], "warning": store.warning, "version": VERSION,
                                        "models": [{"id": k, "label": v} for k, v in MODELS.items()]})
            if path == "/api/quota":
                return self._json(*upstream.request("GET", "/quota", cookie))
            if path == "/api/conversations":
                return self._json(200, {"code": 200, "conversations": upstream.conversations(cookie)})
            if DETAIL.fullmatch(path):
                return self._json(*upstream.request("GET", path[4:], cookie))
            match = STREAM.fullmatch(path)
            if match:
                return self._stream(upstream, match[1], cookie)
        if method == "POST":
            if path == "/api/config":
                return self._configure(store, upstream, cfg, self._body())
            if path == "/api/send":
                payload = send_payload(self._body(), cfg["model"])
                return self._json(*upstream.request("POST", "/send", cookie, payload))
            match = DELETE.fullmatch(path)
            if match:
                return self._json(*upstream.request("DELETE", "/conversations/" + match[1], cookie))
            match = CANCEL.fullmatch(path)
            if match:
                return self._json(*upstream.request("POST", "/messages/" + match[1] + "/cancel", cookie))
        raise ApiError(404, "接口不存在。")

    def _configure(self, store, upstream, cfg, body):
        if not body or set(body) - {"model", "cookie", "disconnect"}:
            raise ApiError(400, "配置项不存在或请求为空。")
        if "disconnect" in body and (body["disconnect"] is not True or "cookie" in body):
            raise ApiError(400, "本地退出请求无效。")
        if self.server.demo and ({"cookie", "disconnect"} & set(body)):
            raise ApiError(400, "离线演示模式不接受登录凭证。")
        changes, quota = {}, None
        session_change = "cookie" in body or "disconnect" in body
        if "model" in body:
            changes["model"] = model_id(body["model"])
        if "cookie" in body:
            try:
                candidate = normalize_cookie(body["cookie"])
            except ValueError as exc:
                raise ApiError(400, str(exc)) from None
            if not candidate:
                raise ApiError(400, "请输入用于常规鉴权的会话 Cookie。")
            status, quota = upstream.request("GET", "/quota", candidate)
            code = str(quota.get("code", status))
            if status != 200 or code != "200" or not quota.get("group"):
                err = int(code) if code in {"401", "403", "429"} else 502
                raise ApiError(err, describe(err))
            changes["cookie"] = candidate
        if body.get("disconnect") is True:
            changes["cookie"] = ""
        updated = store.update(changes, expected_session=cfg["session"] if session_change else None)
        if updated is None:
            raise ApiError(409, "会话设置已在其他请求中更新，请重试。")
        self._json(200, {"ok": True, "configured": bool(updated["cookie"]) or self.server.demo,
                         "model": updated["model"], "quota": quota})

    def _stream(self, upstream, message_id, cookie):
        self.close_connection = True
        started = False
        try:
            with upstream.stream(message_id, cookie) as chunks:
                started = True
                self._headers(200, "text/event-stream; charset=utf-8")
                for chunk in chunks:
                    self.wfile.write(chunk)
                    self.wfile.flush()
        except ApiError:
            if not started:
                raise
        except (OSError, http.client.HTTPException):
            if not started:
                raise ApiError(502, describe(502)) from None
