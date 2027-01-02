import { api, apiRaw, id, stream, RequestError } from './js/api.mjs';
import { Preferences } from './js/preferences.mjs';
import { Transcript, button, el, imageURLs, metric, normalizeMessage, string } from './js/render.mjs';

const $ = name => document.getElementById(name);
const ui = Object.fromEntries([
  'layout', 'sidebar', 'sidebar-toggle', 'sidebar-close', 'sidebar-scrim', 'conversations', 'search',
  'history-count', 'workspace', 'refresh', 'new-chat', 'quota', 'model', 'mode-indicator', 'chat-title', 'chat-meta',
  'prompt', 'compose-help', 'composer-form', 'status', 'send', 'stop', 'transcript', 'messages', 'jump', 'export',
  'settings', 'open-settings', 'settings-close', 'theme', 'drafts', 'login-form', 'login-info', 'cookie',
  'login-save', 'disconnect', 'settings-status', 'version', 'confirm', 'confirm-text',
  'attachment-preview', 'file-input', 'attach',
].map(key => [key, $(key)]));
const state = { ready: false, configured: false, demo: false, models: [], model: '', defaultModel: '',
  conversations: [], listError: '', current: null, messages: [], loading: null, job: null,
  deleting: new Set(), savingSettings: false, savingModel: false, account: 0, warning: '',
  count: null, limit: null, listSeq: 0, quotaSeq: 0 };
const pending = [];
const MAX_ATTACHMENTS = 10;
let prefs = new Preferences(false);
let draftTimer;
let setupFocus;
let refreshInFlight = false;
const mobile = matchMedia('(max-width: 800px)');
const lock = () => !!(state.job || state.savingSettings || state.savingModel || state.deleting.size);
const readyToSend = () => state.ready && state.configured && !lock() && !state.loading
  && !state.deleting.has(state.current?.id) && !!state.model && (state.current || !state.messages.length);
const draftKey = () => state.current?.id || 'new';
const pendingReady = () => pending.length > 0 && pending.every(a => a.status === 'done');
const pendingBusy = () => pending.some(a => a.status === 'hashing' || a.status === 'uploading');
const pendingError = () => pending.some(a => a.status === 'error');

function status(message, type = '', target = ui.status) {
  target.textContent = message;
  target.classList.toggle('error', type === 'error');
}
function errText(error) {
  if (error?.name === 'AbortError') return '请求已中止。';
  return error instanceof RequestError ? error.message : '无法连接本地服务，请检查客户端是否仍在运行。';
}
function resizeInput() {
  ui.prompt.style.height = 'auto';
  ui.prompt.style.height = `${ui.prompt.scrollHeight}px`;
}
function saveDraft(value = ui.prompt.value, key = draftKey()) { return prefs.set(key, value); }
function inputChanged() {
  resizeInput();
  syncControls();
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => { if (!saveDraft()) status('浏览器存储不可写或已满；草稿仅保留在当前页面。', 'error'); }, 200);
}
function restoreDraft() {
  clearTimeout(draftTimer);
  ui.prompt.value = prefs.get(draftKey());
  resizeInput();
}

// —— 附件：粘贴 / 拖拽 / 选择图片，分片上传后随消息发送 ——

