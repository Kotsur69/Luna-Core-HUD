// ============================================================================
// A small DOM for renderer tests (no dependency on jsdom)
// ----------------------------------------------------------------------------
// Just enough of the real thing for tests about focus, `hidden` and timers:
// a tree with parents, focus that is lost when the focused node leaves the
// page, bubbling events, and simple selectors (tag, #id, .class, [attr],
// [attr="v"], :not() of those, and comma lists - no combinators).
// Compare nodes with assert.ok(a === b): a failing assert.equal prints both
// whole trees, which takes minutes.
// ============================================================================

'use strict';

const toKebab = (name) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

function matchesOne(node, selector) {
  const re = /:not\(([^)]*)\)|\[([\w-]+)(?:="([^"]*)")?\]|([.#]?)([\w-]+)/y;
  let at = 0;
  while (at < selector.length) {
    re.lastIndex = at;
    const m = re.exec(selector);
    if (!m) throw new Error(`fakedom: selector not supported: ${selector}`);
    at = re.lastIndex;
    if (m[1] !== undefined) {
      if (matchesOne(node, m[1])) return false;
    } else if (m[2] !== undefined) {
      const value = node.getAttribute(m[2]);
      if (value === null || (m[3] !== undefined && value !== m[3])) return false;
    } else if (m[4] === '.') {
      if (!node.classList.contains(m[5])) return false;
    } else if (m[4] === '#') {
      if (node.id !== m[5]) return false;
    } else if (node.tagName !== m[5].toUpperCase()) return false;
  }
  return true;
}
const matches = (node, list) => list.split(',').some((s) => matchesOne(node, s.trim()));

class Text {
  constructor(text) {
    this.text = String(text);
    this.parentNode = null;
  }
  get textContent() { return this.text; }
}

class Element {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.parentNode = null;
    this.childNodes = [];
    this.attrs = new Map();
    this.listeners = {};
    this.className = '';
    this.value = '';
    this.disabled = false;
    this.checked = false;
    this.scrollTop = 0;
    this.offsetWidth = 0;
    this.scrollHeight = 0;
    this.selectionStart = null;
    this.selectionEnd = null;
    this.style = { setProperty() {} };
    const node = this;
    this.dataset = new Proxy({}, {
      get: (_t, key) => (typeof key === 'string' && node.attrs.has(`data-${toKebab(key)}`) ? node.attrs.get(`data-${toKebab(key)}`) : undefined),
      set: (_t, key, value) => (node.attrs.set(`data-${toKebab(key)}`, String(value)), true),
    });
    const names = () => new Set(node.className.split(/\s+/).filter(Boolean));
    const store = (set) => { node.className = [...set].join(' '); };
    this.classList = {
      contains: (c) => names().has(c),
      add: (...cs) => { const s = names(); cs.forEach((c) => s.add(c)); store(s); },
      remove: (...cs) => { const s = names(); cs.forEach((c) => s.delete(c)); store(s); },
      toggle: (c, on = !names().has(c)) => { const s = names(); if (on) s.add(c); else s.delete(c); store(s); return on; },
    };
  }

  // --- attributes ---
  get id() { return this.getAttribute('id') || ''; }
  set id(v) { this.setAttribute('id', v); }
  get hidden() { return this.attrs.has('hidden'); }
  set hidden(on) { if (on) this.attrs.set('hidden', ''); else this.attrs.delete('hidden'); }
  get tabIndex() { return Number(this.getAttribute('tabindex') ?? (/^(BUTTON|INPUT|SELECT|TEXTAREA|A)$/.test(this.tagName) ? 0 : -1)); }
  set tabIndex(v) { this.setAttribute('tabindex', v); }
  getAttribute(k) {
    if (k === 'class') return this.className || null;
    if (k === 'disabled') return this.disabled ? '' : null;
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  hasAttribute(k) { return this.getAttribute(k) !== null; }
  removeAttribute(k) { this.attrs.delete(k); }

  // --- tree ---
  get children() { return this.childNodes.filter((n) => n instanceof Element); }
  get childElementCount() { return this.children.length; }
  get parentElement() { return this.parentNode; }
  get isConnected() { return this.ownerDocument.documentElement.contains(this); }
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  detach(node) {
    const doc = this.ownerDocument;
    // Like a browser: a node that leaves the page takes the focus with it.
    if (node instanceof Element && node.contains(doc.focused)) doc.focused = null;
    this.childNodes = this.childNodes.filter((n) => n !== node);
    node.parentNode = null;
  }
  append(...nodes) {
    for (const item of nodes) {
      const node = item instanceof Element || item instanceof Text ? item : new Text(item);
      if (node.parentNode) node.parentNode.detach(node);
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) {
    for (const n of [...this.childNodes]) this.detach(n);
    this.append(...nodes);
  }
  remove() { if (this.parentNode) this.parentNode.detach(this); }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
  set textContent(text) { this.replaceChildren(...(text === '' ? [] : [new Text(text)])); }
  set innerHTML(html) {
    if (html !== '') throw new Error('fakedom: innerHTML is only for clearing');
    this.replaceChildren();
  }
  walk(found = []) {
    for (const child of this.children) {
      found.push(child);
      child.walk(found);
    }
    return found;
  }
  matches(selector) { return matches(this, selector); }
  querySelectorAll(selector) { return this.walk().filter((n) => matches(n, selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) {
    for (let n = this; n; n = n.parentNode) if (matches(n, selector)) return n;
    return null;
  }

  // --- layout: a box unless it or an ancestor is hidden ---
  checkVisibility() { return this.getClientRects().length > 0; }
  getClientRects() { return this.isConnected && !this.closest('[hidden]') ? [{}] : []; }
  getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }; }
  get offsetParent() { return this.getClientRects().length ? this.parentNode : null; }

  // --- focus and caret ---
  focus() { if (this.isConnected && !this.disabled) this.ownerDocument.focused = this; }
  blur() { if (this.ownerDocument.focused === this) this.ownerDocument.focused = null; }
  select() { this.setSelectionRange(0, this.value.length); }
  setSelectionRange(start, end) { Object.assign(this, { selectionStart: start, selectionEnd: end }); }

  // --- events ---
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn); }
  /** Dispatches a bubbling event and returns it (with `defaultPrevented`). */
  fire(type, init = {}) {
    const event = fakeEvent(type, { target: this, ...init });
    for (let n = this; n && !event.stopped; n = n.parentNode) for (const fn of [...(n.listeners[type] || [])]) fn.call(n, event);
    return event;
  }
  click() { return this.fire('click'); }
}

