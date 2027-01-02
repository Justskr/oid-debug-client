export class RequestError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

export function id(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  const text = typeof value === 'number' || typeof value === 'string' ? String(value) : '';
  return /^[0-9]{1,24}$/.test(text) ? text : null;
}

function connect(path, options) {
  return fetch(path, {
    method: options.method || 'GET', signal: options.signal, redirect: 'error', cache: 'no-store',
    headers: { 'X-OI-Client': '1', ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
}

async function readData(response) {
  const data = await response.json().catch(() => null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new RequestError('本地服务没有返回有效数据。', response.status);
  }
  if (!response.ok || (data.code != null && ![200, 202, 204].includes(Number(data.code)))) {
    const status = response.ok ? Number(data.code) || 502 : response.status;
    const message = typeof data.msg === 'string' && data.msg.trim() ? data.msg.slice(0, 250) : `请求失败（${status}）。`;
    throw new RequestError(message, status);
  }
  return data;
}

export async function api(path, options = {}) {
  return readData(await connect(path, options));
}

// 分片上传：正文为原始 Blob/ArrayBuffer，不走 JSON 编码。
export async function apiRaw(path, options = {}) {
  const response = await fetch(path, {
    method: options.method || 'POST', signal: options.signal, redirect: 'error', cache: 'no-store',
    headers: { 'X-OI-Client': '1', ...(options.contentType ? { 'Content-Type': options.contentType } : {}) },
    body: options.body,
  });
  return readData(response);
}

const MAX_FRAME = 4 * 1024 * 1024;

// 可接受任意网络分块，支持 LF、CRLF、CR、多行 data、注释、命名事件。
export class SSEParser {
  constructor() {
    this.line = '';
    this.data = [];
    this.size = 0;
    this.event = '';
    this.skipLF = false;
  }

  *push(chunk) {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk.charCodeAt(i);
      if (this.skipLF) {
        this.skipLF = false;
        if (ch === 10) { start = i + 1; continue; }
      }
      if (ch !== 10 && ch !== 13) continue;
      this.line += chunk.slice(start, i);
      if (this.line.length > MAX_FRAME) throw new RequestError('事件流单行过长。');
      const frame = this.consume(this.line);
      this.line = '';
      this.skipLF = ch === 13;
      start = i + 1;
      if (frame) yield frame;
    }
    this.line += chunk.slice(start);
    if (this.line.length > MAX_FRAME) throw new RequestError('事件流单行过长。');
  }

  consume(line) {
    if (!line) {
      const frame = this.data.length ? { event: this.event || 'message', data: this.data.join('\n') } : null;
      this.data = [];
      this.event = '';
      this.size = 0;
      return frame;
    }
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const key = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (key === 'data') {
      this.size += value.length + 1;
      if (this.size > MAX_FRAME) throw new RequestError('事件流单帧过大。');
      this.data.push(value);
    } else if (key === 'event') this.event = value;
    return null;
  }
}

export async function* stream(messageId, signal) {
  const response = await connect(`/api/stream/${messageId}`, { signal });
  if (!response.ok) {
    await readData(response);
    throw new RequestError('无法打开回复流。', response.status);
  }
  if (!response.headers.get('Content-Type')?.toLowerCase().startsWith('text/event-stream') || !response.body) {
    throw new RequestError('本地服务没有返回回复流。');
  }
  const decoder = new TextDecoder();
  const parser = new SSEParser();
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
      for (const frame of parser.push(text)) {
        let payload;
        try { payload = JSON.parse(frame.data); } catch { continue; }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue;
        yield { ...payload, type: typeof payload.type === 'string' ? payload.type : frame.event };
      }
      if (done) break;
    }
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
