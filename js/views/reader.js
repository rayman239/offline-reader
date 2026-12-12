// Reader: distraction-free article view, highlights and clipping.
import { loadItem, loadThemes, sourceLink, cleanThemeName, itemBlob, pageCount, hostOf } from '../library.js';
import { renderArticle, attachImages, releaseImages } from '../render.js';
import { describe, paint } from '../highlight.js';
import { enqueue } from '../outbox.js';
import { kv } from '../db.js';
import { openViewer } from '../viewer.js';
import { THEMES, getTheme, setTheme } from '../theme.js';
import { fetchItemNow } from '../sync.js';
import { config } from '../config.js';
import { on } from '../events.js';
import { esc, el, icons, sheet, toast, confirmSheet, readingTime, longDate, uid } from '../ui.js';

const SIZES = ['s', 'm', 'l'];
const UNTAGGED = 'Untagged';

export function readerView(root, { id, back = '#/' }) {
  let item = null;
  let lastAnchor = null;
  let destroyed = false;

  const page = el(`
    <div class="reader size-${config.textSize}">
      <div class="progress"></div>
      <header class="bar">
        <a class="icon-btn" href="${esc(back)}" aria-label="Back to library">${icons.back}</a>
        <span class="spacer"></span>
        <button class="label" data-size aria-label="Text size and appearance">Aa</button>
        <button class="label hidden" data-pages>Pages</button>
        <button class="label" data-archive>Archive</button>
        <button class="icon-btn" data-more aria-label="More">${icons.more}</button>
      </header>
      <div class="page">
        <article class="doc">
          <h1 class="title"></h1>
          <p class="byline"></p>
          <p class="check-note hidden"></p>
          <div class="content"></div>
          <footer class="end">
            <button class="btn" data-archive-end>Archive</button>
            <a class="link-btn" data-original target="_blank" rel="noopener">Open original</a>
          </footer>
        </article>
      </div>
      <button class="clip-fab" data-clip>Clip</button>
    </div>`);
  root.replaceChildren(page);
  const content = page.querySelector('.content');
  const bar = page.querySelector('.bar');
  const fab = page.querySelector('[data-clip]');
  const progress = page.querySelector('.progress');

  async function load(first) {
    const fresh = await loadItem(id);
    if (destroyed) return;
    if (!fresh) {
      if (first) page.querySelector('.doc').innerHTML = '<div class="empty"><p>This item isn\'t on this device yet.</p><p class="mono">It will appear after the next sync.</p></div>';
      return;
    }
    const bodyChanged = !item || item.body !== fresh.body;
    item = fresh;
    if (first && item.inFeed) {
      // Opening a Feed post moves it to Unread for good: it no longer expires after 30 days.
      await enqueue({ type: 'state', itemId: item.id, status: 'unread', kept: true });
      item = { ...item, inFeed: false, kept: true, status: 'unread' };
      toast('Moved to Unread');
    }
    document.title = item.title;
    page.querySelector('.title').textContent = item.title;
    const by = [
      `<a href="${esc(sourceLink(item))}" target="_blank" rel="noopener">${esc(item.site || hostOf(item.source) || 'PDF')}</a>`,
      item.author ? `<span>${esc(item.author)}</span>` : '',
      item.published ? `<span>${esc(longDate(new Date(item.published)))}</span>` : '',
      item.words ? `<span>${readingTime(item.words)}</span>` : '',
    ].join('');
    page.querySelector('.byline').innerHTML = by;
    page.querySelector('[data-original]').href = sourceLink(item);
    const archived = item.status === 'archived';
    page.querySelector('[data-archive]').textContent = archived ? 'Unarchive' : 'Archive';
    page.querySelector('[data-archive]').classList.toggle('on', archived);
    page.querySelector('[data-archive-end]').textContent = archived ? 'Move back to Unread' : 'Done — archive';
    if (item.inFeed) { // a Feed post: Keep moves it to Unread for good
      page.querySelector('[data-archive]').textContent = 'Keep';
      page.querySelector('[data-archive]').classList.remove('on');
      page.querySelector('[data-archive-end]').textContent = archived ? 'Mark as unread' : 'Done — mark read';
    }
    if (item.type === 'pdf') {
      const n = await pageCount(item.id);
      page.querySelector('[data-pages]').classList.toggle('hidden', !n);
      // The processor compared the text with the PDF and something didn't add up.
      const note = page.querySelector('.check-note');
      note.classList.toggle('hidden', !item.check);
      if (item.check) {
        note.innerHTML = `This PDF may not have converted cleanly (${esc(item.check)}). `
          + (n ? `<a href="#/pages/${encodeURIComponent(item.id)}">See the original pages</a>`
               : `<a href="${esc(sourceLink(item))}" target="_blank" rel="noopener">Open the original</a>`);
      }
    }
    if (bodyChanged) {
      await renderArticle(content, item);
      if (first) restorePosition();
      if (content.querySelector('img.pending')) fetchItemNow(item.id);
    }
    paint(content, item.highlights);
  }

  // ---------- reading position ----------
  const posKey = `pos:${id}`;
  async function restorePosition() {
    const pos = await kv.get(posKey);
    if (pos && pos > 0) {
      requestAnimationFrame(() => window.scrollTo(0, pos * (document.documentElement.scrollHeight - innerHeight)));
    }
  }
  let saveTimer;
  let lastY = scrollY;
  function onScroll() {
    const max = document.documentElement.scrollHeight - innerHeight;
    const frac = max > 0 ? Math.min(1, scrollY / max) : 0;
    progress.style.width = `${frac * 100}%`;
    const dy = scrollY - lastY;
    if (scrollY < 60 || dy < -8) bar.classList.remove('away');
    else if (dy > 8) bar.classList.add('away');
    if (Math.abs(dy) > 8) lastY = scrollY;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => kv.set(posKey, frac), 400);
  }
  addEventListener('scroll', onScroll, { passive: true });

  // Tapping the very top of the screen brings the bar back.
  function onTapTop(e) {
    if (e.clientY < 50 && !e.target.closest('.bar')) bar.classList.remove('away');
  }
  page.addEventListener('click', onTapTop);

  // ---------- controls ----------
  page.querySelector('[data-size]').onclick = () => displaySheet(page);
  const toggleArchive = async () => {
    if (!item) return;
    const status = item.status === 'archived' ? 'unread' : 'archived';
    await enqueue({ type: 'state', itemId: item.id, status });
    if (item.inFeed) toast(status === 'archived' ? 'Marked as read' : 'Marked as unread');
    else toast(status === 'archived' ? 'Archived' : 'Moved to Unread');
    if (status === 'archived') setTimeout(() => { location.hash = back; }, 350);
    else load(false);
  };
  const keep = async () => {
    await enqueue({ type: 'state', itemId: item.id, status: 'unread', kept: true });
    toast('Kept — it’s in Unread now');
    load(false);
  };
  page.querySelector('[data-archive]').onclick = () => (item && item.inFeed ? keep() : toggleArchive());
  page.querySelector('[data-archive-end]').onclick = toggleArchive;
  page.querySelector('[data-pages]').onclick = () => { location.hash = `#/pages/${encodeURIComponent(id)}`; };
  page.querySelector('[data-more]').onclick = () => moreSheet(item);

  // ---------- selection → Clip ----------
  function selectionInContent() {
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const r = sel.getRangeAt(0);
    if (!content.contains(r.commonAncestorContainer)) return null;
    return { range: r, text: sel.toString() };
  }
  function onSelection() {
    const s = selectionInContent();
    if (s && s.text.trim().length > 1) {
      const anchor = describe(content, s.range);
      if (anchor) {
        lastAnchor = { ...anchor, quote: s.text };
        fab.classList.add('show');
        return;
      }
    }
    fab.classList.remove('show');
  }
  let selTimer;
  const onSelChange = () => { clearTimeout(selTimer); selTimer = setTimeout(onSelection, 120); };
  document.addEventListener('selectionchange', onSelChange);
  // Keep the selection alive when pressing the button.
  fab.addEventListener('pointerdown', e => e.preventDefault());
  fab.addEventListener('mousedown', e => e.preventDefault());
  fab.addEventListener('click', () => {
    if (!lastAnchor || !item) return;
    const anchor = lastAnchor;
    fab.classList.remove('show');
    // Drop the live selection so iOS closes its Copy / Look Up / Translate menu, which otherwise
    // swallows taps on the sheet. A provisional highlight keeps the passage visible meanwhile.
    getSelection().removeAllRanges();
    paint(content, [...item.highlights, { ...anchor, id: 'pending' }]);
    clipSheet(item, anchor, () => load(false), () => paint(content, item.highlights));
  });

  // Tapping a highlight shows what it was clipped to; tapping an image opens it full screen.
  content.addEventListener('click', e => {
    if (e.target.tagName === 'IMG' && e.target.src && !selectionInContent()) {
      openViewer(e.target.src, e.target.alt);
      return;
    }
    const m = e.target.closest('mark.hl');
    if (!m || selectionInContent()) return;
    const hl = item && item.highlights.find(h => h.id === m.dataset.id);
    if (hl) highlightSheet(item, hl);
  });

  const offs = [
    on('synced', () => load(false)),
    on('outbox', () => load(false)),
    on('images-updated', () => item && attachImages(content, item.id, true)),
  ];
  load(true);

  return () => {
    destroyed = true;
    removeEventListener('scroll', onScroll);
    document.removeEventListener('selectionchange', onSelChange);
    offs.forEach(f => f());
    releaseImages();
    document.title = 'Offline Reader';
  };
}

