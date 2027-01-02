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
MAX_CHUNK = 2 * 1024 * 1024
MAX_ATTACHMENTS = 10
MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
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
ATTACHMENT = re.compile(r"/api/attachments/([0-9]{1,24})\Z")
ATTACHMENT_INIT = re.compile(r"/api/attachments/init\Z")
ATTACHMENT_COMPLETE = re.compile(r"/api/attachments/uploads/([A-Za-z0-9_-]{1,64})/complete\Z")
ATTACHMENT_CANCEL = re.compile(r"/api/attachments/uploads/([A-Za-z0-9_-]{1,64})\Z")
ATTACHMENT_CHUNK = re.compile(r"/api/attachments/uploads/([A-Za-z0-9_-]{1,64})/chunks/([0-9]{1,8})\Z")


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


def attachment_ids(value):
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > MAX_ATTACHMENTS:
        raise ApiError(400, "附件数量不正确。")
    result = []
    for item in value:
        if type(item) not in {str, int} or not ID.fullmatch(str(item)):
            raise ApiError(400, "附件 ID 格式不正确。")
        result.append(str(item))
    return result


def send_payload(body, fallback):
    data = {"model_id": model_id(body.get("model_id", fallback))}
    if "regenerate_message_id" in body:
        if set(body) - {"regenerate_message_id", "model_id"}:
            raise ApiError(400, "重新生成请求包含不支持的字段。")
        data["regenerate_message_id"] = numeric_id(body["regenerate_message_id"])
    else:
        if set(body) - {"content", "conversation_id", "model_id", "attachment_ids"}:
            raise ApiError(400, "发送请求包含不支持的字段。")
        ids = attachment_ids(body.get("attachment_ids", []))
        text = body.get("content")
        if not isinstance(text, str) or len(text) > MAX_MESSAGE:
            raise ApiError(400, "消息包含无效字符或超过长度限制。")
        if not text.strip() and not ids:
            raise ApiError(400, "消息不能为空，且最多允许 100000 个字符。")
        try:
            text.encode("utf-8")
        except UnicodeError:
            raise ApiError(400, "消息包含无效字符。") from None
        data.update(content=text, attachment_ids=ids,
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

    def do_PUT(self):
        self._dispatch("PUT")

    def do_DELETE(self):
        self._dispatch("DELETE")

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
                # 图片由浏览器 <img> 直接加载，无法携带自定义标记头；放行图片代理 GET，
                # 仍保留 Host、Origin 与 Sec-Fetch-Site 同源校验。
                public_image = method == "GET" and bool(ATTACHMENT.fullmatch(path))
                marker_ok = self.headers.get(MARKER) == "1"
                if ((not marker_ok and not public_image)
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
            match = ATTACHMENT.fullmatch(path)
            if match:
                self._attachments_allowed()
                data, ctype = upstream.attachment_bytes(cookie, match[1])
                self._headers(200, ctype, len(data), cache="private, max-age=3600")
                if self.command != "HEAD":
                    self.wfile.write(data)
                return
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
            match = ATTACHMENT_INIT.fullmatch(path)
            if match:
                self._attachments_allowed()
                return self._json(*upstream.attachment_init(cookie, self._init_body()))
            match = ATTACHMENT_COMPLETE.fullmatch(path)
            if match:
                self._attachments_allowed()
                return self._json(*upstream.attachment_complete(cookie, match[1]))
        if method == "PUT":
            match = ATTACHMENT_CHUNK.fullmatch(path)
            if match:
                self._attachments_allowed()
                raw = self._raw_body(MAX_CHUNK)
                return self._json(*upstream.attachment_chunk(cookie, match[1], match[2], raw,
                                                            self.headers.get_content_type()))
        if method == "DELETE":
            match = ATTACHMENT_CANCEL.fullmatch(path)
            if match:
                self._attachments_allowed()
                return self._json(*upstream.attachment_cancel(cookie, match[1]))
        raise ApiError(404, "接口不存在。")

    def _attachments_allowed(self):
        if self.server.demo:
            raise ApiError(400, "离线演示模式不支持附件。")

    def _init_body(self):
        body = self._body()
        name = body.get("name")
        size = body.get("size")
        sha256 = body.get("sha256")
        if not isinstance(name, str) or not name.strip() or len(name) > 255:
            raise ApiError(400, "附件文件名不正确。")
        if not isinstance(size, int) or size <= 0 or size > MAX_ATTACHMENT_BYTES:
            raise ApiError(400, "附件大小超出限制。")
        if not isinstance(sha256, str) or len(sha256) > 128:
            raise ApiError(400, "附件指纹不正确。")
        return {"name": name.strip(), "size": size, "sha256": sha256}

    def _raw_body(self, max_size):
        lengths = self.headers.get_all("Content-Length", [])
        if len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,10}", lengths[0]):
            raise ApiError(400, "请求长度无效。")
        length = int(lengths[0])
        if length > max_size:
            raise ApiError(413, "附件分片过大。")
        try:
            raw = self.rfile.read(length)
        except TimeoutError:
            raise ApiError(408, "读取请求超时。") from None
        if len(raw) != length:
            raise ApiError(400, "请求正文不完整。")
        return raw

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
