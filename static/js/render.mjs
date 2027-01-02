import { id } from './api.mjs';

export const el = (tag, cls = '', text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};
export const string = value => typeof value === 'string' ? value : '';

export function button(text, onClick, cls = 'button') {
  const node = el('button', cls, text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

export function webURL(value, image = false) {
  if (typeof value !== 'string' || !value || value.length > 8192) return null;
  try {
    // 根路径形式的图片标记来自上游；不能把它指向本地 API。
    if (!/^(https?:\/\/|\/(?!\/))/.test(value)) return null;
    const url = new URL(value, 'https://oi-debug.mywwzh.top');
    if ((url.protocol === 'https:' || (!image && url.protocol === 'http:')) && !url.username && !url.password)
      return url.href;
  } catch { /* invalid URL */ }
  return null;
}

export function imageURLs(raw) {
  if (!Array.isArray(raw)) return [];
  const set = new Set();
  for (const item of raw.slice(0, 64)) {
    const url = webURL(typeof item === 'string' ? item : item?.url || item?.src || item?.image_url, true);
    if (url) set.add(url);
  }
  return [...set];
}

const ATTACHMENT_KINDS = ['image', 'archive', 'document'];

// 历史消息附件：统一走本地后端代理，避免 CSP 拦截跨域图片。
export function normalizeAttachments(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 16)) {
    const aid = id(item?.id);
    if (!aid) continue;
    const kind = ATTACHMENT_KINDS.includes(item.kind) ? item.kind : 'document';
    out.push({
      id: aid, name: string(item.name) || '附件', kind,
      mime: string(item.mime_type || item.mime), size: metric(item.size_bytes),
      url: `/api/attachments/${aid}`,
    });
  }
  return out;
}

function attachmentNode(item) {
  if (item.kind === 'image') {
    const link = el('a', 'attachment-image');
    link.href = item.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const img = el('img');
    img.src = item.url;
    img.alt = item.name;
    link.append(img);
    return link;
  }
  const link = el('a', 'attachment-file');
  link.href = item.url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.append(el('span', '', '📎'), el('span', 'attachment-file-name', item.name));
  return link;
}

const TOOL_CALL_RE = /^\[\[TOOL_CALL\]\]([\s\S]*)$/;
const TOOL_RESULT_RE = /^\[\[TOOL_RESULT\]\]([\s\S]*)$/;
const PROCESS_TEXT_RE = /^\[\[PROCESS_TEXT\]\]([\s\S]*)$/;
const TITLE_RE = /^\*\*([^*\n]+)\*\*$/;

function tryJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

