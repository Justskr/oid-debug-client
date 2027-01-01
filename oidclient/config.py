"""兼容旧配置，先校验再更新，写入失败不影响当前设置。"""

import json
import os
import re
import tempfile
import threading
from pathlib import Path

MODELS = {
    "12": "GPT-6 Luna (xhigh)",
    "18": "GPT-6.1 Terra (xhigh)",
    "15": "GPT-6.2 Sol (xhigh)",
    "9": "GPT-6.3 Astra (xhigh)",
}
DEFAULTS = {"cookie": "", "model": "12", "port": 8765}


def valid_port(value):
    return type(value) is int and 1 <= value <= 65535


def normalize_cookie(value):
    if (not isinstance(value, str) or len(value) > 16384
            or re.search(r"[^\x20-\x7e]", value)):
        raise ValueError("Cookie 需为单行 ASCII 文本，且不能超过 16 KiB。")
    value = value.strip()
    if value[:7].lower() == "cookie:":
        value = value[7:].strip()
    if not value:
        return ""
    parts = [p.strip() for p in value.split(";") if p.strip()]
    if not parts or any(not re.fullmatch(r"[!#$%&'*+.^_`|~0-9a-zA-Z-]+=[^;]*", p)
                        for p in parts):
        raise ValueError("Cookie 格式不正确，应为分号分隔的名称=值。")
    return "; ".join(p for p in parts if p.partition("=")[0].lower() != "cf_clearance")


class ConfigStore:
    def __init__(self, path):
        self.path = Path(path)
        self._lock = threading.Lock()
        self._data = dict(DEFAULTS)
        self._preserved = {}
        self._session = 0
        self.warning = None
        self._blocked = False
        try:
            with self.path.open(encoding="utf-8-sig") as f:
                raw = json.load(f)
            if not isinstance(raw, dict):
                raise ValueError("配置必须为对象")
            self._preserved = {k: v for k, v in raw.items() if k not in DEFAULTS}
        except FileNotFoundError:
            raw = {}
        except (OSError, ValueError, RecursionError):
            self.warning = "config.json 无法读取；已用默认配置启动。修复或备份该文件后重启。"
            self._blocked = True
            return
        try:
            self._data["cookie"] = normalize_cookie(raw.get("cookie", ""))
        except ValueError:
            self.warning = "配置中的 Cookie 格式无效，未启用。"
        model = str(raw.get("model", DEFAULTS["model"]))
        if model in MODELS:
            self._data["model"] = model
        port = raw.get("port", DEFAULTS["port"])
        if isinstance(port, str) and re.fullmatch(r"[0-9]{1,5}", port):
            port = int(port)
        if valid_port(port):
            self._data["port"] = port
        else:
            self.warning = "配置中的端口无效，已使用默认端口。"

    def snapshot(self):
        with self._lock:
            return dict(self._data, session=self._session)

    def update(self, changes, expected_session=None):
        with self._lock:
            if expected_session is not None and self._session != expected_session:
                return None
            updated = dict(self._data, **changes)
            if updated != self._data or ("cookie" in changes and self.path.exists()):
                if self._blocked:
                    raise OSError("配置不可写；请修复或备份 config.json 后重启。")
                self._write(dict(self._preserved, **updated))
                if updated["cookie"] != self._data["cookie"]:
                    self._session += 1
                self._data = updated
            return dict(self._data, session=self._session)

    def _write(self, data):
        fd, tmp = tempfile.mkstemp(prefix=".config-", suffix=".tmp", dir=str(self.path.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
                f.write("\n")
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.path)
        finally:
            try:
                os.unlink(tmp)
            except FileNotFoundError:
                pass
