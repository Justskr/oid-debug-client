import gzip
import http.client
import io
import json
import re
import tempfile
import threading
import unittest
from email.message import Message
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError

from oidclient.config import ConfigStore, normalize_cookie
from oidclient.demo import Demo
from oidclient.history import HistoryParser
from oidclient.server import LocalServer, send_payload
from oidclient.upstream import ApiError, Upstream

ROOT = Path(__file__).resolve().parents[1]


class ConfigTests(unittest.TestCase):
    def test_legacy_config_and_atomic_update(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'config.json'
            path.write_text('{"cookie":"session=old","model":18,"port":"9000","extra":1}', encoding='utf-8')
            store = ConfigStore(path)
            self.assertEqual(store.snapshot(), dict(cookie='session=old', model='18', port=9000, session=0))
            snapshot = store.update({'model': '15'})
            self.assertEqual(snapshot['model'], '15')
            self.assertEqual(json.loads(path.read_text(encoding='utf-8'))['extra'], 1)
            with patch('oidclient.config.os.replace', side_effect=OSError):
                with self.assertRaises(OSError):
                    store.update({'model': '9'})
            self.assertEqual(store.snapshot()['model'], '15')
            self.assertEqual([p.name for p in path.parent.iterdir()], ['config.json'])
            store.update({'cookie': 'session=new'}, expected_session=0)
            self.assertIsNone(store.update({'cookie': ''}, expected_session=0))

    def test_invalid_file_is_not_overwritten(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'config.json'
            path.write_text('[]', encoding='utf-8')
            store = ConfigStore(path)
            self.assertTrue(store.warning)
            with self.assertRaises(OSError):
                store.update({'model': '15'})
            self.assertEqual(path.read_text(encoding='utf-8'), '[]')

    def test_cookie_normalization(self):
        self.assertEqual(normalize_cookie('Cookie: session=fake; cf_clearance=fake; oid_dev=demo'),
                         'session=fake; oid_dev=demo')
        self.assertEqual(normalize_cookie('cf_clearance=demo'), '')
        for invalid in (False, 'line\nbreak', '\r', 'invalid'):
            with self.assertRaises(ValueError):
                normalize_cookie(invalid)

    def test_payload_keeps_text_and_id(self):
        self.assertEqual(send_payload({'content': '\tfoo\n', 'conversation_id': '9007199254740993'}, '12'),
                         dict(content='\tfoo\n', conversation_id=9007199254740993, attachment_ids=[], model_id='12'))
        self.assertEqual(send_payload({'content': '看这张图', 'attachment_ids': ['2955', 2956]}, '12'),
                         dict(content='看这张图', conversation_id=None, attachment_ids=['2955', '2956'], model_id='12'))
        self.assertEqual(send_payload({'content': '   ', 'attachment_ids': ['2955']}, '12'),
                         dict(content='   ', conversation_id=None, attachment_ids=['2955'], model_id='12'))
        for bad in ({'content': '  '}, {'content': 'x', 'conversation_id': False},
                    {'content': 'x', 'attachment_ids': ['bad']}, {'content': 'x', 'attachment_ids': [1] * 11},
                    {'regenerate_message_id': None}):
            with self.assertRaises(ApiError):
                send_payload(bad, '12')


class FixtureUpstreamTests(unittest.TestCase):
    class Response(io.BytesIO):
        def __init__(self, raw, mimetype, *headers, status=200):
            super().__init__(raw)
            self.headers = Message()
            self.headers['Content-Type'] = mimetype
            for key, value in headers:
                self.headers[key] = value
            self.status = status

        def getcode(self):
            return self.status

    def upstream(self, response):
        def open_fixture(req, timeout):
            self.last_request = req
            if isinstance(response, Exception):
                raise response
            return response
        opener = type('Fixture', (), {'open': staticmethod(open_fixture)})()
        return Upstream(opener)

    def test_gzip_json_and_safe_numeric_ids(self):
        raw = gzip.compress(b'{"code":202,"message_id":9007199254740993,"tps":42}')
        up = self.upstream(self.Response(raw, 'application/json', ('Content-Encoding', 'gzip'), status=202))
        status, body = up.request('POST', '/send', 'session=fixture', {'content': '你好'})
        self.assertEqual((status, body), (202, {'code': 202, 'message_id': '9007199254740993', 'tps': 42}))
        self.assertEqual(self.last_request.get_method(), 'POST')
        self.assertEqual(json.loads(self.last_request.data)['content'], '你好')

    def test_status_and_wrong_data_types(self):
        cases = ((b'<html>unavailable</html>', 'text/html', 401), (b'not json', 'text/plain', 502),
                 (b'[]', 'application/json', 502), (b'{"group": NaN}', 'application/json', 502))
        for raw, mimetype, status in cases:
            with self.subTest(raw=raw), self.assertRaises(ApiError) as err:
                self.upstream(self.Response(raw, mimetype)).request('GET', '/quota', 'session=fixture')
            self.assertEqual(err.exception.status, status)
        redirect = HTTPError('https://example.invalid', 302, 'redirect', Message(), io.BytesIO())
        with self.assertRaises(ApiError) as err:
            self.upstream(redirect).request('GET', '/quota', 'session=fixture')
        self.assertEqual(err.exception.status, 401)
        forbidden = HTTPError('https://example.invalid', 403, 'forbidden', Message(), io.BytesIO(b'private'))
        with self.assertRaises(ApiError) as err:
            self.upstream(forbidden).request('GET', '/quota', 'session=fixture')
        self.assertEqual(err.exception.status, 403)
        self.assertNotIn('private', err.exception.message)

    def test_known_empty_history_and_unknown_page(self):
        data = b'<nav class="chat-history-list"></nav>'
        self.assertEqual(self.upstream(self.Response(data, 'text/html')).conversations('session=fixture'), [])
        with self.assertRaises(ApiError) as err:
            self.upstream(self.Response(b'<html>unknown</html>', 'text/html')).conversations('session=fixture')
        self.assertEqual(err.exception.status, 502)

    def test_history_nested_title_and_group_boundaries(self):
        parser = HistoryParser()
        parser.feed('''<section class="chat-group" data-group-name="题解">
            <div class="chat-history-row" data-conversation-id="21"><span>菜单</span>
            <button class="chat-history-item"><span><b>A</b> &amp; <em>B</em></span><span>其他</span></button></div></section>
            <div class="chat-history-row" data-conversation-id="22"><button class="chat-history-item">备用标题</button></div>
            <div class="chat-history-row" data-conversation-id="21"><button class="chat-history-item">重复</button></div>''')
        parser.close()
        self.assertEqual(parser.rows, [{'id': '21', 'title': 'A & B', 'group': '题解'},
                                       {'id': '22', 'title': '备用标题', 'group': '未分组'}])

    def test_stream_rejects_html_and_preserves_bytes(self):
        with self.assertRaises(ApiError):
            with self.upstream(self.Response(b'<html>', 'text/html')).stream('1', 'session=fixture'):
                self.fail('HTML must not become SSE')
        raw = 'event: delta\r\ndata: {"text":"中"}\r\n\r\n'.encode()
        with self.upstream(self.Response(raw, 'text/event-stream')).stream('1', 'session=fixture') as data:
            self.assertEqual(b''.join(data), raw)


class LoginFixture(Demo):
    def __init__(self):
        super().__init__(gap=0)
        self.quota_calls = 0
        self.last_cookie = None

    def request(self, method, path, cookie, body=None):
        if path == '/quota':
            self.quota_calls += 1
            self.last_cookie = cookie
            if cookie != 'session=valid':
                raise ApiError(401, '测试会话拒绝')
        return super().request(method, path, cookie, body)


class HTTPTests(unittest.TestCase):
    def start(self, demo):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'config.json'
        self.store = ConfigStore(self.path)
        self.provider = Demo(gap=.04) if demo else LoginFixture()
        self.server = LocalServer(0, self.store, self.provider, ROOT / 'static', demo=demo)
        self.port = self.server.server_port
        thread = threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': .025})
        thread.start()

        def shutdown():
            self.server.shutdown()
            self.server.server_close()
            thread.join(timeout=2)
        self.addCleanup(shutdown)

    def req(self, path, method='GET', body=None, *, headers=None, marker=True):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        headers = dict(headers or {})
        if marker:
            headers['X-OI-Client'] = '1'
        if isinstance(body, (list, dict)):
            body = json.dumps(body)
            headers['Content-Type'] = 'application/json'
        try:
            conn.request(method, path, body, headers)
            response = conn.getresponse()
            return response.status, response.headers, response.read()
        finally:
            conn.close()

    def json(self, *args, **kwargs):
        status, _, data = self.req(*args, **kwargs)
        return status, json.loads(data)

    def test_static_paths_and_browser_boundaries(self):
        self.start(True)
        status, headers, raw = self.req('/', marker=False)
        self.assertEqual(status, 200)
        self.assertIn('frame-ancestors', headers['Content-Security-Policy'])
        self.assertIn(b'/static/app.js', raw)
        _, module_headers, body = self.req('/static/js/api.mjs', 'HEAD')
        self.assertEqual(body, b'')
        self.assertIn('javascript', module_headers['Content-Type'])
        self.assertEqual(self.req('/api/state', marker=False)[0], 403)
        self.assertEqual(self.req('/api/state', headers={'Host': 'unexpected.invalid'})[0], 403)
        self.assertEqual(self.req('/api/state', headers={'Origin': 'https://elsewhere.invalid'})[0], 403)
        self.assertEqual(self.req('/api/state', headers={'Sec-Fetch-Site': 'cross-site'})[0], 403)
        self.assertEqual(self.req('/api/state', headers={'Origin': f'http://127.0.0.1:{self.port}'})[0], 200)
        self.assertEqual(self.req('/static/inexistent.js')[0], 404)

    def test_bad_inputs_and_safely_save_session(self):
        self.start(False)
        self.assertEqual(self.json('/api/quota')[0], 401)
        for body in ([], {'model': False}, {'cookie': 50}, {'unknown': True}, {'cookie': 'cf_clearance=fake'}):
            self.assertEqual(self.json('/api/config', 'POST', body)[0], 400)
        self.assertEqual(self.json('/api/config', 'POST', 'model=15', headers={'Content-Type': 'text/plain'})[0], 415)
        self.assertEqual(self.json('/api/config', 'POST', b'', headers={'Content-Type': 'application/json', 'Content-Length': '1048577'})[0], 413)
        self.assertEqual(self.json('/api/config', 'POST', {'model': '15'})[0], 200)
        self.assertEqual(self.provider.quota_calls, 1)  # 切换模型只写本地。
        self.assertEqual(self.json('/api/config', 'POST', {'cookie': 'session=valid; cf_clearance=fake'})[0], 200)
        self.assertEqual(self.provider.last_cookie, 'session=valid')
        self.assertEqual(self.json('/api/config', 'POST', {'cookie': 'session=bad'})[0], 401)
        self.assertEqual(self.store.snapshot()['cookie'], 'session=valid')
        self.assertNotIn('cookie', self.json('/api/state')[1])
        self.assertEqual(self.json('/api/config', 'POST', {'disconnect': True})[0], 200)
        self.assertFalse(self.json('/api/state')[1]['configured'])
        self.assertEqual(json.loads(self.path.read_text(encoding='utf-8'))['cookie'], '')

    def test_demo_chat_regenerate_stop_delete(self):
        self.start(True)
        self.assertEqual(self.json('/api/config', 'POST', {'cookie': 'session=unused'})[0], 400)
        self.assertEqual(len(self.json('/api/conversations')[1]['conversations']), 3)
        self.assertEqual(self.json('/api/conversations/1')[1]['messages'][0]['role'], 'user')
        status, sent = self.json('/api/send', 'POST', {'content': '测试流式回复', 'model_id': '15'})
        self.assertEqual(status, 202)
        cid, mid = sent['conversation_id'], sent['message_id']
        status, headers, raw = self.req('/api/stream/' + mid)
        self.assertEqual(status, 200)
        self.assertIn('text/event-stream', headers['Content-Type'])
        kinds = [json.loads(s[6:])['type'] for s in raw.decode().splitlines() if s.startswith('data: ')]
        self.assertEqual(kinds[0], 'start')
        self.assertEqual(kinds[-1], 'complete')
        self.assertIn('delta', kinds)
        status, data = self.json('/api/send', 'POST', {'regenerate_message_id': mid, 'model_id': '12'})
        self.assertEqual(status, 202)
        mid2 = data['message_id']
        # Hold the stream open, obtain the first event, then stop using a separate HTTP connection.
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        try:
            conn.request('GET', '/api/stream/' + mid2, headers={'X-OI-Client': '1'})
            response = conn.getresponse()
            self.assertEqual(response.status, 200)
            self.assertIn(b'"type": "start"', response.readline())
            self.assertEqual(self.json('/api/cancel/' + mid2, 'POST')[0], 200)
            remaining = response.read()
            self.assertNotIn(b'"type": "complete"', remaining)
        finally:
            conn.close()
        _, detail = self.json('/api/conversations/' + cid)
        self.assertEqual(len(detail['messages']), 2)
        self.assertEqual(detail['messages'][-1]['status'], 'stopped')
        self.assertEqual(self.json('/api/conversations/' + cid + '/delete', 'POST')[0], 200)
        self.assertEqual(self.json('/api/conversations/' + cid)[0], 404)
        self.assertFalse(self.path.exists())


class AssetTests(unittest.TestCase):
    def test_ui_ids_entrypoints_and_vendor_files_match(self):
        html = (ROOT / 'static' / 'index.html').read_text(encoding='utf-8')
        js = (ROOT / 'static' / 'app.js').read_text(encoding='utf-8')
        ids = re.findall(r'\bid="([^"]+)"', html)
        self.assertEqual(len(ids), len(set(ids)))
        selectors = js.split('Object.fromEntries([', 1)[1].split('].map', 1)[0]
        for key in re.findall(r"'([^']+)'", selectors):
            self.assertIn(key, ids)
        for asset in re.findall(r'(?:href|src)="(/static/[^"?#]+)', html):
            self.assertTrue((ROOT / asset.lstrip('/')).is_file(), asset)
        for asset in re.findall(r"from '(\./[^']+)'", js):
            self.assertTrue((ROOT / 'static' / asset).is_file(), asset)


if __name__ == '__main__':
    unittest.main()
