// ============================================================================
// LunaCore - Luna Core Memory search box (renderer)
// ----------------------------------------------------------------------------
// PC first: the phone could search memory, the HUD could not. One persistent
// block in the memory overlay (memoryinbox.js re-inserts the same node on
// every repaint, so the query and the results survive it). Main serves the
// search through the phone's own handler (src/memorysearchipc.js): only a
// confirmed memory's text is shown. Painted with textContent only.
// ============================================================================

'use strict';

import { t } from './util.js';

const MAX_QUERY = 200;
let block = null;

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** One hit as text lines (tested). @returns {{title:string, meta:string, body:string}} */
export function hitLines(hit) {
  const project = String((hit && hit.project) || '').split('/').pop() || 'global';
  return {
    title: String((hit && hit.title) || ''),
    meta: [hit && hit.type, project].filter(Boolean).join(' · '),
    body: hit && hit.unreviewed ? t('mem.search.unreviewed') : String((hit && hit.snippet) || ''),
  };
}

/** The search block (created once, then the same node every time). */
export function memorySearchBlock() {
  if (block) return block;
  block = el('section', 'mem-search');
  const form = el('form', 'mem-search__form');
  form.noValidate = true;
  const input = el('input', 'mc-input');
  input.maxLength = MAX_QUERY;
  input.autocomplete = 'off';
  input.placeholder = t('mem.search.ph');
  input.setAttribute('aria-label', t('mem.search'));
  const go = el('button', 'pad-send', t('mem.search.go'));
  go.type = 'submit';
  form.append(input, go);
  const list = el('ul', 'mem-search__list');
  const note = el('p', 'hint');
  note.setAttribute('role', 'status');
  block.append(form, note, list);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const query = input.value.trim();
    if (!query || go.disabled) return;
    go.disabled = true;
    note.textContent = '';
    try {
      const res = await window.lunacore.memorySearch(query);
      if (!res || !res.ok) {
        note.textContent = t('mem.search.err');
        list.replaceChildren();
        return;
      }
      const hits = Array.isArray(res.results) ? res.results : [];
      note.textContent = hits.length ? '' : t('mem.search.none');
      list.replaceChildren(...hits.map((hit) => {
        const lines = hitLines(hit);
        const li = el('li', 'mem-search__hit');
        li.append(el('strong', '', lines.title), el('span', 'hint', lines.meta), el('p', 'mem-search__body', lines.body));
        return li;
      }));
    } catch {
      note.textContent = t('mem.search.err');
    } finally {
      go.disabled = false;
    }
  });
  return block;
}