function randomHex(length) {
  const bytes = new Uint8Array(length / 2);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function fileFingerprint(file) {
  // 非安全上下文没有 SubtleCrypto；降级为随机指纹，仅放弃秒传，分片上传照常。
  if (!globalThis.crypto?.subtle || !globalThis.isSecureContext) return randomHex(64);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function formatSize(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function updatePendingCard(item) {
  if (!item.node) return;
  item.node.dataset.state = item.status;
  if (item.status === 'hashing') item.stateNode.textContent = '正在校验文件…';
  else if (item.status === 'uploading') item.stateNode.textContent = `${formatSize(item.size)} · 上传 ${Math.round(item.progress * 100)}%`;
  else if (item.status === 'done') item.stateNode.textContent = item.instant ? `${formatSize(item.size)} · 秒传完成` : `${formatSize(item.size)} · 上传完成`;
  else item.stateNode.textContent = `${formatSize(item.size)} · ${item.error || '上传失败'}，点击重试`;
}

function pendingCard(item) {
  const node = el('div', 'attachment-card');
  node.dataset.state = item.status;
  const thumb = el('span', 'attachment-thumb');
  const img = el('img');
  img.src = item.previewUrl;
  img.alt = item.name;
  thumb.append(img);
  const body = el('span', 'attachment-card-body');
  body.append(el('span', 'attachment-card-name', item.name), el('span', 'attachment-card-state'));
  const remove = button('×', () => removePending(item), 'attachment-remove');
  remove.setAttribute('aria-label', `移除 ${item.name}`);
  node.append(thumb, body, remove);
  item.node = node;
  item.stateNode = body.querySelector('.attachment-card-state');
  updatePendingCard(item);
  node.addEventListener('click', () => { if (item.status === 'error') continueUpload(item); });
  return node;
}

function finishPending(item) {
  item.progress = 1;
  if (item.previewUrl) { URL.revokeObjectURL(item.previewUrl); item.previewUrl = ''; }
  updatePendingCard(item);
}

function addAttachments(files) {
  if (state.demo) { status('离线演示不支持附件。', 'error'); return; }
  const incoming = [...files].filter(f => f && f.type && f.type.startsWith('image/'));
  if (!incoming.length) return;
  const room = MAX_ATTACHMENTS - pending.length;
  if (room <= 0) { status(`每条消息最多 ${MAX_ATTACHMENTS} 个附件。`, 'error'); return; }
  for (const file of incoming.slice(0, room)) {
    if (!file.size) { status(`${file.name || '未命名图片'} 是空文件。`, 'error'); continue; }
    if (file.size > 20 * 1024 * 1024) { status(`${file.name || '未命名图片'} 超过 20 MB 限制。`, 'error'); continue; }
    const item = {
      key: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      file, name: file.name || '粘贴的图片', size: file.size, kind: 'image',
      status: 'hashing', progress: 0, error: '', instant: false, attachment: null,
      uploadInfo: null, cancelled: false, previewUrl: URL.createObjectURL(file),
    };
    pending.push(item);
    ui['attachment-preview'].append(pendingCard(item));
    ui['attachment-preview'].hidden = false;
    continueUpload(item);
  }
  syncControls();
}

function clearPending() {
  for (const item of pending) {
    item.cancelled = true;
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
  }
  pending.length = 0;
  ui['attachment-preview'].replaceChildren();
  ui['attachment-preview'].hidden = true;
}

async function removePending(item) {
  item.cancelled = true;
  pending.splice(pending.indexOf(item), 1);
  if (item.previewUrl) { URL.revokeObjectURL(item.previewUrl); item.previewUrl = ''; }
  if (item.uploadInfo && item.status !== 'done') {
    apiRaw(`/api/attachments/uploads/${item.uploadInfo.uploadId}`, { method: 'DELETE' }).catch(() => {});
  }
  item.node?.remove();
  if (!pending.length) ui['attachment-preview'].hidden = true;
  syncControls();
}

const chunkLength = (item, index) => {
  const info = item.uploadInfo;
  return index < info.totalChunks - 1 ? info.chunkSize : item.size - info.chunkSize * (info.totalChunks - 1);
};

async function uploadChunk(item, index) {
  const info = item.uploadInfo;
  const start = index * info.chunkSize;
  const end = Math.min(item.size, start + info.chunkSize);
  const blob = item.file.slice(start, end);
  await apiRaw(`/api/attachments/uploads/${info.uploadId}/chunks/${index}`, {
    method: 'PUT', body: blob, contentType: item.file.type || 'application/octet-stream',
  });
  if (item.cancelled) return;
  info.received.add(index);
  item.progress = info.received.size / info.totalChunks;
  updatePendingCard(item);
}

async function uploadMissingChunks(item) {
  const info = item.uploadInfo;
  const missing = [];
  for (let i = 0; i < info.totalChunks; i += 1) if (!info.received.has(i)) missing.push(i);
  let cursor = 0;
  const worker = async () => {
    while (cursor < missing.length) {
      if (item.cancelled) return;
      const index = missing[cursor];
      cursor += 1;
      await uploadChunk(item, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, missing.length) }, worker));
}

async function completeUpload(item) {
  const info = item.uploadInfo;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const data = await apiRaw(`/api/attachments/uploads/${info.uploadId}/complete`, { method: 'POST' });
    if (data.attachment) {
      item.attachment = data.attachment;
      item.status = 'done';
      finishPending(item);
      return;
    }
    if (Array.isArray(data.missing) && data.missing.length) {
      data.missing.forEach(index => info.received.delete(index));
      await uploadMissingChunks(item);
      continue;
    }
    throw new RequestError(typeof data.msg === 'string' && data.msg ? data.msg : '上传合并失败');
  }
  throw new RequestError('上传合并失败，请重试');
}

async function continueUpload(item) {
  if (item.cancelled) return;
  try {
    if (!item.uploadInfo) {
      item.status = 'hashing';
      item.error = '';
      updatePendingCard(item);
      const sha256 = await fileFingerprint(item.file);
      if (item.cancelled) return;
      const data = await api('/api/attachments/init', {
        method: 'POST', body: { name: item.name, size: item.size, sha256 },
      });
      if (item.cancelled) return;
      if (data.instant) {
        item.attachment = data.attachment;
        item.instant = true;
        item.status = 'done';
        finishPending(item);
        return;
      }
      item.uploadInfo = {
        uploadId: data.upload_id, chunkSize: data.chunk_size, totalChunks: data.total_chunks,
        received: new Set(data.received || []),
      };
    }
    item.status = 'uploading';
    item.error = '';
    updatePendingCard(item);
    await uploadMissingChunks(item);
    if (item.cancelled) return;
    await completeUpload(item);
  } catch (error) {
    if (item.cancelled) return;
    item.status = 'error';
    item.error = error instanceof RequestError ? error.message : '上传中断，请重试';
    updatePendingCard(item);
    status(`${item.name}：${item.error}`, 'error');
  }
  syncControls();
}

const transcript = new Transcript({ container: ui.messages, scroller: ui.transcript, jump: ui.jump,
  copy: copyText, regenerate: message => submit(message) });

function eligibleMessage() {
  const last = state.messages[state.messages.length - 1];
  // 上游未核实分支语义，仅允许重试对话末尾的一条助手回复。
  return last?.role === 'assistant' && last.id && last.status !== 'streaming' ? last : null;
}

function syncControls() {
  const active = state.job;
  ui.send.hidden = !!active?.id;
  ui.send.textContent = active ? '提交中…' : '发送 ↗';
  ui.send.disabled = !readyToSend() || pendingBusy() || pendingError()
    || (!ui.prompt.value.trim() && !pendingReady());
  ui.stop.hidden = !active?.id;
  ui.stop.disabled = !!active?.cancelling;
  ui.stop.textContent = active?.cancelling ? '正在停止…' : '停止生成';
  ui.model.disabled = !state.ready || lock() || !!state.loading;
  ui['new-chat'].disabled = !state.ready || lock();
  ui['open-settings'].disabled = !state.ready || lock();
  ui.refresh.disabled = !state.ready || !state.configured || state.savingSettings || refreshInFlight;
  ui.export.disabled = !state.messages.length || !!state.loading || !!active || state.savingSettings;
  ui['login-save'].disabled = state.savingSettings;
  ui.disconnect.disabled = !state.configured || state.savingSettings;
  transcript.regenState(state.messages, eligibleMessage(), !readyToSend());
}

function updateHeading() {
  ui['chat-title'].textContent = state.current?.title || '新对话';
  const count = state.count ?? state.messages.length;
  const base = state.demo ? '本地示例 · 不访问上游' : !state.configured ? '未配置上游会话' : '本地工作台';
  ui['chat-meta'].textContent = state.loading ? '正在载入所选对话…' : !state.current && !count ? base :
    `${count} 条消息${state.limit != null ? ` · 上限 ${state.limit} 条` : ''}`;
  document.title = `${ui['chat-title'].textContent} · OI Debug`;
}

function setModel(value) {
  state.model = state.models.some(m => m.id === value) ? value : state.defaultModel;
  ui.model.value = state.model;
}

function welcome() {
  const wrap = el('div', 'welcome');
  wrap.append(el('div', 'eyebrow', state.demo ? 'OFFLINE DEMO' : 'LOCAL WORKBENCH'));
  if (state.ready && !state.configured) {
    wrap.append(el('h2', '', '连接后开始对话'), el('p', '', '常规会话配置只保存在本机。历史记录和模型能力以原站为准。'),
      button('打开连接设置', openSettings, 'button primary'));
  } else {
    wrap.append(el('h2', '', state.current ? '这条对话还没有消息' : '今天想解决什么？'),
      el('p', '', '粘贴一段代码、梳理一道题，或从下面的示例起步。支持 Markdown、代码高亮和数学公式。'));
    const suggestions = el('div', 'suggestions');
    for (const [title, text] of [['分析复杂度', '请分析下面代码的时间复杂度和空间复杂度：\n\n'],
      ['排查错误', '下面是我的代码和一个出错的样例，请先复现计算过程，然后指出最小修改：\n\n'],
      ['整理算法笔记', '请帮我整理一道题的解法，包含思路、正确性证明、复杂度和边界情况。']]) {
      suggestions.append(button(title, () => {
        if (!ui.prompt.value.trim()) {
          ui.prompt.value = text;
          ui.prompt.setSelectionRange(text.length, text.length);
          inputChanged();
        }
        ui.prompt.focus();
      }));
    }
    wrap.append(suggestions);
  }
  return wrap;
}

function renderHistory() {
  const list = ui.conversations;
  const scroll = list.scrollTop;
  const focused = document.activeElement?.dataset.historyKey;
  const query = ui.search.value.trim().toLocaleLowerCase();
  const groups = new Map();
  for (const row of state.conversations) {
    if (query && !`${row.title} ${row.group}`.toLocaleLowerCase().includes(query)) continue;
    if (!groups.has(row.group)) groups.set(row.group, []);
    groups.get(row.group).push(row);
  }
  const nodes = [];
  let focusTarget;
  let matches = 0;
  if (state.listError) nodes.push(el('p', 'list-note', state.listError));
  for (const [group, rows] of groups) {
    const section = el('section');
    section.append(el('h2', 'group-title', group));
    for (const row of rows) {
      matches++;
      const current = row.id === state.current?.id;
      const box = el('div', `history-row${current ? ' active' : ''}`);
      const select = button(row.title, () => selectConversation(row.id), 'select-chat');
      select.title = row.title;
      select.dataset.historyKey = `open:${row.id}`;
      if (current) select.setAttribute('aria-current', 'true');
      if (state.loading?.id === row.id) select.setAttribute('aria-busy', 'true');
      const remove = button('×', () => deleteConversation(row), 'icon remove');
      remove.dataset.historyKey = `delete:${row.id}`;
      remove.setAttribute('aria-label', `删除对话：${row.title}`);
      remove.title = '删除对话';
      select.disabled = lock() || state.deleting.has(row.id);
      remove.disabled = lock() || !!state.loading || state.deleting.size > 0;
      if (select.dataset.historyKey === focused) focusTarget = select;
      if (remove.dataset.historyKey === focused) focusTarget = remove;
      box.append(select, remove);
      section.append(box);
    }
    nodes.push(section);
  }
  if (!matches && !state.listError) nodes.push(el('p', 'list-note', query ? '没有匹配的历史对话。' :
    state.configured ? '暂无历史对话。' : '连接后可以查看历史对话。'));
  ui['history-count'].textContent = state.configured ? String(matches) : '';
  list.replaceChildren(...nodes);
  list.scrollTop = scroll;
  if (focusTarget && !focusTarget.disabled) focusTarget.focus({ preventScroll: true });
}

function renderQuota(data) {
  const node = ui.quota;
  node.replaceChildren();
  node.append(el('strong', '', string(data.group) || '上游额度'));
  for (const [name, raw] of [['5 小时', data.five_hour_percent], ['30 天', data.monthly_percent]]) {
    const n = metric(raw);
    const row = el('div', 'quota-line');
    const progress = el('progress');
    progress.max = 100;
    progress.value = Math.min(100, n ?? 0);
    progress.setAttribute('aria-label', `${name}额度`);
    progress.hidden = n == null;
    row.append(el('span', '', name), progress, el('span', '', n == null ? '—' : `${n}%`));
    node.append(row);
  }
  const remaining = metric(data.image_quota?.remaining);
  const limit = metric(data.image_quota?.limit);
  node.append(el('p', '', `图片剩余 ${remaining ?? '—'} / ${limit ?? '—'}`));
}

async function loadQuota() {
  const account = state.account;
  const seq = ++state.quotaSeq;
  try {
    const data = await api('/api/quota');
    if (seq === state.quotaSeq && account === state.account) renderQuota(data);
  } catch (error) {
    if (seq === state.quotaSeq && account === state.account) ui.quota.textContent = `额度：${errText(error)}`;
  }
}

async function loadHistory() {
  const account = state.account;
  const seq = ++state.listSeq;
  try {
    const data = await api('/api/conversations');
    if (seq !== state.listSeq || account !== state.account) return;
    if (!Array.isArray(data.conversations)) throw new RequestError('会话列表格式不正确。');
    const seen = new Set();
    state.conversations = data.conversations.flatMap(row => {
      const cid = id(row?.id);
      if (!cid || seen.has(cid)) return [];
      seen.add(cid);
      return [{ id: cid, title: string(row.title) || '新对话', group: string(row.group) || '未分组' }];
    });
    const known = state.conversations.find(row => row.id === state.current?.id);
    if (known && state.current.title === '新对话') { state.current.title = known.title; updateHeading(); }
    state.listError = '';
  } catch (error) {
    if (seq !== state.listSeq || account !== state.account) return;
    state.listError = `历史列表：${errText(error)}`;
  }
  renderHistory();
}

async function refresh() {
  if (!state.configured || refreshInFlight) return;
  refreshInFlight = true;
  syncControls();
  try { await Promise.all([loadHistory(), loadQuota()]); }
  finally { refreshInFlight = false; syncControls(); }
}

function abandonLoad() {
  if (state.loading) state.loading.controller.abort();
  state.loading = null;
}

function switchView(current = null, messages = [], count = null, limit = null) {
  state.current = current;
  state.messages = messages;
  state.count = count;
  state.limit = limit;
  clearPending();
  restoreDraft();
  updateHeading();
  renderHistory();
  transcript.reset(messages, welcome());
  syncControls();
}

async function selectConversation(cid) {
  if (lock() || state.deleting.has(cid) || state.loading?.id === cid) return;
  abandonLoad();
  const token = { id: cid, controller: new AbortController() };
  state.loading = token;
  status('正在加载对话…');
  syncControls();
  updateHeading();
  renderHistory();
  try {
    const data = await api(`/api/conversations/${cid}`, { signal: token.controller.signal });
    if (state.loading !== token) return;
    const detail = data.conversation;
    if (id(detail?.id) !== cid || !Array.isArray(data.messages)) throw new RequestError('上游对话数据格式不正确。');
    saveDraft();
    state.loading = null;
    setModel(id(detail.model_id) || state.defaultModel);
    switchView({ id: cid, title: string(detail.title) || '新对话' },
      data.messages.map(normalizeMessage).filter(Boolean), metric(data.message_count), metric(data.message_limit));
    drawer(false, true);
    status('');
  } catch (error) {
    if (state.loading !== token) return;
    state.loading = null;
    status(`加载失败：${errText(error)}`, 'error');
    updateHeading();
    syncControls();
    renderHistory();
  }
}

function newChat() {
  if (lock()) return;
  abandonLoad();
  saveDraft();
  setModel(state.defaultModel);
  switchView();
  drawer(false);
  ui.prompt.focus();
  status('');
}

function confirmAction(text) {
  if (ui.confirm.open) return Promise.resolve(false);
  ui['confirm-text'].textContent = text;
  ui.confirm.returnValue = 'cancel';
  return new Promise(resolve => {
    ui.confirm.addEventListener('close', () => resolve(ui.confirm.returnValue === 'yes'), { once: true });
    ui.confirm.showModal();
  });
}

async function deleteConversation(row) {
  if (lock() || state.loading || state.deleting.size) return;
  if (!await confirmAction(`删除「${row.title}」？这也会删除原站上的对话，不能从客户端撤销。`)) return;
  if (lock() || state.loading || state.deleting.size) return;
  state.deleting.add(row.id);
  syncControls();
  renderHistory();
  try {
    await api(`/api/conversations/${row.id}/delete`, { method: 'POST' });
    ++state.listSeq;
    state.conversations = state.conversations.filter(c => c.id !== row.id);
    prefs.set(row.id, '');
    if (state.current?.id === row.id) {
      clearTimeout(draftTimer);
      // 不调用 newChat：不能把刚删的草稿重新保存。
      setModel(state.defaultModel);
      switchView();
    }
    status('已删除对话。');
    loadHistory();
  } catch (error) { status(`删除失败：${errText(error)}`, 'error'); }
  finally { state.deleting.delete(row.id); syncControls(); renderHistory(); }
}

function jobDone(job, result, text) {
  if (state.job !== job) return;
  clearTimeout(job.paint);
  job.controller.abort();
  state.job = null;
  if (job.message) {
    job.message.status = result;
    transcript.update(job.message);
  }
  const unresolved = job.message && !state.current;
  status(unresolved ? `${text} 未收到对话编号，请刷新历史并从列表打开对话，或另建新对话。` : text,
    (unresolved || ['error', 'interrupted'].includes(result)) ? 'error' : '');
  updateHeading();
  syncControls();
  renderHistory();
  if (job.id) {
    loadHistory();
    loadQuota();
  }
}

function queuePaint(job) {
  if (job.paint != null) return;
  job.paint = setTimeout(() => {
    job.paint = null;
    if (state.job === job) transcript.update(job.message);
  }, 90);
}

function attachConversation(value, job) {
  const cid = id(value);
  if (!cid || state.current?.id === cid) return;
  if (job.origin && job.origin !== cid) return; // 不覆盖用户原来打开的对话。
  const pending = ui.prompt.value;
  clearTimeout(draftTimer);
  if (draftKey() === 'new' && pending) {
    prefs.set('new', '');
    prefs.set(cid, pending);
  }
  state.current = { id: cid, title: state.conversations.find(c => c.id === cid)?.title || '新对话' };
  updateHeading();
  renderHistory();
}

function handleEvent(job, event) {
  const m = job.message;
  switch (event.type) {
    case 'start':
      attachConversation(event.conversation_id, job);
      m.model = string(event.model) || m.model;
      if (!job.cancelling) status('正在等待回复…');
      break;
    case 'delta': m.content += string(event.text); break;
    case 'reasoning': m.reasoning += string(event.text); break;
    case 'restart': m.content = ''; m.reasoning = ''; m.images = []; m.tps = null; break;
    case 'status': if (!job.cancelling) status(string(event.message).slice(0, 250) || '上游正在处理…'); break;
    case 'images': {
      const urls = imageURLs(event.images ?? event.urls ?? event.data);
      m.images = [...new Set([...(m.images || []), ...urls])].slice(0, 64);
      if (!urls.length && !m.images.length && !job.cancelling) status('上游返回了图片事件，但未提供可识别的链接。');
      break;
    }
    case 'tps': m.tps = metric(event.out_tps); break;
    case 'complete':
      m.elapsed = metric(event.elapsed_seconds);
      jobDone(job, 'complete', '生成完成。');
      return;
    case 'error': jobDone(job, 'error', `生成失败：${string(event.message).slice(0, 250) || '上游返回错误。'}`); return;
    default: return;
  }
  if (m.content.length + m.reasoning.length > 4_000_000) {
    m.content = m.content.slice(0, 3_000_000);
    m.reasoning = m.reasoning.slice(0, 1_000_000);
    jobDone(job, 'interrupted', '回复超过本地显示限制，已断开接收；上游生成可能仍在继续。');
    return;
  }
  queuePaint(job);
}

async function submit(previous) {
  if (!readyToSend() || (previous && previous !== eligibleMessage())) return;
  const text = ui.prompt.value;
  if (previous) {
    if (!text.trim()) return;
  } else if (pendingBusy()) {
    status('附件还在上传中，请稍候。', 'error');
    return;
  } else if (pendingError()) {
    status('有附件上传失败，请移除失败项后重试。', 'error');
    return;
  } else if (!text.trim() && !pendingReady()) {
    return;
  }
  const sentAttachments = pending.filter(a => a.status === 'done').map(a => ({
    id: a.attachment.id, name: a.name, kind: 'image',
    mime: a.file.type || '', url: `/api/attachments/${a.attachment.id}`,
  }));
  const attachmentIds = sentAttachments.map(a => a.id);
  const job = { controller: new AbortController(), id: null, message: null, origin: state.current?.id,
    cancelling: false, paint: null, streamEnded: '' };
  state.job = job; // 必须在首次 await 之前加锁，避免重复提交与切换串线。
  status(previous ? '正在提交重新生成请求…' : '正在发送…');
  syncControls();
  renderHistory();
  try {
    const body = previous ? { regenerate_message_id: previous.id, model_id: state.model }
      : { content: text, conversation_id: job.origin ?? null, model_id: state.model, attachment_ids: attachmentIds };
    const data = await api('/api/send', { method: 'POST', body });
    if (state.job !== job) return;
    job.id = id(data.message_id);
    if (!job.id) throw new RequestError('上游未返回有效的消息编号。请先刷新历史确认是否已发送，不要直接重发。');
    if (!previous) {
      const user = { role: 'user', content: text, attachments: sentAttachments };
      state.messages.push(user);
      transcript.append(user);
      const draft = ui.prompt.value === text ? '' : ui.prompt.value;
      ui.prompt.value = draft;
      saveDraft(draft);
      resizeInput();
      clearPending();
      if (state.count != null) state.count += 2;
    }
    attachConversation(data.conversation_id, job);
    const message = { id: job.id, role: 'assistant', model: state.models.find(m => m.id === state.model)?.label,
      content: '', reasoning: '', images: [], status: 'streaming' };
    job.message = message;
    if (previous) { state.messages[state.messages.indexOf(previous)] = message; transcript.replace(previous, message); }
    else { state.messages.push(message); transcript.append(message); }
    updateHeading();
    syncControls();
    transcript.bottom();
    status('正在连接回复流…');
    for await (const event of stream(job.id, job.controller.signal)) {
      if (state.job !== job) return;
      handleEvent(job, event);
      if (state.job !== job) return;
    }
    job.streamEnded = '回复流在完成前断开；已收到的内容已保留。';
  } catch (error) {
    if (state.job !== job) return;
    if (!job.id) {
      const detail = errText(error);
      const uncertain = !(error instanceof RequestError) || ![400, 401, 403, 404, 413, 415, 429].includes(error.status);
      jobDone(job, 'error', `未确认${previous ? '重新生成' : '发送'}：${detail}${uncertain && !detail.includes('刷新历史') ? ' 若请求可能已到达上游，先刷新历史再决定是否重试。' : ''}`);
      return;
    }
    job.streamEnded = `接收回复失败：${errText(error)} 已收到的内容已保留。`;
  }
  if (state.job === job && !job.cancelling) jobDone(job, 'interrupted', job.streamEnded);
}

async function stopGeneration() {
  const job = state.job;
  if (!job?.id || job.cancelling) return;
  job.cancelling = true;
  syncControls();
  status('正在请求上游停止…');
  try {
    await api(`/api/cancel/${job.id}`, { method: 'POST' });
    jobDone(job, 'stopped', '已停止，已收到的内容已保留。');
  } catch (error) {
    if (state.job !== job) return;
    job.cancelling = false;
    if (job.streamEnded) jobDone(job, 'interrupted', `未确认停止：${errText(error)} ${job.streamEnded}`);
    else { syncControls(); status(`停止失败，仍在接收回复：${errText(error)}`, 'error'); }
  }
}

async function copyText(text) {
  if (!text) return;
  try { await navigator.clipboard.writeText(text); }
  catch {
    const previous = document.activeElement;
    const node = el('textarea', 'sr-only');
    node.value = text;
    document.body.append(node);
    node.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* unsupported */ }
    node.remove();
    previous?.focus({ preventScroll: true });
    if (!ok) { status('浏览器拒绝访问剪贴板，可以手动选中文本复制。', 'error'); return; }
  }
  status('已复制。');
}

