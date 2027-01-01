"""离线演示数据。只在内存中保存，不访问上游。"""

import copy
import json
import re
import threading
import time
from contextlib import contextmanager

from .config import MODELS
from .upstream import ApiError

EXAMPLE = r'''**结论：**用前缀和预处理后，每次查询只需做一次减法。

定义 $s_i = \sum_{j=1}^{i} a_j$，并令 $s_0=0$。查询区间 $[l,r]$ 时：

$$
\sum_{i=l}^{r} a_i = s_r-s_{l-1}
$$

```cpp
for (int i = 1; i <= n; ++i) {
    s[i] = s[i - 1] + a[i];
}
long long answer = s[r] - s[l - 1];
```

预处理 $O(n)$，单次查询 $O(1)$。前缀和数组应使用足够宽的整数类型。'''


class Demo:
    def __init__(self, gap=0.045):
        self._lock = threading.Lock()
        self._next = 100
        self._gap = gap
        self._jobs = {}
        self._convs = {
            "1": self._conv("1", "前缀和：从暴力到 O(1) 查询", "算法笔记", [
                {"id": "11", "role": "user", "content": "怎样快速求多个区间的元素和？"},
                {"id": "12", "role": "assistant", "content": EXAMPLE, "status": "complete",
                 "model_display_name": "本地演示"},
            ]),
            "2": self._conv("2", "C++ 调试清单", "算法笔记", [
                {"id": "21", "role": "user", "content": "整理一个 WA / RE 排查清单。"},
                {"id": "22", "role": "assistant", "content": "1. 检查数组下标与边界。\n2. 验证整数范围。\n3. 用最小样例手算输出。",
                 "status": "complete", "model_display_name": "本地演示"},
            ]),
            "3": self._conv("3", "测试 Markdown 和代码块", "未分组", []),
        }

    @staticmethod
    def _conv(cid, title, group, messages):
        return {"id": cid, "title": title, "group": group, "model_id": "12", "messages": messages}

    def _id(self):
        self._next += 1
        return str(self._next)

    def conversations(self, cookie):
        with self._lock:
            return [{k: c[k] for k in ("id", "title", "group")} for c in reversed(list(self._convs.values()))]

    def request(self, method, path, cookie, body=None):
        with self._lock:
            if path == "/quota":
                return 200, {"code": 200, "group": "离线演示 · 示例额度", "five_hour_percent": 24,
                             "monthly_percent": 38, "image_quota": {"remaining": 8, "limit": 10}}
            if path == "/send":
                return self._send(body)
            match = re.fullmatch(r"/conversations/([0-9]+)", path)
            if match and match[1] in self._convs:
                if method == "DELETE":
                    del self._convs[match[1]]
                    self._jobs = {k: job for k, job in self._jobs.items() if job["cid"] != match[1]}
                    return 200, {"code": 200}
                conv = copy.deepcopy(self._convs[match[1]])
                messages = conv.pop("messages")
                return 200, {"code": 200, "conversation": conv, "messages": messages,
                             "message_count": len(messages), "message_limit": 100}
            match = re.fullmatch(r"/messages/([0-9]+)/cancel", path)
            if match and match[1] in self._jobs:
                self._jobs[match[1]]["message"]["status"] = "stopped"
                return 200, {"code": 200}
        raise ApiError(404, "找不到该演示资源。")

    def _send(self, body):
        model = body["model_id"]
        if "regenerate_message_id" in body:
            old = str(body["regenerate_message_id"])
            for cid, conv in self._convs.items():
                messages = conv["messages"]
                if messages and messages[-1]["role"] == "assistant" and messages[-1]["id"] == old:
                    messages.pop()
                    self._jobs.pop(old, None)
                    break
            else:
                raise ApiError(404, "找不到可重新生成的演示消息。")
        else:
            content = body["content"]
            cid = str(body["conversation_id"]) if body["conversation_id"] is not None else self._id()
            if body["conversation_id"] is None:
                self._convs[cid] = self._conv(cid, " ".join(content.split())[:48] or "新对话", "未分组", [])
            if cid not in self._convs:
                raise ApiError(404, "找不到该演示对话。")
            conv = self._convs[cid]
            conv["messages"].append({"id": self._id(), "role": "user", "content": content})
        conv["model_id"] = model
        mid = self._id()
        label = MODELS[model] + " · 演示"
        message = {"id": mid, "role": "assistant", "content": "", "status": "streaming", "model_display_name": label}
        conv["messages"].append(message)
        self._jobs[mid] = {"cid": cid, "message": message, "label": label, "started": False}
        return 202, {"code": 202, "conversation_id": cid, "message_id": mid}

    @contextmanager
    def stream(self, message_id, cookie):
        with self._lock:
            job = self._jobs.get(message_id)
            if not job or job["started"]:
                raise ApiError(404, "找不到可连接的演示事件流。")
            job["started"] = True
        events = self._events(job)
        try:
            yield events
        finally:
            events.close()

    def _events(self, job):
        def event(kind, **fields):
            return ("data: " + json.dumps(dict(fields, type=kind), ensure_ascii=False) + "\n\n").encode("utf-8")

        message = job["message"]
        yield event("start", conversation_id=job["cid"], model=job["label"])
        yield event("status", message="正在播放离线示例…")
        text = "这是离线演示，不调用模型、不消耗额度。\n\n" + EXAMPLE
        try:
            for i in range(0, len(text), 13):
                if self._gap:
                    time.sleep(self._gap)
                part = text[i:i + 13]
                with self._lock:
                    if message["status"] != "streaming":
                        return
                    message["content"] += part
                yield event("delta", text=part)
            with self._lock:
                if message["status"] != "streaming":
                    return
                message["status"] = "complete"
            yield event("tps", out_tps=42)
            yield event("complete")
        finally:
            with self._lock:
                if message["status"] == "streaming":
                    message["status"] = "stopped"
