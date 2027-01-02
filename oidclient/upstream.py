"""上游协议边界：只访问原有固定接口，不跟随重定向。"""

import gzip
import http.client
import io
import json
import math
import urllib.error
import urllib.request
import zlib
from contextlib import contextmanager

from . import VERSION
from .history import HistoryParser

BASE = "https://oi-debug.mywwzh.top"
API = "/api/chat"
MAX_BODY = 16 * 1024 * 1024


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def describe(status):
    return {
        401: "上游未接受当前会话，请在原站确认登录状态。",
        403: "上游拒绝访问：权限不足或站点需要在原站完成验证。",
        404: "上游没有找到该资源，或接口已调整。",
        429: "上游限流或额度不足，请稍后重试。",
        502: "上游网络连接失败或响应格式不受支持。",
        504: "等待上游响应超时。",
    }.get(status, "上游请求未成功。")


def public_ids(value):
    """以十进制字符串交付 ID，避免 JS Number 丢失大整数精度。"""
    if isinstance(value, list):
        return [public_ids(item) for item in value]
    if not isinstance(value, dict):
        return value
    return {k: str(v) if type(v) is int and k in {"id", "message_id", "conversation_id"}
            else public_ids(v) for k, v in value.items()}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Upstream:
    def __init__(self, opener=None):
        self.opener = opener if opener is not None else urllib.request.build_opener(NoRedirect())

    @contextmanager
    def _open(self, method, path, cookie, body=None, raw=None, raw_type=None,
              accept="application/json", timeout=30):
        if not cookie:
            raise ApiError(401, "尚未配置上游会话。")
        # cookie 由配置边界校验，访问验证凭证不会到达传输层。
        headers = {"User-Agent": "OIDebugLocal/" + VERSION, "Accept": accept,
                   "Accept-Encoding": "identity", "Referer": BASE + "/chat", "Cookie": cookie}
        data = None
        if raw is not None:
            headers["Content-Type"] = raw_type or "application/octet-stream"
            data = raw
        elif body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body, ensure_ascii=True).encode("utf-8")
        req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
        try:
            response = self.opener.open(req, timeout=timeout)
        except urllib.error.HTTPError as exc:
            response = exc
            if 300 <= exc.code < 400:
                response.close()
                raise ApiError(401, "上游返回重定向；请在原站检查登录或访问验证。") from None
        except (OSError, http.client.HTTPException) as exc:
            reason = getattr(exc, "reason", exc)
            status = 504 if isinstance(reason, TimeoutError) else 502
            raise ApiError(status, describe(status)) from None
        with response:
            yield response

    @staticmethod
    def _read(resp):
        try:
            raw = resp.read(MAX_BODY + 1)
            if len(raw) > MAX_BODY:
                raise ApiError(502, "上游响应超过本地大小限制。")
            encoding = resp.headers.get("Content-Encoding", "identity").lower().strip()
            if encoding == "gzip":
                with gzip.GzipFile(fileobj=io.BytesIO(raw)) as f:
                    raw = f.read(MAX_BODY + 1)
            elif encoding not in {"identity", ""}:
                raise ApiError(502, "上游响应使用了不支持的压缩格式。")
            if len(raw) > MAX_BODY:
                raise ApiError(502, "上游响应超过本地大小限制。")
            return raw.decode("utf-8-sig")
        except TimeoutError:
            raise ApiError(504, describe(504)) from None
        except (OSError, EOFError, UnicodeError, zlib.error, http.client.HTTPException):
            raise ApiError(502, describe(502)) from None

    def _read_json(self, resp):
        text = self._read(resp)
        if not text:
            return {"code": 200}
        if "text/html" in resp.headers.get("Content-Type", "").lower() or text.lstrip().startswith("<"):
            raise ApiError(401, "上游返回网页而非 API 数据，请在原站确认登录与访问状态。")
        try:
            result = json.loads(text, parse_constant=_invalid_constant, parse_float=_finite_float)
            if isinstance(result, dict):
                result = public_ids(result)
        except (ValueError, RecursionError):
            raise ApiError(502, "上游未返回有效 JSON。") from None
        if not isinstance(result, dict):
            raise ApiError(502, "上游 JSON 结构与预期不符。")
        return result

    def request(self, method, path, cookie, body=None):
        with self._open(method, API + path, cookie, body) as resp:
            status = resp.getcode()
            if status >= 400:
                # 不把上游 HTML、请求细节或会话凭证回显给本地 UI。
                raise ApiError(status, describe(status))
            return status, self._read_json(resp)

    # —— 附件分片上传与图片代理（路径与上游前端保持一致）——

    def attachment_init(self, cookie, payload):
        return self.request("POST", "/attachments/init", cookie, payload)

    def attachment_chunk(self, cookie, upload_id, index, data, mime):
        with self._open("PUT", API + f"/attachments/uploads/{upload_id}/chunks/{index}", cookie,
                        raw=data, raw_type=mime or "application/octet-stream", timeout=60) as resp:
            status = resp.getcode()
            if status >= 400:
                raise ApiError(status, describe(status))
            return status, self._read_json(resp)

    def attachment_complete(self, cookie, upload_id):
        return self.request("POST", f"/attachments/uploads/{upload_id}/complete", cookie)

    def attachment_cancel(self, cookie, upload_id):
        with self._open("DELETE", API + f"/attachments/uploads/{upload_id}", cookie) as resp:
            status = resp.getcode()
            if status >= 400:
                raise ApiError(status, describe(status))
            return status, {"code": 200}

    def attachment_bytes(self, cookie, attachment_id):
        with self._open("GET", API + f"/attachments/{attachment_id}", cookie,
                        accept="image/*,*/*", timeout=30) as resp:
            status = resp.getcode()
            if status >= 400:
                raise ApiError(status, describe(status))
            raw = resp.read(MAX_BODY + 1)
            if len(raw) > MAX_BODY:
                raise ApiError(502, "上游附件超过本地大小限制。")
            ctype = resp.headers.get("Content-Type", "application/octet-stream").strip()
            if not ctype or "text/html" in ctype.lower():
                raise ApiError(502, "上游附件响应格式不受支持。")
            return raw, ctype

    def conversations(self, cookie):
        with self._open("GET", "/chat", cookie, accept="text/html") as resp:
            status = resp.getcode()
            if status >= 400:
                raise ApiError(status, describe(status))
            parser = HistoryParser()
            parser.feed(self._read(resp))
            parser.close()
        if not parser.recognized:
            raise ApiError(502, "无法识别上游历史列表；可能未登录、遇到访问验证，或页面结构已变更。")
        return parser.rows

    @contextmanager
    def stream(self, message_id, cookie):
        with self._open("GET", API + "/messages/" + message_id + "/stream", cookie,
                        accept="text/event-stream", timeout=90) as resp:
            status = resp.getcode()
            if status != 200:
                status = status if status >= 400 else 502
                raise ApiError(status, describe(status))
            if resp.headers.get_content_type() != "text/event-stream":
                raise ApiError(502, "上游未返回事件流，请检查会话或上游接口。")
            if resp.headers.get("Content-Encoding", "identity").strip().lower() not in {"", "identity"}:
                raise ApiError(502, "上游事件流使用了不支持的压缩格式。")
            yield iter(lambda: resp.read1(8192), b"")


def _invalid_constant(_value):
    raise ValueError("invalid JSON constant")


def _finite_float(value):
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("non-finite JSON number")
    return number