// arguments 在网关里常是二次编码的 JSON 字符串；解析成对象后按 `键: 值` 展开，
// 解析失败则原样保留，避免把转义后的 \" 与 \n 直接堆给用户。
export function prettyArguments(raw) {
  if (raw == null) return '';
  if (typeof raw !== 'string') return String(raw);
  const data = tryJson(raw);
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return Object.entries(data)
      .map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`)
      .join('\n');
  }
  return raw;
}

// 把上游推理文本拆成概要行、正文段、工具调用三类单元；工具调用与紧随的执行结果合并。
export function parseReasoningParts(raw) {
  const text = String(raw || '').replace(/\r\n?/g, '\n').trim();
  if (!text) return [];
  const parts = [];
  let openTool = null;
  for (const line of text.split(/\n+/).map(s => s.trim()).filter(Boolean)) {
    let match = line.match(TOOL_CALL_RE);
    if (match) {
      const data = tryJson(match[1]);
      if (data && typeof data === 'object') {
        openTool = { type: 'tool', name: String(data.name || ''), args: String(data.arguments ?? ''), result: null };
        parts.push(openTool);
        continue;
      }
    }
    match = line.match(TOOL_RESULT_RE);
    if (match) {
      const data = tryJson(match[1]);
      if (data && typeof data === 'object') {
        const output = String(data.output ?? '');
        const belongs = openTool && openTool.result === null
          && (!openTool.name || !data.name || openTool.name === data.name);
        if (belongs) openTool.result = output;
        else parts.push({ type: 'tool', name: String(data.name || ''), args: '', result: output });
        openTool = null;
        continue;
      }
    }
    match = line.match(PROCESS_TEXT_RE);
    if (match) {
      const data = tryJson(match[1]);
      if (data && typeof data === 'object') {
        const value = String(data.text || '');
        if (value) parts.push({ type: 'body', text: value });
        continue;
      }
    }
    const stripped = line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)?/, '');
    const title = stripped.match(TITLE_RE);
    if (title) { parts.push({ type: 'summary', text: title[1].trim() }); continue; }
    if (stripped.startsWith('**') && !stripped.slice(2).includes('*')) {
      parts.push({ type: 'summary', text: stripped.slice(2).trim() });
      continue;
    }
    const body = stripped.replace(/^\*\*|\*\*$/g, '').trim();
    if (body) parts.push({ type: 'body', text: body });
  }
  return parts;
}

function latestSummary(parts) {
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i].type === 'summary' && parts[i].text) return parts[i].text;
  }
  return '';
}

export function normalizeMessage(raw) {
  if (!raw || !['assistant', 'user'].includes(raw.role)) return null;
  return {
    id: id(raw.id ?? raw.message_id), role: raw.role, content: string(raw.content),
    reasoning: string(raw.reasoning), model: string(raw.model_display_name),
    status: ['error', 'stopped', 'streaming', 'failed', 'cancelled', 'canceled'].includes(raw.status) ? raw.status : 'complete',
    tps: metric(raw.tps), elapsed: metric(raw.elapsed_seconds), images: imageURLs(raw.images),
    attachments: normalizeAttachments(raw.attachments),
  };
}

export const metric = value => {
  if (!['number', 'string'].includes(typeof value) || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= Number.MAX_SAFE_INTEGER ? Math.round(number * 10) / 10 : null;
};

let md;
function renderer() {
  if (md || typeof globalThis.markdownit !== 'function') return md;
  md = globalThis.markdownit({ html: false, linkify: true,
    highlight(code, lang) {
      const h = globalThis.hljs;
      if (code.length > 12000 || !/^[a-z0-9_+#.-]{1,30}$/i.test(lang) || !h?.getLanguage(lang)) return '';
      try { return h.highlight(code, { language: lang, ignoreIllegals: true }).value; }
      catch { return ''; }
    }
  });
  // 只生成可点击链接，不自动拉取远端图片或其他资源。
  md.renderer.rules.image = (tokens, i, options, env, self) => {
    const token = tokens[i];
    const alt = self.renderInlineAsText(token.children || [], options, env);
    const url = webURL(token.attrGet('src'), true);
    return url ? `<a href="${md.utils.escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${md.utils.escapeHtml(alt || '打开图片')}</a>`
      : md.utils.escapeHtml(alt || '图片不可预览');
  };
  md.renderer.rules.link_open = (tokens, i, options, env, self) => {
    const token = tokens[i];
    const url = webURL(token.attrGet('href'));
    token.attrSet('href', url || '#');
    if (url) {
      token.attrSet('target', '_blank');
      token.attrSet('rel', 'noopener noreferrer');
    }
    return self.renderToken(tokens, i, options);
  };
  if (typeof globalThis.texmath === 'function' && globalThis.katex) {
    try {
      // 分隔符各用一次，避免 texmath 把同名解析规则注册覆盖。
      const tm = globalThis.texmath;
      const bracket = tm.rules.brackets;
      const dollars = tm.rules.dollars;
      tm.rules.oi = {
        inline: [{ ...bracket.inline[0], name: 'oi_paren' }, ...dollars.inline],
        block: [...bracket.block.map(rule => ({ ...rule, name: 'oi_bracket_' + rule.name })), ...dollars.block,
          ...tm.rules.beg_end.block.map(rule => ({ ...rule, name: 'oi_env' }))],
      };
      md.use(tm, { engine: globalThis.katex, delimiters: 'oi',
        katexOptions: { throwOnError: false, strict: 'ignore', trust: false, maxExpand: 250, maxSize: 20 } });
    } catch { /* Markdown still works without math. */ }
  }
  return md;
}