// ---------- text size & appearance ----------

function displaySheet(page) {
  const labels = { s: 'Small', m: 'Medium', l: 'Large' };
  const s = sheet(`
    <h2>Display</h2>
    <div class="label">Text size</div>
    <div class="seg" data-sizes>${SIZES.map(z => `<button class="chip" data-v="${z}">${labels[z]}</button>`).join('')}</div>
    <div class="label">Appearance</div>
    <div class="seg" data-themes>${THEMES.map(([v, l]) => `<button class="chip" data-v="${v}">${l}</button>`).join('')}</div>
    <p class="note">Auto follows your device’s light/dark setting.</p>
    <div class="buttons"><button class="btn" data-close>Done</button></div>`);
  const mark = () => {
    for (const b of s.root.querySelectorAll('[data-sizes] .chip')) b.classList.toggle('on', b.dataset.v === config.textSize);
    for (const b of s.root.querySelectorAll('[data-themes] .chip')) b.classList.toggle('on', b.dataset.v === getTheme());
  };
  s.root.querySelector('[data-sizes]').addEventListener('click', e => {
    const b = e.target.closest('[data-v]');
    if (!b) return;
    config.textSize = b.dataset.v;
    page.classList.remove('size-s', 'size-m', 'size-l');
    page.classList.add(`size-${b.dataset.v}`);
    mark();
  });
  s.root.querySelector('[data-themes]').addEventListener('click', e => {
    const b = e.target.closest('[data-v]');
    if (!b) return;
    setTheme(b.dataset.v);
    mark();
  });
  s.root.querySelector('[data-close]').onclick = () => s.close();
  mark();
}

