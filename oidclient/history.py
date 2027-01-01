"""解析旧客户端使用的 /chat 历史列表标记。"""

import re
from html.parser import HTMLParser

ID = re.compile(r"[0-9]{1,24}\Z")
VOID = set("area base br col embed hr img input link meta param source track wbr".split())


class HistoryParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.rows = []
        self.recognized = False
        self._seen = set()
        self._stack = []
        self._group = "未分组"
        self._row = None
        self._button = False
        self._span = False

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        cls = set((a.get("class") or "").split())
        if cls & {"chat-group", "chat-history-row", "chat-history-list"}:
            self.recognized = True
        if tag in VOID:
            return
        kind = None
        if tag == "section" and "chat-group" in cls:
            kind = ("group", self._group)
            self._group = a.get("data-group-name") or "未分组"
        elif tag == "div" and "chat-history-row" in cls:
            self._commit_row()
            row_id = a.get("data-conversation-id") or ""
            self._row = (row_id, self._group, [], [])
            kind = ("row", self._row)
        elif self._row and tag == "button" and "chat-history-item" in cls:
            self._button = True
            kind = ("button", None)
        elif self._row and self._button and tag == "span" and not self._row[3] and not self._span:
            self._span = True
            kind = ("span", None)
        self._stack.append((tag, kind))

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        for i in range(len(self._stack) - 1, -1, -1):
            if self._stack[i][0] == tag:
                break
        else:
            return
        for _, entry in reversed(self._stack[i:]):
            if not entry:
                continue
            kind, previous = entry
            if kind == "span":
                self._span = False
            elif kind == "button":
                self._button = False
            elif kind == "row" and previous is self._row:
                self._commit_row()
            elif kind == "group":
                self._group = previous
        del self._stack[i:]

    def handle_data(self, data):
        if self._row and self._button:
            self._row[2].append(data)
            if self._span:
                self._row[3].append(data)

    def close(self):
        super().close()
        self._commit_row()

    def _commit_row(self):
        if self._row:
            row_id, group, full, title = self._row
            if ID.fullmatch(row_id) and row_id not in self._seen:
                self._seen.add(row_id)
                text = " ".join("".join(title or full).split())
                self.rows.append({"id": row_id, "title": text or "新对话", "group": group})
        self._row = None
        self._button = self._span = False