function exportChat() {
  if (!state.messages.length || state.job) return;
  const title = (state.current?.title || '新对话').replace(/[\r\n]/g, ' ');
  const text = `# ${title}\n\n` + state.messages.map(m => {
    const links = [
      ...(m.images || []).map((url, i) => `[图片 ${i + 1}](<${url}>)`),
      ...(m.attachments || []).map(a => `[${a.name}](<${a.url}>)`),
    ].join('\n');
    return `## ${m.role === 'user' ? '你' : '助手'}\n\n${m.content}${links ? `\n\n${links}` : ''}`;
  }).join('\n\n---\n\n') + '\n';
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const link = el('a');
  link.href = url;
  link.download = `${title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 70).replace(/[. ]+$/, '') || 'oi-debug'}-${state.current?.id || 'chat'}.md`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  status('已请求浏览器下载 Markdown。');
}

function drawer(show, restore = false) {
  const open = mobile.matches && show;
  const wasOpen = ui.layout.classList.contains('drawer');
  ui.layout.classList.toggle('drawer', open);
  ui['sidebar-toggle'].setAttribute('aria-expanded', String(open));
  ui['sidebar-scrim'].hidden = !open;
  ui.workspace.inert = open;
  if (open && !wasOpen) ui['sidebar-close'].focus();
  if (restore && wasOpen && mobile.matches) ui['sidebar-toggle'].focus();
}