// ---------- clip sheet ----------

async function clipSheet(item, anchor, done, onClose) {
  const themes = await loadThemes();
  const recent = (await kv.get('recentThemes')) || [];
  // Recently used themes first, then the rest alphabetically.
  const names = [...new Set([...recent, ...themes.map(t => t.name)])].filter(n => n !== UNTAGGED);
  const chosen = new Set();
  const quote = anchor.quote.trim();

  const s = sheet(`
    <h2>Clip</h2>
    <blockquote class="quote ${quote.length < 260 ? 'short' : ''}">${esc(quote)}</blockquote>
    <div class="label">Theme <span class="note" style="margin:0">— optional</span></div>
    <div class="chips"></div>
    <input class="field" data-new placeholder="New theme…" autocomplete="off" enterkeyhint="done" style="margin-top:10px">
    <div class="label">Thought</div>
    <textarea class="field" data-thought placeholder="Optional — what did this spark?"></textarea>
    <div class="buttons">
      <button class="btn" data-cancel>Cancel</button>
      <button class="btn primary" data-save disabled>Clip</button>
    </div>`, { onClose });
  const chips = s.root.querySelector('.chips');
  const save = s.root.querySelector('[data-save]');
  const newInput = s.root.querySelector('[data-new]');

  function drawChips() {
    chips.innerHTML = names.map(n => `<button class="chip ${chosen.has(n) ? 'on' : ''}" data-name="${esc(n)}">${esc(n)}</button>`).join('')
      || '<span class="note" style="margin:0">No themes yet — type one below.</span>';
    save.disabled = false; // no theme: the clip goes to Untagged
  }
  chips.addEventListener('click', e => {
    const c = e.target.closest('[data-name]');
    if (!c) return;
    const n = c.dataset.name;
    chosen.has(n) ? chosen.delete(n) : chosen.add(n);
    drawChips();
  });
  const addNew = () => {
    const n = cleanThemeName(newInput.value);
    if (!n) return;
    const existing = names.find(x => x.toLowerCase() === n.toLowerCase());
    const name = existing || n;
    if (!existing) names.unshift(name);
    chosen.add(name);
    newInput.value = '';
    drawChips();
  };
  newInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addNew(); } });
  newInput.addEventListener('input', drawChips);
  newInput.addEventListener('blur', addNew);
  s.root.querySelector('[data-cancel]').onclick = () => s.close();
  drawChips();

  save.onclick = async () => {
    addNew();
    save.disabled = true;
    const thought = s.root.querySelector('[data-thought]').value.trim();
    const clipId = uid();
    // No theme chosen: Untagged (a theme file like any other, so the clip still reaches Obsidian).
    const themesChosen = chosen.size ? [...chosen] : [UNTAGGED];
    const hl = {
      id: clipId, exact: anchor.exact, prefix: anchor.prefix, suffix: anchor.suffix, start: anchor.start,
      themes: themesChosen, thought: thought || undefined, created: new Date().toISOString(),
    };
    const entry = buildEntry({ quote, item, thought, clipId });
    await enqueue({ type: 'hlAdd', itemId: item.id, hl });
    for (const theme of themesChosen) await enqueue({ type: 'clip', theme, clipId, entry });
    await kv.set('recentThemes', [...chosen, ...recent.filter(r => !chosen.has(r))].slice(0, 30));
    getSelection().removeAllRanges();
    s.close();
    toast(chosen.size ? `Clipped to ${themesChosen.join(', ')}` : 'Clipped, untagged');
    done();
  };
}

