import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SSEParser, api, id, stream } from '../static/js/api.mjs';
import { imageURLs, normalizeAttachments, normalizeMessage, parseReasoningParts, prettyArguments, webURL } from '../static/js/render.mjs';
import { Preferences } from '../static/js/preferences.mjs';

const frame = (event, data) => ({ event, data });

test('SSE 支持跨块 CRLF、CR、注释、命名事件和多行负载', () => {
  const parser = new SSEParser();
  const chunks = [': hello\r', '\n\r\nevent: delta\r', '\ndata: {\r\ndata: "text":"中"\r', '\ndata: }\r\n\r', '\ndata: 42\r\r'];
  assert.deepEqual(chunks.flatMap(chunk => [...parser.push(chunk)]), [frame('delta', '{\n"text":"中"\n}'), frame('message', '42')]);
});

test('SSE 不交付未闭合事件，且限制事件帧大小', () => {
  const parser = new SSEParser();
  assert.deepEqual([...parser.push('data: partial\n')], []);
  assert.throws(() => [...parser.push('x'.repeat(4 * 1024 * 1024 + 1))], /过长/);
});

test('fetch 流增量解码 UTF-8，保留命名事件并忽略坏 JSON', async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (_url, options) => {
      assert.equal(options.headers['X-OI-Client'], '1');
      const parts = new TextEncoder().encode('event: delta\r\ndata: {"text":"题解"}\r\n\r\ndata: malformed\n\ndata: {"type":"complete"}\n\n');
      const body = new ReadableStream({ start(controller) { for (const byte of parts) controller.enqueue(Uint8Array.of(byte)); controller.close(); } });
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
    };
    const seen = [];
    for await (const value of stream('42', new AbortController().signal)) seen.push(value);
    assert.deepEqual(seen, [{ text: '题解', type: 'delta' }, { type: 'complete' }]);
  } finally { globalThis.fetch = original; }
});

test('API 可区分 HTTP 与应用错误；不会把无效 JSON 当成功', async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('{"code":403,"msg":"上游拒绝"}', { status: 200 });
    await assert.rejects(api('/api/quota'), { status: 403, message: '上游拒绝' });
    globalThis.fetch = async () => new Response('null', { status: 200 });
    await assert.rejects(api('/api/quota'), /没有返回有效数据/);
  } finally { globalThis.fetch = original; }
});

test('ID 无损载入，图片仅作为外链，消息字段保守降级', () => {
  assert.equal(id('9007199254740993'), '9007199254740993');
  assert.equal(id(9007199254740992), null);
  assert.equal(id('bad/1'), null);
  assert.equal(webURL('javascript:0'), null);
  assert.equal(webURL('https://name:secret@example.invalid/x'), null);
  assert.deepEqual(imageURLs([{ url: '/img.png' }, '/img.png', 'http://example.invalid/x']), ['https://oi-debug.mywwzh.top/img.png']);
  assert.equal(normalizeMessage({ role: 'assistant', id: '9', content: {}, reasoning: false }).content, '');
  const withAttachments = normalizeMessage({ role: 'user', id: '9', content: '图',
    attachments: [{ id: '2955', kind: 'image', name: 'a.png', mime_type: 'image/png', size_bytes: 1234, url: '/api/chat/attachments/2955' }] });
  assert.equal(withAttachments.attachments.length, 1);
  assert.equal(withAttachments.attachments[0].id, '2955');
  assert.equal(withAttachments.attachments[0].url, '/api/attachments/2955');
  assert.equal(withAttachments.attachments[0].name, 'a.png');
  assert.deepEqual(normalizeAttachments([{ id: 'x' }, { id: '2956' }]).map(a => a.id), ['2956']);
});

test('推理摘要拆分为概要、正文与工具调用，并解码二次编码参数和输出', () => {
  const args = JSON.stringify({ command: 'ls -lah attachments' });
  const call = JSON.stringify({ name: 'runTerminal', arguments: args });
  const result = JSON.stringify({ name: 'runTerminal', output: '工作目录: /workspace\n退出码: 0' });
  const raw = `[[TOOL_CALL]]${call}\n[[TOOL_RESULT]]${result}\n**整理讲义大纲**\n先按大纲顺序梳理必修 1 与必修 2。`;
  const parts = parseReasoningParts(raw);
  assert.equal(parts.length, 3);
  assert.equal(parts[0].type, 'tool');
  assert.equal(parts[0].name, 'runTerminal');
  assert.equal(prettyArguments(parts[0].args), 'command: ls -lah attachments');
  assert.equal(parts[0].result, '工作目录: /workspace\n退出码: 0');
  assert.equal(parts[1].type, 'summary');
  assert.equal(parts[1].text, '整理讲义大纲');
  assert.equal(parts[2].type, 'body');
  assert.equal(parts[2].text, '先按大纲顺序梳理必修 1 与必修 2。');
  assert.equal(prettyArguments('not-json'), 'not-json');
  assert.deepEqual(parseReasoningParts(''), []);
});

test('草稿默认不落盘、按会话分开，可开启或清除，并与演示隔离', () => {
  const storage = new Map();
  globalThis.localStorage = { getItem: key => storage.get(key), setItem: (k, v) => storage.set(k, v) };
  try {
    const prefs = new Preferences(false);
    assert.equal(prefs.enabled, false);
    prefs.set('new', '草稿');
    prefs.set('123', '另一个草稿');
    assert.equal(prefs.get('new'), '草稿');
    assert.equal(new Preferences(false).get('new'), '');
    assert.equal(prefs.setEnabled(true), true);
    assert.equal(new Preferences(false).get('123'), '另一个草稿');
    assert.equal(new Preferences(true).get('123'), '');
    assert.equal(prefs.setEnabled(false), true);
    assert.equal(prefs.get('123'), '');
    assert.equal(new Preferences(false).get('123'), '');
  } finally { delete globalThis.localStorage; }
});
