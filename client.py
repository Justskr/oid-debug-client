#!/usr/bin/env python3
"""启动 OI Debug 本地客户端（Python 3.8+，无运行时依赖）。"""

import argparse
import sys
import threading
import webbrowser
from pathlib import Path
from tempfile import TemporaryDirectory

from oidclient import VERSION
from oidclient.config import ConfigStore, valid_port
from oidclient.demo import Demo
from oidclient.server import LocalServer
from oidclient.upstream import Upstream

HERE = Path(__file__).resolve().parent


def serve(args, config, upstream):
    port = args.port if args.port is not None else config.snapshot()["port"]
    try:
        server = LocalServer(port, config, upstream, HERE / "static", demo=args.demo)
    except OSError:
        print("无法监听 127.0.0.1:{}；请检查端口是否被占用，或用 --port 指定另一端口。".format(port),
              file=sys.stderr)
        return 1
    with server:
        url = "http://127.0.0.1:{}".format(server.server_port)
        if config.warning:
            print(config.warning, file=sys.stderr)
        print("OI Debug 本地客户端 v{}{}\n访问地址：{}\n按 Ctrl+C 退出。".format(
            VERSION, " · 离线演示" if args.demo else "", url), flush=True)
        if args.open_browser:
            threading.Thread(target=webbrowser.open, args=(url,), daemon=True).start()
        try:
            server.serve_forever(poll_interval=0.25)
        except KeyboardInterrupt:
            print("\n客户端已关闭。")
    return 0


def main():
    if sys.version_info < (3, 8):
        print("需要 Python 3.8 或更新版本。", file=sys.stderr)
        return 1
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, help="仅修改本次启动的监听端口")
    parser.add_argument("--open", action="store_true", dest="open_browser", help="启动后打开默认浏览器")
    parser.add_argument("--demo", action="store_true", help="使用独立的离线演示，不读真实配置")
    parser.add_argument("--version", action="version", version=VERSION)
    args = parser.parse_args()
    if args.port is not None and not valid_port(args.port):
        parser.error("--port 必须为 1 到 65535 的整数。")
    if args.demo:
        if args.port is None:
            args.port = 8766
        with TemporaryDirectory(prefix="oi-debug-demo-") as tmp:
            return serve(args, ConfigStore(Path(tmp) / "config.json"), Demo())
    return serve(args, ConfigStore(HERE / "config.json"), Upstream())


if __name__ == "__main__":
    raise SystemExit(main())