export function buildEntry({ quote, item, thought, clipId, date = new Date() }) {
  const q = quote.split(/\n+/).map(l => l.trim()).filter(Boolean).map(l => `> ${l}`).join('\n>\n');
  const title = item.title.replace(/([*_[\]\\])/g, '\\$1');
  let s = `${q}\n\n— *${title}* · [source](<${sourceLink(item)}>) · ${longDate(date)}\n`;
  if (thought) s += `\n**Thought:** ${thought}\n`;
  s += `%% clip:${clipId} %%\n`;
  return s;
}

function highlightSheet(item, hl) {
  const s = sheet(`
    <h2>Highlight</h2>
    <blockquote class="quote ${hl.exact.length < 260 ? 'short' : ''}">${esc(hl.exact)}</blockquote>
    <div class="hl-themes">${(hl.themes || []).map(t => `<a class="chip" href="#/themes/${encodeURIComponent(t)}">${esc(t)}</a>`).join('')}</div>
    ${hl.thought ? `<p class="thought">${esc(hl.thought)}</p>` : ''}
    <p class="note">Removing the highlight only removes it here. The clip stays in your theme files.</p>
    <div class="buttons">
      <button class="btn danger" data-remove>Remove highlight</button>
      <button class="btn" data-close>Done</button>
    </div>`);
  s.root.querySelector('[data-close]').onclick = () => s.close();
  s.root.querySelector('.hl-themes').addEventListener('click', () => s.close());
  s.root.querySelector('[data-remove]').onclick = async () => {
    await enqueue({ type: 'hlRemove', itemId: item.id, hlId: hl.id });
    s.close();
    toast('Highlight removed');
  };
}

function moreSheet(item) {
  if (!item) return;
  const s = sheet(`
    <h2>${esc(item.title)}</h2>
    <div class="stack" style="display:grid;gap:10px">
      <a class="btn" href="${esc(sourceLink(item))}" target="_blank" rel="noopener">Open original</a>
      ${item.source ? '<button class="btn" data-copy>Copy link</button>' : ''}
      <button class="btn danger" data-delete>Delete from library</button>
    </div>
    <div class="buttons"><button class="btn" data-close>Close</button></div>`);
  s.root.querySelector('[data-close]').onclick = () => s.close();
  const copy = s.root.querySelector('[data-copy]');
  if (copy) copy.onclick = async () => {
    try { await navigator.clipboard.writeText(item.source); toast('Link copied'); } catch { toast('Couldn\'t copy'); }
    s.close();
  };
  s.root.querySelector('[data-delete]').onclick = async () => {
    s.close();
    const ok = await confirmSheet({
      title: 'Delete this item?',
      body: 'It will be removed from every device. Clips already in your theme files are kept.',
      confirm: 'Delete', danger: true,
    });
    if (!ok) return;
    await enqueue({ type: 'deleteItem', itemId: item.id });
    toast('Deleted');
    location.hash = '#/';
  };
}

// ---------- original PDF pages ----------

export function pagesView(root, { id }) {
  const page = el(`
    <div class="reader">
      <header class="bar">
        <a class="icon-btn" href="#/read/${encodeURIComponent(id)}" aria-label="Back to text">${icons.back}</a>
        <span class="spacer"></span><span class="label">Original pages</span>
      </header>
      <div class="page"><div class="doc pages"></div></div>
    </div>`);
  root.replaceChildren(page);
  const wrap = page.querySelector('.pages');
  wrap.addEventListener('click', e => { if (e.target.tagName === 'IMG' && e.target.src) openViewer(e.target.src); });
  const urls = [];
  (async () => {
    const n = await pageCount(id);
    for (let i = 1; i <= n; i++) {
      const blob = await itemBlob(id, `pages/${String(i).padStart(3, '0')}.webp`);
      const img = document.createElement('img');
      img.alt = `Page ${i}`;
      img.loading = 'lazy';
      if (blob) { const u = URL.createObjectURL(blob); urls.push(u); img.src = u; }
      wrap.append(img, el(`<div class="pn">${i} / ${n}</div>`));
    }
    if (!n) wrap.innerHTML = '<div class="empty"><p>No page images for this item.</p></div>';
  })();
  return () => urls.forEach(u => URL.revokeObjectURL(u));
}