function reasoningPre(text, cls) {
  const pre = el('pre', cls);
  pre.append(el('code', '', text));
  return pre;
}

function buildToolNode(part, key, expanded) {
  const item = el('div', 'tool-node' + (expanded ? ' expanded' : ''));
  item.dataset.toolKey = key;
  const head = el('button', 'tool-node-head');
  head.type = 'button';
  head.append(el('span', '', `调用工具 ${part.name || '工具'}`), el('span', 'tool-chevron', '▾'));
  const detail = el('div', 'tool-node-detail');
  if (part.args) detail.append(el('div', 'tool-detail-label', '调用参数'), reasoningPre(prettyArguments(part.args), 'tool-args'));
  if (part.result) detail.append(el('div', 'tool-detail-label', '执行输出'), reasoningPre(part.result, 'tool-output'));
  head.addEventListener('click', () => item.classList.toggle('expanded'));
  item.append(head, detail);
  return item;
}

function renderReasoning(container, raw, summaryEl) {
  const parts = parseReasoningParts(raw);
  if (summaryEl) summaryEl.textContent = latestSummary(parts) || '上游摘要';
  container.replaceChildren();
  if (!parts.length) {
    container.append(reasoningPre(string(raw), 'reasoning-raw'));
    return;
  }
  const expanded = new Set([...container.querySelectorAll('.tool-node.expanded')].map(node => node.dataset.toolKey));
  const fragment = document.createDocumentFragment();
  let toolIndex = 0;
  for (const part of parts) {
    if (part.type === 'summary') fragment.append(el('div', 'reasoning-summary-item', part.text));
    else if (part.type === 'body') fragment.append(el('div', 'reasoning-body-item', part.text));
    else {
      const key = `${toolIndex}:${part.name}`;
      toolIndex += 1;
      fragment.append(buildToolNode(part, key, expanded.has(key)));
    }
  }
  container.append(fragment);
}

function renderContent(target, text, onCopy) {
  target.replaceChildren();
  const render = renderer();
  if (!render || text.length > 180000) {
    target.append(el('pre', '', text));
    return;
  }
  const template = el('template');
  try { template.innerHTML = render.render(text); }
  catch { target.append(el('pre', '', text)); return; }
  for (const pre of template.content.querySelectorAll('pre')) {
    const code = pre.querySelector('code');
    if (!code) continue;
    const lang = [...code.classList].find(c => c.startsWith('language-'))?.slice(9) || '纯文本';
    code.classList.add('hljs');
    const top = el('div', 'code-top');
    top.append(el('span', '', lang), button('复制代码', () => onCopy(code.textContent)));
    const box = el('div', 'code-box');
    pre.replaceWith(box);
    box.append(top, pre);
  }
  for (const table of template.content.querySelectorAll('table')) {
    const wrapper = el('div', 'table-scroll');
    table.replaceWith(wrapper);
    wrapper.append(table);
  }
  target.append(template.content);
}

const messageStatus = {
  streaming: '生成中', stopped: '已停止', interrupted: '流已中断',
  cancelled: '已取消', canceled: '已取消', failed: '失败', error: '失败',
};

export class Transcript {
  constructor({ container, scroller, jump, copy, regenerate }) {
    Object.assign(this, { container, scroller, jump, copy, regenerate });
    this.views = new WeakMap();
    this.scroller.addEventListener('scroll', () => this.syncJump(), { passive: true });
    this.jump.addEventListener('click', () => this.bottom());
  }