function openSettings() {
  if (!state.ready || lock() || ui.settings.open) return;
  setupFocus = document.activeElement;
  ui.theme.value = prefs.theme;
  ui.drafts.checked = prefs.enabled;
  ui.cookie.value = '';
  ui['login-form'].hidden = state.demo;
  ui['login-info'].textContent = state.configured ? '已配置会话。只有验证成功才替换现有配置。' : '尚未配置会话。';
  status(state.warning, state.warning ? 'error' : '', ui['settings-status']);
  syncControls();
  ui.settings.showModal();
}

async function changeSession(disconnect) {
  if (state.savingSettings || state.job || state.demo) return;
  if (disconnect && !await confirmAction('清除本机保存的会话与草稿？这不会退出原站，也不会删除原站对话。')) return;
  if (!disconnect && state.configured && !await confirmAction('验证通过后将替换本机会话并清除当前浏览器的草稿，仍继续吗？')) return;
  if (state.savingSettings || !ui.settings.open) return;
  state.savingSettings = true;
  syncControls();
  renderHistory();
  status(disconnect ? '正在清除…' : '正在验证上游会话…', '', ui['settings-status']);
  try {
    const cookie = ui.cookie.value;
    ui.cookie.value = '';
    const data = await api('/api/config', { method: 'POST', body: disconnect ? { disconnect: true } : { cookie } });
    if (data.ok !== true) throw new RequestError('未能保存会话设置。');
    state.account++;
    abandonLoad();
    clearTimeout(draftTimer);
    const cleared = prefs.clear();
    state.configured = data.configured === true;
    state.conversations = [];
    state.listError = '';
    ui.search.value = '';
    ui.cookie.value = '';
    ui.quota.textContent = state.configured ? '正在读取额度…' : '尚未配置上游会话';
    if (data.quota) renderQuota(data.quota);
    setModel(state.defaultModel);
    switchView();
    ui.settings.close();
    status(disconnect ? '已清除本机会话。' : '已验证并保存会话。');
    if (!cleared) status('会话已更新，但浏览器拒绝清除已保存草稿；请手动清除此本地地址的站点数据。', 'error');
    if (state.configured) loadHistory();
  } catch (error) { status(errText(error), 'error', ui['settings-status']); }
  finally { state.savingSettings = false; syncControls(); renderHistory(); }
}