function fakeEvent(type, init = {}) {
  return {
    type,
    key: '',
    defaultPrevented: false,
    stopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.stopped = true; },
    stopImmediatePropagation() { this.stopped = true; },
    ...init,
  };
}

/** A page with an <html> and a <body>; `window` listeners are kept for the test to call. */
function createDom() {
  const doc = {
    focused: null,
    hidden: false,
    visibilityState: 'visible',
    listeners: {},
    createElement: (tag) => new Element(tag, doc),
    createElementNS: (_ns, tag) => new Element(tag, doc),
    createTextNode: (text) => new Text(text),
    getElementById: (id) => doc.documentElement.walk().find((n) => n.id === id) || null,
    querySelector: (sel) => doc.documentElement.querySelector(sel),
    querySelectorAll: (sel) => doc.documentElement.querySelectorAll(sel),
    addEventListener: (type, fn) => (doc.listeners[type] ||= []).push(fn),
    removeEventListener(type, fn) { doc.listeners[type] = (doc.listeners[type] || []).filter((f) => f !== fn); },
  };
  doc.documentElement = new Element('html', doc);
  doc.body = doc.createElement('body');
  doc.documentElement.append(doc.body);
  Object.defineProperty(doc, 'activeElement', { get: () => doc.focused || doc.body });
  const windowListeners = {};
  const win = {
    document: doc,
    listeners: windowListeners,
    addEventListener: (type, fn) => (windowListeners[type] ||= []).push(fn),
    removeEventListener(type, fn) { windowListeners[type] = (windowListeners[type] || []).filter((f) => f !== fn); },
  };
  return { document: doc, window: win };
}

/** window.i18n that answers with the key itself (plus its values). */
const keyI18n = (lang = 'en') => ({ lang, t: (key, params) => (params && Object.keys(params).length ? `${key} ${JSON.stringify(params)}` : key) });

module.exports = { createDom, fakeEvent, keyI18n };