  nearBottom() {
    return this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 72;
  }

  bottom() { this.scroller.scrollTop = this.scroller.scrollHeight; this.syncJump(); }
  syncJump() { this.jump.hidden = this.nearBottom(); }

  reset(messages, welcome) {
    this.views = new WeakMap();
    this.container.replaceChildren(...(messages.length ? messages.map(m => this.create(m)) : [welcome]));
    this.bottom();
  }

  append(message) {
    this.container.querySelector('.welcome')?.remove();
    this.container.append(this.create(message));
  }

  replace(previous, message) {
    const view = this.views.get(previous);
    if (view) {
      view.article.replaceWith(this.create(message));
      this.views.delete(previous);
    } else this.append(message);
  }

  create(m) {
    const article = el('article', `message ${m.role}`);
    const meta = el('div', 'message-meta');
    meta.append(el('strong', '', m.role === 'user' ? '你' : '助手'));
    const info = el('span');
    meta.append(info);
    const reason = el('details', 'reasoning');
    reason.hidden = true;
    const reasonSummary = el('summary', '', '上游摘要');
    const reasonBody = el('div', 'reasoning-list');
    reason.append(reasonSummary, reasonBody);
    const body = el('div', m.role === 'user' ? 'message-body' : 'markdown');
    const attachments = el('div', 'message-attachments');
    attachments.hidden = true;
    const images = el('div', 'image-links');
    images.hidden = true;
    const actions = el('div', 'message-actions');
    const copy = button(m.role === 'assistant' ? '复制 Markdown' : '复制消息', () => this.copy(m.content));
    const regen = button('重新生成', () => this.regenerate(m));
    regen.hidden = true;
    actions.append(copy, regen);
    article.append(meta, reason, body, attachments, images, actions);
    this.views.set(m, { article, info, body, attachments, reason, reasonSummary, reasonBody, images, copy, regen });
    this.update(m);
    return article;
  }

  update(m) {
    const v = this.views.get(m);
    if (!v) return;
    const follow = this.nearBottom();
    v.info.textContent = [m.model, messageStatus[m.status], m.tps != null ? `${m.tps} tok/s` : '',
      m.elapsed != null ? `${m.elapsed} 秒` : ''].filter(Boolean).join(' · ');
    if (m.reasoning !== v.lastReason) {
      v.lastReason = m.reasoning;
      v.reason.hidden = !m.reasoning;
      renderReasoning(v.reasonBody, m.reasoning, v.reasonSummary);
    }
    if (m.content !== v.lastText || (!m.content && m.status !== v.lastStatus)) {
      v.lastText = m.content;
      v.lastStatus = m.status;
      if (m.role === 'user') v.body.textContent = m.content;
      else if (m.content) renderContent(v.body, m.content, this.copy);
      else v.body.replaceChildren(el('div', 'placeholder', m.status === 'streaming' ? '等待回复…' : '没有收到正文。'));
    }
    if (m.attachments !== v.lastAttachments) {
      v.lastAttachments = m.attachments;
      const list = m.attachments || [];
      v.attachments.replaceChildren(...list.map(attachmentNode));
      v.attachments.hidden = !list.length;
    }
    if (m.images !== v.lastImages) {
      v.lastImages = m.images;
      const links = (m.images || []).map((url, index) => {
        const link = el('a', 'button', `打开图片 ${index + 1} ↗`);
        Object.assign(link, { href: url, target: '_blank', rel: 'noopener noreferrer' });
        return link;
      });
      v.images.replaceChildren(...links);
      v.images.hidden = !links.length;
    }
    v.copy.hidden = !m.content;
    if (follow) this.bottom(); else this.syncJump();
  }

  regenState(messages, eligible, disabled) {
    for (const m of messages) {
      const v = this.views.get(m);
      if (!v) continue;
      v.regen.hidden = m !== eligible;
      v.regen.disabled = disabled;
    }
  }
}