ui['composer-form'].addEventListener('submit', e => { e.preventDefault(); submit(); });
ui.prompt.addEventListener('input', inputChanged);
ui.prompt.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); submit(); }
});
ui.prompt.addEventListener('paste', e => {
  const items = [...(e.clipboardData?.items || [])];
  const files = items.map(item => item.kind.startsWith('image/') ? item.getAsFile() : null).filter(Boolean);
  if (!files.length) files.push(...[...(e.clipboardData?.files || [])].filter(f => f.type.startsWith('image/')));
  if (files.length) { e.preventDefault(); addAttachments(files); }
});
ui['composer-form'].addEventListener('dragover', e => e.preventDefault());
ui['composer-form'].addEventListener('drop', e => {
  e.preventDefault();
  addAttachments(e.dataTransfer?.files || []);
});
ui['attach'].addEventListener('click', () => ui['file-input'].click());
ui['file-input'].addEventListener('change', e => {
  addAttachments(e.target.files || []);
  e.target.value = '';
});
ui.stop.addEventListener('click', stopGeneration);
ui.refresh.addEventListener('click', refresh);
ui.search.addEventListener('input', renderHistory);
ui['new-chat'].addEventListener('click', newChat);
ui.export.addEventListener('click', exportChat);
ui['open-settings'].addEventListener('click', openSettings);
ui['settings-close'].addEventListener('click', () => { if (!state.savingSettings) ui.settings.close(); });
ui.settings.addEventListener('cancel', event => { if (state.savingSettings) event.preventDefault(); });
ui.settings.addEventListener('close', () => { ui.cookie.value = ''; if (setupFocus?.isConnected) setupFocus.focus(); });
ui['login-form'].addEventListener('submit', e => { e.preventDefault(); changeSession(false); });
ui.disconnect.addEventListener('click', () => changeSession(true));
ui.theme.addEventListener('change', () => {
  if (!prefs.saveTheme(ui.theme.value)) status('主题已切换，但浏览器没有保存设置。', 'error', ui['settings-status']);
});
ui.drafts.addEventListener('change', () => {
  saveDraft();
  if (!prefs.setEnabled(ui.drafts.checked)) status('浏览器没有保存设置，请检查站点存储权限。', 'error', ui['settings-status']);
});
ui.model.addEventListener('change', async () => {
  const desired = ui.model.value;
  if (lock() || !state.ready) { ui.model.value = state.model; return; }
  const before = state.model;
  state.savingModel = true;
  syncControls();
  renderHistory();
  try {
    const data = await api('/api/config', { method: 'POST', body: { model: desired } });
    if (data.ok !== true) throw new RequestError('未能保存模型。');
    state.defaultModel = desired;
    setModel(desired);
    status('已保存默认模型；实际可用性以账号权限为准。');
  } catch (error) { setModel(before); status(`模型设置失败：${errText(error)}`, 'error'); }
  finally { state.savingModel = false; syncControls(); renderHistory(); }
});
ui['sidebar-toggle'].addEventListener('click', () => drawer(true));
ui['sidebar-close'].addEventListener('click', () => drawer(false, true));
ui['sidebar-scrim'].addEventListener('click', () => drawer(false, true));
mobile.addEventListener('change', () => drawer(false));
window.addEventListener('keydown', e => {
  if (ui.settings.open || ui.confirm.open) return;
  if (e.key === 'Escape') drawer(false, true);
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault(); drawer(true); ui.search.focus();
  }
});
window.addEventListener('pagehide', () => { clearTimeout(draftTimer); if (state.ready) saveDraft(); });
window.addEventListener('resize', resizeInput, { passive: true });

