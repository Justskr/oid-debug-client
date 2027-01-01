const NS = 'oid-workbench:v2:';
const THEMES = new Set(['system', 'light', 'dark']);
const MAX_DRAFTS = 40;

function load(key, fallback) {
  try { return JSON.parse(localStorage.getItem(NS + key)) ?? fallback; }
  catch { return fallback; }
}

function write(key, value) {
  try { localStorage.setItem(NS + key, JSON.stringify(value)); return true; }
  catch { return false; }
}

export class Preferences {
  constructor(demo) {
    this.key = demo ? 'demo-drafts' : 'drafts';
    const theme = load('theme', 'system');
    this.theme = THEMES.has(theme) ? theme : 'system';
    this.enabled = load(this.key + '-enabled', false) === true;
    const saved = this.enabled ? load(this.key, []) : [];
    this.drafts = new Map(Array.isArray(saved) ? saved.slice(-MAX_DRAFTS).filter(row =>
      Array.isArray(row) && /^(new|[0-9]{1,24})$/.test(row[0]) && typeof row[1] === 'string' && row[1].length <= 100000
    ) : []);
  }

  applyTheme(theme = this.theme) {
    this.theme = THEMES.has(theme) ? theme : 'system';
    if (this.theme === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = this.theme;
  }

  saveTheme(theme) {
    this.applyTheme(theme);
    return write('theme', this.theme);
  }

  get(key) { return this.drafts.get(key) || ''; }

  set(key, value) {
    this.drafts.delete(key);
    if (value) this.drafts.set(key, value);
    while (this.drafts.size > MAX_DRAFTS) this.drafts.delete(this.drafts.keys().next().value);
    return !this.enabled || write(this.key, [...this.drafts]);
  }

  setEnabled(enabled) {
    this.enabled = enabled;
    if (!enabled) this.drafts.clear();
    const saved = write(this.key, enabled ? [...this.drafts] : []);
    return write(this.key + '-enabled', enabled) && saved;
  }

  clear() {
    this.drafts.clear();
    return write(this.key, []);
  }
}