async function init() {
  prefs.applyTheme();
  transcript.reset([], welcome());
  try {
    const data = await api('/api/state');
    if (!Array.isArray(data.models) || !data.models.length) throw new RequestError('本地客户端配置格式不正确。');
    state.models = data.models.filter(m => id(m?.id) && typeof m.label === 'string');
    if (!state.models.length) throw new RequestError('本地客户端没有可用的模型设置。');
    state.defaultModel = id(data.model) || state.models[0].id;
    if (!state.models.some(m => m.id === state.defaultModel)) state.defaultModel = state.models[0].id;
    state.configured = data.configured === true;
    state.demo = data.demo === true;
    state.warning = string(data.warning);
    prefs = new Preferences(state.demo);
    prefs.applyTheme();
    ui.model.replaceChildren(...state.models.map(m => new Option(m.label, m.id)));
    setModel(state.defaultModel);
    ui['mode-indicator'].hidden = !state.demo;
    ui.version.textContent = `OI Debug 本地客户端 ${string(data.version)}`;
    state.ready = true;
    switchView();
    status(state.warning || (state.demo ? '离线演示：回复为预设内容，不消耗额度。' : ''), state.warning ? 'error' : '');
    if (state.configured) refresh();
    else ui.quota.textContent = '尚未配置上游会话';
  } catch (error) {
    status(`启动失败：${errText(error)} 启动服务后请刷新页面。`, 'error');
    ui.quota.textContent = '本地服务不可用';
  }
}
init();
