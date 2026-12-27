/* Review Hub. Plain JavaScript, no build step.
 *
 * data/reviews.json    what Opus and Nate wrote (cards, sections, questions)
 * data/responses.json  what Reclypso answered, keyed by card id
 * localStorage         the same shape as responses.json, saved on every keystroke
 *
 * The rule everything here protects: typing or tapping only ever makes a DRAFT.
 * The bot acts only on ready_for_bot and approved, which take a deliberate tap.
 */
'use strict';
(() => {
  const REPO = 'Reclypso/review-hub';
  const BRANCH = 'main';
  const FILE = 'data/responses.json';
  const API = `https://api.github.com/repos/${REPO}/contents/${FILE}`; // the only place the token is ever sent
  const KEY = { responses: 'review_hub_responses', token: 'review_hub_gh_token', theme: 'review_hub_theme', replaced: 'review_hub_replaced' };
  const STATUS = {
    needs_review: { label: 'Needs Review', tab: 'Needs Review' },
    drafting: { label: 'Drafting', tab: 'Drafting' },
    ready_for_bot: { label: 'Ready for Bot', tab: 'Ready for Bot' },
    approved: { label: 'Approved', tab: 'Approved / Done' },
    done: { label: 'Done' }
  };
  const TABS = ['needs_review', 'drafting', 'ready_for_bot', 'approved', 'all'];
  const DRAFT_BADGE = 'Draft — Bot will NOT act yet';
  const wide = matchMedia('(min-width: 960px)');
  const calm = matchMedia('(prefers-reduced-motion: reduce)');

  /* ---------- Storage ---------- */
  const store = {
    get(key) { try { return localStorage.getItem(key); } catch { return null; } },
    set(key, value) { try { localStorage.setItem(key, value); return true; } catch { return false; } },
    drop(key) { try { localStorage.removeItem(key); } catch { /* storage is blocked, nothing to clear */ } },
    json(key) { try { return JSON.parse(this.get(key)) || {}; } catch { return {}; } }
  };

  // Runs while the head is still parsing, so the page never flashes the wrong theme.
  const setTheme = theme => {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#eef1f5' : '#090b10');
  };
  setTheme(store.get(KEY.theme) === 'light' ? 'light' : 'dark');

  /* ---------- State ---------- */
  const S = {
    reviews: null, cards: [], projects: [], local: {}, filter: 'needs_review', project: 'all', search: '',
    id: null, pinned: null, open: {}, noteOpen: new Set(), saved: {}, queueScroll: 0, loadedAt: 0,
    sync: { busy: false, again: false, error: '', at: null }
  };

  /* ---------- Small helpers ---------- */
  const $ = id => document.getElementById(id);
  const time = iso => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const dateTime = iso => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const ms = iso => Date.parse(iso) || 0;
  const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
  const list = value => (Array.isArray(value) ? value : value ? [value] : []);

  /** Tiny element builder. Text is always set as text, never as HTML. */
  function el(tag, props = {}, ...kids) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'data') Object.assign(node.dataset, value);
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else if (key in node && !key.startsWith('aria') && key !== 'list') node[key] = value;
      else node.setAttribute(key, value === true ? '' : value);
    }
    node.append(...kids.flat().filter(kid => kid !== null && kid !== undefined && kid !== false));
    return node;
  }
  function icon(name, cls = 'i') {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', cls);
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(ns, 'use');
    use.setAttribute('href', `#${name}`);
    svg.append(use);
    return svg;
  }
  const glyph = status => icon(`s-${status === 'done' ? 'approved' : status}`, 'g');

  /** **bold** and `code` are the only markup the data files use. */
  function rich(text) {
    return String(text).split(/(\*\*[^*]+\*\*|`[^`]+`)/).filter(Boolean).map(part =>
      part.startsWith('**') ? el('strong', {}, part.slice(2, -2)) : part.startsWith('`') ? el('code', {}, part.slice(1, -1)) : part);
  }
  const plain = text => String(text).replace(/\*\*|`/g, '');

  /* ---------- Responses ---------- */
  function clean(raw) {
    if (!raw || typeof raw !== 'object' || !Object.hasOwn(STATUS, raw.status) || !ms(raw.updatedAt)) return null;
    const object = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
    return { ...raw, answers: { ...object(raw.answers) }, questionNotes: { ...object(raw.questionNotes) }, notes: typeof raw.notes === 'string' ? raw.notes : '' };
  }
  const card = id => S.cards.find(c => c.id === id);
  const response = id => S.local[id] || { status: card(id)?.status || 'needs_review', updatedAt: null, answers: {}, questionNotes: {}, notes: '' };
  const status = id => response(id).status;
  const sent = id => ['ready_for_bot', 'approved', 'done'].includes(status(id));
  const isAnswered = (r, q) => list(r.answers[q.id]).length > 0 || Boolean(r.questionNotes[q.id]?.trim());
  const answered = c => c.questions.filter(q => isAnswered(response(c.id), q)).length;
  const hasContent = r => Boolean(r.notes.trim()) || Object.values(r.answers).some(a => list(a).length) || Object.values(r.questionNotes).some(n => n.trim());
  const unsynced = id => { const r = S.local[id]; return Boolean(r && ms(r.updatedAt) > ms(r.syncedAt)); };
  /** Work already started on this answer, so it is not news for Nate. */
  const pickedUp = c => Boolean(c.pickedUpAt && ms(response(c.id).updatedAt) <= ms(c.pickedUpAt));
  /** Always later than the version being edited, even if another device's clock runs ahead. */
  const stamp = after => new Date(Math.max(Date.now(), ms(after) + 1)).toISOString();

  /** Keep whichever side is newer, card by card. Returns the ids that changed here. */
  function adopt(incoming) {
    const changed = [];
    const replaced = store.json(KEY.replaced);
    for (const [id, raw] of Object.entries(incoming || {})) {
      const theirs = clean(raw);
      const mine = S.local[id];
      if (!theirs) continue;
      if (mine && ms(mine.updatedAt) > ms(theirs.updatedAt)) continue;
      const same = mine && ms(mine.updatedAt) === ms(theirs.updatedAt);
      if (same && !unsynced(id)) continue;
      // A newer version from another device wins, but unsent words typed here are never thrown away.
      if (!same && mine && unsynced(id) && hasContent(mine)) replaced[id] = mine;
      S.local[id] = { ...theirs, syncedAt: ms(theirs.syncedAt) >= ms(theirs.updatedAt) ? theirs.syncedAt : theirs.updatedAt };
      if (!same) changed.push(id);
    }
    store.set(KEY.replaced, JSON.stringify(replaced));
    return changed;
  }
  function readLocal() {
    const saved = store.json(KEY.responses);
    for (const [id, raw] of Object.entries(saved)) {
      const r = clean(raw);
      if (r && ms(r.updatedAt) >= ms(S.local[id]?.updatedAt)) S.local[id] = r;
    }
  }
  const writeLocal = () => store.set(KEY.responses, JSON.stringify(S.local));

  /** Every change goes through here. Without an explicit status it can only ever produce a draft. */
  function change(id, mutate, nextStatus) {
    const next = structuredClone(response(id));
    mutate?.(next);
    next.status = nextStatus || (hasContent(next) ? 'drafting' : 'needs_review');
    next.updatedAt = stamp(next.updatedAt);
    S.local[id] = next;
    S.saved[id] = writeLocal() ? { at: next.updatedAt } : { error: true };
    refresh();
  }

  /* ---------- Filtering ---------- */
  const shortTitle = c => { const p = projectName(c); return c.title.startsWith(p) ? c.title.slice(p.length).replace(/^\s*[—–:-]\s*/, '') : c.title; };
  const projectName = c => S.projects.find(p => p.id === c.project)?.name || c.project;
  const tabOf = id => (status(id) === 'done' ? 'approved' : status(id));
  const inScope = c => (S.project === 'all' || c.project === S.project) &&
    (!S.search || `${c.title} ${c.id} ${c.summary.lead} ${c.summary.points.join(' ')} ${c.sections.map(s => s.title).join(' ')} ${c.questions.map(q => q.prompt).join(' ')}`.toLowerCase().includes(S.search));
  /** The open card stays listed while its status changes, so J and K keep their place. */
  const queue = () => S.cards.filter(c => inScope(c) && (S.filter === 'all' || tabOf(c.id) === S.filter || c.id === S.pinned));

  /* ---------- Toasts and announcements ---------- */
  function toast(message, { tone = 'info', action, run, hold = 4200 } = {}) {
    const host = $('toasts');
    // A modal dialog makes the rest of the page inert, so toasts move inside it while it is open.
    (document.querySelector('dialog[open]') || document.body).append(host);
    const node = el('div', { class: 'toast', data: { tone } }, el('span', {}, message));
    const leave = () => { node.classList.add('out'); setTimeout(() => node.remove(), 200); };
    if (action) node.append(el('button', { type: 'button', onclick: () => { run(); leave(); } }, action));
    host.replaceChildren(node);
    setTimeout(leave, action ? hold + 2600 : hold);
  }

  /* ---------- Queue ---------- */
  function ticks(c, cls = 'ticks') {
    const r = response(c.id);
    return el('span', { class: cls, 'aria-hidden': 'true' }, c.questions.map(q => el('span', { class: `tick${isAnswered(r, q) ? ' on' : ''}` })));
  }
  function renderQueue() {
    const scope = S.cards.filter(inScope);
    $('tabs').replaceChildren(...TABS.map(tab => {
      const n = tab === 'all' ? scope.length : scope.filter(c => tabOf(c.id) === tab).length;
      return el('button', {
        type: 'button', class: 'tab', data: { status: tab, tab, ...(n && { some: '' }) }, 'aria-pressed': String(S.filter === tab),
        onclick: () => { S.filter = tab; S.pinned = null; renderQueue(); $('tabs').querySelector(`[data-tab="${tab}"]`).focus(); if (wide.matches) selectFirst(); }
      }, el('b', {}, String(n)), el('span', {}, tab === 'all' ? 'All' : STATUS[tab].tab));
    }));
    $('projects').replaceChildren(...[{ id: 'all', name: 'All Projects' }, ...S.projects].map(p => el('button', {
      type: 'button', class: 'project', data: { project: p.id }, 'aria-pressed': String(S.project === p.id),
      onclick: () => { S.project = p.id; S.pinned = null; renderQueue(); $('projects').querySelector(`[data-project="${p.id}"]`).focus(); if (wide.matches) selectFirst(); }
    }, p.name)));

    const shown = queue();
    const focused = document.activeElement?.closest?.('.qcard')?.dataset.id;
    $('cards').replaceChildren(...shown.map(c => {
      const st = status(c.id);
      const stage = sent(c.id) && c.botStage && pickedUp(c) ? c.botStage.label : null;
      return el('li', {}, el('button', {
        type: 'button', class: 'qcard', data: { id: c.id, status: st }, 'aria-current': c.id === S.id ? 'true' : null, onclick: () => openCard(c.id, { push: true })
      },
      el('span', { class: 'qcard-title' }, shortTitle(c)),
      el('span', { class: 'qcard-row' }, el('span', {}, projectName(c)), el('span', { class: 'chip' }, glyph(st), STATUS[st].label)),
      el('span', { class: 'qcard-row' },
        stage && !c.questions.length ? el('span', { class: 'stage' }, stage)
          : c.questions.length ? el('span', { class: 'progress' }, ticks(c), `${answered(c)}/${c.questions.length} answered`) : el('span', {}, 'No questions'),
        c.images.length ? el('span', { class: 'media-count' }, icon('i-image'), el('span', { class: 'sr' }, plural(c.images.length, 'image')), el('span', { 'aria-hidden': 'true' }, String(c.images.length))) : null)));
    }));
    if (focused) $('cards').querySelector(`[data-id="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    if (!shown.length) $('cards').append(emptyQueue());

    const count = st => S.cards.filter(c => tabOf(c.id) === st).length;
    const open = S.cards.filter(c => !sent(c.id)).reduce((n, c) => n + c.questions.length - answered(c), 0);
    $('topSummary').replaceChildren(el('b', {}, String(count('needs_review'))), ' need review, ', el('b', {}, String(count('drafting'))), ' drafting, ',
      el('b', {}, String(count('ready_for_bot'))), ' ready for bot', el('span', { class: 'opt-out' }, '. ', el('b', {}, String(open)), open === 1 ? ' question open.' : ' questions open.'));
    const fresh = packCards().filter(c => !pickedUp(c)).length;
    $('packCount').hidden = !fresh;
    $('packCount').textContent = fresh;
    renderSyncState();
  }
  function emptyQueue() {
    const what = { needs_review: 'Nothing left to review here.', drafting: 'No drafts right now.', ready_for_bot: 'Nothing is marked Ready for Bot yet.', approved: 'Nothing approved yet.', all: 'No reviews match.' }[S.filter];
    const filtered = S.search || S.project !== 'all';
    return el('li', { class: 'empty' }, el('p', {}, filtered ? 'No reviews match these filters.' : what),
      el('button', { type: 'button', class: 'btn', onclick: () => { S.search = ''; $('search').value = ''; S.project = 'all'; S.filter = 'all'; renderQueue(); } }, 'Show all reviews'));
  }

  /* ---------- Navigation ---------- */
  function openCard(id, { push = false, focus = true } = {}) {
    if (!card(id)) return;
    const fromQueue = document.body.dataset.view === 'queue';
    if (fromQueue && !wide.matches) S.queueScroll = scrollY;
    S.id = S.pinned = id;
    document.body.dataset.view = 'detail';
    const url = `#${id}`;
    if (push && !wide.matches && fromQueue) history.pushState({ fromQueue: true }, '', url);
    else history.replaceState(history.state, '', url);
    renderQueue();
    renderDetail();
    if (wide.matches) { $('detail').scrollTop = 0; $('cards').querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' }); } else {
      scrollTo(0, 0);
      if (focus) $('detail').focus({ preventScroll: true });
    }
    document.title = `${shortTitle(card(id))} · Review Hub`;
    $('announce').textContent = `${shortTitle(card(id))}, ${STATUS[status(id)].label}`;
  }
  function showQueue() {
    const last = S.id;
    document.body.dataset.view = 'queue';
    document.title = 'Review Hub';
    renderBar();
    renderQueue();
    scrollTo(0, S.queueScroll);
    $('cards').querySelector(`[data-id="${CSS.escape(last || '')}"]`)?.focus({ preventScroll: true });
  }
  function backToQueue() {
    if (history.state?.fromQueue) history.back();
    else { history.replaceState(null, '', location.pathname + location.search); showQueue(); }
  }
  function step(by) {
    const shown = queue();
    const at = shown.findIndex(c => c.id === S.id);
    const next = shown[at < 0 ? 0 : at + by];
    if (next) openCard(next.id);
  }
  function selectFirst() {
    const first = queue()[0];
    if (first && !queue().some(c => c.id === S.id)) openCard(first.id, { focus: false });
  }
  /** Glide when the target is near, jump when it is far. A long report should never scroll past for seconds. */
  const scrollToNode = node => {
    const far = Math.abs(node.getBoundingClientRect().top) > innerHeight * 2;
    node.scrollIntoView({ behavior: far || calm.matches ? 'auto' : 'smooth', block: 'start' });
  };
  function goToQuestion(id) {
    const node = $(`q-${id}`);
    scrollToNode(node);
    node.classList.remove('flash'); void node.offsetWidth; node.classList.add('flash');
    node.querySelector('.opt')?.focus({ preventScroll: true });
  }

  /* ---------- Report blocks ---------- */
  const BLOCKS = {
    text: b => el('p', {}, rich(b.text)),
    heading: b => el('h4', {}, b.text),
    list: b => el(b.ordered ? 'ol' : 'ul', { class: 'block-list' }, b.items.map(item => el('li', {}, rich(item)))),
    stats: b => statGrid(b.items),
    quotes: b => el('ul', { class: 'lines' }, b.items.map(q => el('li', {}, q))),
    callout: b => el('div', { class: 'callout', data: { tone: b.tone } }, el('b', { class: 't' }, b.title), el('span', {}, rich(b.text))),
    cards: b => el('div', { class: `tiles${b.items.some(i => i.meta?.length > 2) ? ' tall' : ''}` }, b.items.map(item => el('article', { class: 'tile' },
      el('div', { class: 'tile-head' }, el('h5', {}, item.title), item.tag && el('span', {}, item.tag)), el('p', {}, rich(item.body)),
      item.meta && el('dl', {}, item.meta.flatMap(m => [el('dt', {}, m.label), el('dd', {}, rich(m.value))]))))),
    table: b => {
      const stack = b.columns.length > 2;
      const numbered = b.rows.every(r => /^\d+$/.test((r.cells || r)[0]));
      return el('div', {}, el('table', { class: `tbl ${stack ? 'stack' : numbered ? 'count' : 'short'}` },
        el('thead', {}, el('tr', {}, b.columns.map(c => el('th', { scope: 'col' }, c)))),
        el('tbody', {}, b.rows.map(row => el('tr', { class: row.tone || null }, (row.cells || row).map((cell, i) =>
          el('td', {}, i && stack ? el('span', { class: 'k', 'aria-hidden': 'true' }, b.columns[i]) : null, el('span', {}, rich(cell)))))))),
      b.caption && el('p', { class: 'tbl-note' }, b.caption));
    }
  };
  const statGrid = items => el('div', { class: 'stats' }, items.map(s => el('div', { class: 'stat' }, el('b', {}, s.value), el('span', {}, s.label))));
  function splitBar(split) {
    const parts = split.parts.map(p => { const seg = el('span', { data: { part: p.key }, title: `${p.label}: ${p.value} ${split.unit} (${p.percent})` }); seg.style.flex = String(p.value); return seg; });
    return el('div', { class: 'split' }, el('p', { class: 'split-title' }, split.title), el('div', { class: 'split-bar', 'aria-hidden': 'true' }, parts),
      el('ul', { class: 'split-key' }, split.parts.map(p => el('li', {}, el('i', { data: { part: p.key } }), `${p.label} `, el('b', {}, String(p.value)), p.percent))));
  }
  function sectionNode(c, s) {
    const openSet = S.open[c.id] ||= new Set();
    const body = el('div', { class: 'section-body' });
    const fold = el('div', { class: 'section-fold', id: `s-${s.id}` }, el('div', {}, body));
    const head = el('button', { type: 'button', class: 'section-head', 'aria-controls': `s-${s.id}`, onclick: () => set(!openSet.has(s.id)) },
      icon('i-chev'), el('span', { class: 'section-name' }, s.title), el('span', { class: 'section-tag' }, s.tag || ''), el('span', { class: 'section-blurb' }, s.blurb));
    function set(open) {
      if (open && !body.childElementCount) body.append(...s.blocks.map(b => BLOCKS[b.type]?.(b) || ''));
      openSet[open ? 'add' : 'delete'](s.id);
      head.setAttribute('aria-expanded', String(open));
      requestAnimationFrame(() => fold.classList.toggle('open', open));
      D.expand?.();
    }
    const node = el('div', { class: 'section' }, el('h3', {}, head), fold);
    node.set = set;
    if (openSet.has(s.id)) set(true); else head.setAttribute('aria-expanded', 'false');
    return node;
  }

  /* ---------- Detail ---------- */
  let D = {}; // live nodes of the open card, so updates never rebuild a field you are typing in

  function renderDetail() {
    const c = card(S.id);
    const root = $('detail');
    D = {};
    if (!c) { root.replaceChildren(el('div', { class: 'state' }, el('h2', {}, 'Pick a review'), el('p', {}, 'Choose one from the queue to see the details.'))); renderBar(); return; }

    D = { c, q: {}, meta: el('div', { class: 'dhead-meta' }), actions: el('div', { class: 'dhead-actions' }), banner: el('div', { hidden: true }), replaced: el('div', { hidden: true }), progress: el('div', { class: 'dhead-progress' }), pos: el('span', { class: 'pos' }) };
    D.prev = el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Previous review', onclick: () => step(-1) }, icon('i-left'));
    D.next = el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Next review', onclick: () => step(1) }, icon('i-right'));

    const summary = el('section', { 'aria-label': 'Summary' },
      el('p', { class: 'lead' }, rich(c.summary.lead)), c.summary.stats?.length && statGrid(c.summary.stats), c.summary.split && splitBar(c.summary.split),
      el('ul', { class: 'points' }, c.summary.points.map(p => el('li', {}, rich(p)))));

    const shots = c.images.length ? el('section', {}, el('div', { class: 'h2-row' }, el('h2', { class: 'h2' }, 'Screenshots')),
      el('div', { class: `shots${c.images.length > 2 ? ' many' : ''}` }, c.images.map((img, i) => el('button', { type: 'button', class: 'shot', 'aria-label': `Open image ${i + 1} of ${c.images.length}: ${img.caption}`, onclick: () => lightbox.open(c, i) },
        el('span', { class: 'shot-frame' }, el('img', { src: img.thumb || img.src, alt: img.alt || '', loading: 'lazy', decoding: 'async' }), el('span', { class: 'shot-zoom' }, icon('i-zoom'))),
        el('span', { class: 'shot-caption' }, img.caption))))) : null;

    D.sections = c.sections.map(s => sectionNode(c, s));
    const expand = el('button', { type: 'button', class: 'link', onclick: () => { const open = S.open[c.id].size < c.sections.length; D.sections.forEach(n => n.set(open)); } });
    D.expand = () => { expand.textContent = S.open[c.id].size < c.sections.length ? 'Expand all' : 'Collapse all'; };
    D.expand();
    const report = c.sections.length ? el('section', {}, el('div', { class: 'h2-row' }, el('h2', { class: 'h2' }, 'Full report'), expand),
      el('div', { class: 'sections' }, D.sections), c.source && el('p', { class: 'source' }, c.source)) : null;

    root.replaceChildren(
      el('div', { class: 'subbar' }, el('button', { type: 'button', class: 'btn back', onclick: backToQueue }, icon('i-left'), 'Back to Queue'), D.pos, D.prev, D.next),
      el('header', { class: 'dhead' }, el('div', { class: 'dhead-in' }, D.meta, el('h2', { class: 'dhead-title' }, shortTitle(c)), D.actions, D.progress)),
      el('div', { class: 'dbody' }, el('div', { class: 'notices' }, D.banner, D.replaced), summary, shots, report, c.questions.length ? matrix(c) : null, notesBlock(c)));
    updateDetail();
  }

  function matrix(c) {
    D.fill = el('button', { type: 'button', class: 'btn', onclick: () => fillPicks(c) });
    D.matrix = el('div', { class: 'matrix' }, c.questions.map((q, i) => questionNode(c, q, i)));
    return el('section', { id: 'questions' }, el('div', { class: 'h2-row' }, el('h2', { class: 'h2' }, 'Your decisions'), D.fill), D.matrix);
  }
  function questionNode(c, q, i) {
    const pick = q.recommended || [];
    const noteKey = `${c.id}/${q.id}`;
    const opts = q.options.map(o => el('button', {
      type: 'button', class: `opt${o.detail ? ' has-detail' : ''}${o.label.length > 26 ? ' long' : ''}`, data: { value: o.id }, onclick: () => choose(c, q, o)
    }, icon('i-check'), el('span', {}, el('span', { class: 'opt-label' }, o.label), o.detail && el('span', { class: 'opt-detail' }, o.detail)), pick.includes(o.id) && el('span', { class: 'opt-pick' }, 'Opus pick')));
    const note = el('textarea', { class: 'q-note', rows: 2, placeholder: q.notePrompt || 'Add a note to this answer', 'aria-label': `Note for question ${i + 1}`,
      oninput: e => change(c.id, r => { if (e.target.value.trim()) r.questionNotes[q.id] = e.target.value; else delete r.questionNotes[q.id]; }) });
    const addNote = el('button', { type: 'button', class: 'link', onclick: () => { S.noteOpen.add(noteKey); updateDetail(); note.focus(); } }, 'Add a note');
    const more = q.section && c.sections.some(s => s.id === q.section) ? el('button', { type: 'button', class: 'link', onclick: () => {
      const node = D.sections[c.sections.findIndex(s => s.id === q.section)];
      node.set(true); scrollToNode(node); node.querySelector('button').focus({ preventScroll: true });
    } }, 'Read the details') : null;
    const node = el('div', { class: 'q', id: `q-${q.id}`, role: 'group', 'aria-labelledby': `p-${q.id}` },
      el('div', { class: 'q-ask' }, el('span', { class: 'q-num', 'aria-hidden': 'true' }, String(i + 1)), el('h3', { class: 'q-prompt', id: `p-${q.id}` }, q.prompt),
        q.hint && el('p', { class: 'q-hint' }, el('b', {}, 'Opus: '), q.hint), el('div', { class: 'q-more' }, more, addNote)),
      el('div', { class: 'q-side' }, q.type === 'multi' && el('p', { class: 'hint' }, q.max ? `Pick up to ${q.max}` : 'Pick any that fit'), el('div', { class: 'opts' }, opts), note));
    D.q[q.id] = { q, node, opts, note, addNote, noteKey };
    return node;
  }
  function notesBlock(c) {
    D.notes = el('textarea', { class: 'notes', id: 'notes', rows: 6, placeholder: 'Type anything: changes, new ideas, things to skip…', oninput: e => change(c.id, r => { r.notes = e.target.value; }) });
    D.notesSaved = el('span', { class: 'saved' });
    const pre = el('pre', { class: 'pre' });
    D.preview = el('details', { class: 'preview', ontoggle: () => updatePreview() }, el('summary', {}, icon('i-chev'), 'Preview what Nate receives'), pre);
    D.pre = pre;
    return el('section', {}, el('div', { class: 'h2-row' }, el('h2', { class: 'h2' }, el('label', { htmlFor: 'notes' }, 'Notes and reply'))), D.notes,
      el('div', { class: 'notes-foot' }, el('span', { class: 'hint' }, 'Saves as you type. Nothing is sent until you mark it.'), D.notesSaved), D.preview);
  }
  const updatePreview = () => { if (D.preview?.open) D.pre.textContent = cardText(D.c); };

  function choose(c, q, o) {
    if (sent(c.id)) { toast('This one is locked in. Pull it back to change answers.', { action: 'Pull Back to Draft', run: () => pullBack(c.id) }); return; }
    const now = list(response(c.id).answers[q.id]);
    let next;
    if (q.type === 'multi') {
      const exclusive = id => q.options.find(x => x.id === id)?.exclusive;
      if (now.includes(o.id)) next = now.filter(id => id !== o.id);
      else if (o.exclusive) next = [o.id];
      else next = [...now.filter(id => !exclusive(id)), o.id];
      if (q.max && next.length > q.max) { toast(`That’s ${q.max} already. Tap one off first.`, { tone: 'warn' }); return; }
    } else next = now.includes(o.id) ? [] : [o.id];
    if (o.asksNote && next.includes(o.id)) S.noteOpen.add(`${c.id}/${q.id}`);
    change(c.id, r => { if (next.length) r.answers[q.id] = q.type === 'multi' ? next : next[0]; else delete r.answers[q.id]; });
  }
  const openPicks = c => c.questions.filter(q => q.recommended?.length && !isAnswered(response(c.id), q));
  function fillPicks(c) {
    const targets = openPicks(c);
    change(c.id, r => targets.forEach(q => { r.answers[q.id] = q.type === 'multi' ? [...q.recommended] : q.recommended[0]; }));
    toast(`Filled ${plural(targets.length, 'answer')} with Opus’s picks. Still a draft.`, { action: 'Undo', run: () => { if (!sent(c.id)) change(c.id, r => targets.forEach(q => { delete r.answers[q.id]; })); } });
  }

  /* ---------- Status changes ---------- */
  function submit(id, next) {
    const c = card(id);
    change(id, null, next);
    const n = c.questions.length - answered(c);
    const send = store.get(KEY.token) ? '' : ' Copy the pack to send it to Nate.'; // without a token nothing leaves this browser
    toast(`${STATUS[next].label}.${n ? ` ${plural(n, 'question')} left unanswered.` : ''}${send}`, { tone: 'good', action: 'Undo', run: () => pullBack(id) });
    autoSync();
  }
  function pullBack(id) {
    change(id, null, 'drafting');
    toast('Back to draft. The bot will not act on it.');
    autoSync();
  }
  const autoSync = () => { if (store.get(KEY.token)) sync(); };

  function actionButtons(c) {
    if (sent(c.id)) return [el('button', { type: 'button', class: 'btn', data: { act: 'pull' }, onclick: () => pullBack(c.id) }, 'Pull Back to Draft')];
    return [
      el('button', { type: 'button', class: 'btn btn-approve', data: { act: 'approve' }, onclick: () => submit(c.id, 'approved') }, 'Approve'),
      el('button', { type: 'button', class: 'btn btn-ready', data: { act: 'ready' }, onclick: () => submit(c.id, 'ready_for_bot') }, 'Ready for Bot')];
  }
  function savedText(id) {
    if (S.saved[id]?.error) return 'Couldn’t save in this browser';
    const r = response(id);
    if (status(id) === 'drafting') return `Draft saved · ${time(r.updatedAt)}`;
    if (sent(id)) return dateTime(r.updatedAt);
    return S.saved[id] ? `Saved · ${time(r.updatedAt)}` : 'Nothing saved yet';
  }
  const savedNode = id => el('span', { class: 'saved', data: { state: S.saved[id]?.error ? 'error' : 'ok' } }, savedText(id));

  function bannerNode(c) {
    const st = status(c.id);
    const r = response(c.id);
    if (st === 'needs_review') return null;
    if (st === 'drafting') return el('div', { class: 'banner', data: { status: st } }, el('div', { class: 'banner-line' }, glyph(st),
      el('div', {}, el('p', { class: 'banner-title' }, DRAFT_BADGE), el('p', { class: 'banner-text' }, 'Everything you tap or type is saved. Mark it Ready for Bot when you’re done.'))));
    const word = `${STATUS[st].label} · ${dateTime(r.updatedAt)}`;
    let where;
    let copy = null;
    if (pickedUp(c)) where = c.botStage?.tone === 'progress' ? `${c.botStage.label}. Work has already started on this one.` : 'Nate already has this one.';
    else if (S.sync.busy) where = 'Saving to GitHub…';
    else if (!unsynced(c.id)) where = 'Synced to GitHub, so Nate can see it. You can still pull it back to change it.';
    else {
      where = store.get(KEY.token) ? 'Saved here, but not on GitHub yet. Try Sync Now, or copy it to Nate.' : 'Saved in this browser only. Copy the Ready Pack and send it to Nate so the bot can start.';
      copy = el('button', { type: 'button', class: 'btn', onclick: copyPack }, icon('i-copy'), 'Copy Ready Pack');
    }
    return el('div', { class: 'banner', data: { status: st } }, el('div', { class: 'banner-line' }, glyph(st), el('div', {}, el('p', { class: 'banner-title' }, word), el('p', { class: 'banner-text' }, where))),
      el('div', { class: 'banner-actions' }, copy, el('button', { type: 'button', class: 'btn', onclick: () => pullBack(c.id) }, 'Pull Back to Draft')));
  }
  function replacedNode(c) {
    const old = clean(store.json(KEY.replaced)[c.id]);
    if (!old) return null;
    const forget = () => { const all = store.json(KEY.replaced); delete all[c.id]; store.set(KEY.replaced, JSON.stringify(all)); };
    return el('div', { class: 'banner replaced' }, el('div', { class: 'banner-line' }, glyph('needs_review'), el('div', {}, el('p', { class: 'banner-title' }, 'A newer version came from another device'),
      el('p', { class: 'banner-text' }, `Your unsent version from ${dateTime(old.updatedAt)} is still kept here.`))),
    el('div', { class: 'banner-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => { forget(); change(c.id, r => { r.answers = old.answers; r.questionNotes = old.questionNotes; r.notes = old.notes; }); toast('Your version is back, as a draft.'); } }, 'Restore Mine'),
      el('button', { type: 'button', class: 'btn', onclick: () => { forget(); updateDetail(); } }, 'Keep Newer')));
  }
  const swap = (slot, node) => { slot.replaceChildren(...(node ? [node] : [])); slot.hidden = !node; };

  function updateDetail() {
    const { c } = D;
    if (!c) { renderBar(); return; }
    const st = status(c.id);
    const r = response(c.id);
    const locked = sent(c.id);
    const shown = queue();
    const at = shown.findIndex(x => x.id === c.id);

    D.meta.replaceChildren(el('span', {}, projectName(c)), el('span', { class: 'chip', data: { status: st } }, glyph(st), st === 'drafting' ? DRAFT_BADGE : STATUS[st].label),
      ...(locked && c.botStage?.tone === 'progress' && pickedUp(c) ? [el('span', { class: 'stage' }, c.botStage.label)] : []));
    D.pos.textContent = at < 0 ? '' : `${at + 1} / ${shown.length}`;
    D.prev.disabled = at <= 0;
    D.next.disabled = at < 0 || at >= shown.length - 1;
    keepFocus(D.actions, () => D.actions.replaceChildren(...actionButtons(c)));
    const open = locked ? null : c.questions.find(q => !isAnswered(r, q));
    D.progress.replaceChildren(...(c.questions.length ? [ticks(c, 'ticks flat'), el('span', { class: 'jumps' }, c.questions.map((q, i) =>
      el('button', { type: 'button', class: 'jump', 'aria-label': `Go to question ${i + 1}${isAnswered(r, q) ? ', answered' : ''}`, title: q.prompt, onclick: () => goToQuestion(q.id) }, el('span', { class: `tick${isAnswered(r, q) ? ' on' : ''}` })))),
    el('span', {}, `${answered(c)}/${c.questions.length} answered`),
    el('button', { type: 'button', class: 'link next-q', onclick: () => goToQuestion((open || c.questions[0]).id) }, open ? 'Next question' : answered(c) ? 'See answers' : 'See questions')] : []), savedNode(c.id));
    swap(D.banner, bannerNode(c));
    swap(D.replaced, replacedNode(c));
    D.banner.parentNode.hidden = D.banner.hidden && D.replaced.hidden;

    for (const { q, node, opts, note, addNote, noteKey } of Object.values(D.q)) {
      const chosen = list(r.answers[q.id]);
      node.classList.toggle('answered', isAnswered(r, q));
      opts.forEach(b => { b.setAttribute('aria-pressed', String(chosen.includes(b.dataset.value))); if (locked) b.setAttribute('aria-disabled', 'true'); else b.removeAttribute('aria-disabled'); });
      setField(note, r.questionNotes[q.id] || '', locked);
      note.hidden = !(note.value || (!locked && S.noteOpen.has(noteKey)));
      addNote.hidden = locked || !note.hidden;
    }
    D.matrix?.classList.toggle('locked', locked);
    if (D.fill) {
      const n = openPicks(c).length;
      D.fill.hidden = locked || !n;
      D.fill.textContent = n === c.questions.length ? 'Use all of Opus’s picks' : `Use Opus’s picks for ${n} unanswered`;
    }
    setField(D.notes, r.notes, locked);
    D.notesSaved.replaceChildren(savedNode(c.id));
    updatePreview();
    renderBar();
  }
  function setField(field, value, locked) {
    if (field.value !== value) field.value = value;
    field.readOnly = locked;
    if (CSS.supports('field-sizing', 'content') || !field.offsetParent) return;
    field.style.height = 'auto'; // older Safari can't grow a text box by itself
    field.style.height = `${field.scrollHeight + 2}px`;
  }
  /** Buttons get rebuilt when the status flips. Focus moves to their replacement instead of vanishing. */
  function keepFocus(box, rebuild) {
    const had = box.contains(document.activeElement);
    rebuild();
    if (had) box.querySelector('button')?.focus({ preventScroll: true });
  }
  function renderBar() {
    const c = D.c;
    const bar = $('bar');
    bar.hidden = !c || document.body.dataset.view !== 'detail';
    if (bar.hidden) return;
    const st = status(c.id);
    keepFocus(bar, () => bar.replaceChildren(
      el('div', { class: 'bar-line' }, el('span', { class: 'chip', data: { status: st } }, glyph(st), st === 'drafting' ? DRAFT_BADGE : STATUS[st].label), savedNode(c.id)),
      el('div', { class: 'bar-buttons' }, actionButtons(c))));
  }
  function refresh() { renderQueue(); updateDetail(); }

  /* ---------- Copy Ready Pack ---------- */
  const packCards = () => S.cards.filter(c => sent(c.id));
  function cardText(c) {
    const r = response(c.id);
    const st = status(c.id);
    const lines = [c.title, `Card: ${c.id}`, `Status: ${st === 'drafting' ? 'DRAFT, do not act yet' : STATUS[st].label.toUpperCase()}${r.updatedAt ? ` (${dateTime(r.updatedAt)})` : ''}`];
    if (c.questions.length) lines.push(`Answered: ${answered(c)}/${c.questions.length}`);
    c.questions.forEach((q, i) => {
      const label = id => q.options.find(o => o.id === id)?.label || id;
      const picks = list(r.answers[q.id]);
      lines.push('', `${i + 1}. ${plain(q.prompt)} [${q.id}]`);
      if (picks.length) picks.forEach(id => lines.push(`   > ${label(id)}`));
      else lines.push(`   > No answer${q.recommended?.length ? `. Opus suggested: ${q.recommended.map(label).join(', ')}` : ''}`);
      if (r.questionNotes[q.id]?.trim()) lines.push(`   Note: ${r.questionNotes[q.id].trim().replace(/\n/g, '\n   ')}`);
    });
    lines.push('', 'Notes:', r.notes.trim() ? r.notes.trim() : '(none)');
    return lines.join('\n');
  }
  function packText(cards, title) {
    const groups = [['NEW', cards.filter(c => !pickedUp(c))], ['ALREADY PICKED UP', cards.filter(pickedUp)]].filter(([, g]) => g.length);
    const rule = '='.repeat(40);
    return [`${title}`, `Copied ${new Date().toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} · ${plural(cards.length, 'card')}`,
      ...groups.flatMap(([name, g]) => ['', rule, `${name} (${g.length})`, rule, '', g.map(cardText).join(`\n\n${'-'.repeat(40)}\n\n`)])].join('\n') + '\n';
  }
  async function toClipboard(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* older browser or no permission: try the classic way */ }
    const area = el('textarea', { value: text, readOnly: true, class: 'sr' });
    (document.querySelector('dialog[open]') || document.body).append(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    area.remove();
    return ok;
  }
  async function copyCards(cards, title) {
    const text = packText(cards, title);
    if (await toClipboard(text)) {
      $('packDialog').close();
      const fresh = cards.filter(c => !pickedUp(c)).length;
      const old = cards.length - fresh;
      toast(`Copied ${plural(cards.length, 'card')}${fresh && old ? `: ${fresh} new, ${old} already picked up` : ''}. Paste it to Nate.`, { tone: 'good' });
      return;
    }
    const area = el('textarea', { value: text, readOnly: true, 'aria-label': 'Ready Pack text' });
    packSheet('Copy it by hand', [el('p', {}, 'This browser blocked copying. Select the text below and copy it.'), area], []);
    area.focus(); area.select();
  }
  function packSheet(title, body, actions) {
    $('packTitle').textContent = title;
    $('packBody').replaceChildren(...body);
    $('packActions').replaceChildren(...actions, el('button', { type: 'button', class: 'btn', onclick: () => $('packDialog').close() }, 'Close'));
    if (!$('packDialog').open) $('packDialog').showModal();
  }
  function copyPack() {
    const done = packCards();
    if (done.some(c => !pickedUp(c))) return copyCards(done, 'RECLYPSO REVIEW HUB: READY PACK');
    const drafts = S.cards.filter(c => status(c.id) === 'drafting');
    const actions = [];
    if (drafts.length) actions.push(el('button', { type: 'button', class: 'btn btn-ready', onclick: () => copyCards(drafts, 'RECLYPSO REVIEW HUB: DRAFTS ONLY, DO NOT ACT YET') }, `Copy ${plural(drafts.length, 'Draft')}`));
    if (done.length) actions.push(el('button', { type: 'button', class: 'btn', onclick: () => copyCards(done, 'RECLYPSO REVIEW HUB: READY PACK') }, `Copy ${done.length} Approved`));
    return packSheet('Nothing new is Ready for Bot', [
      el('p', {}, drafts.length ? `You have ${plural(drafts.length, 'draft')}. Open one and tap Ready for Bot, or copy your drafts as they are. They’ll be labelled as drafts, so the bot won’t act on them.` : 'Open a review, answer what you like, then tap Ready for Bot or Approve.'),
      done.length ? el('p', {}, `The ${plural(done.length, 'approved card')} here ${done.length === 1 ? 'is' : 'are'} already with Nate.`) : ''], actions);
  }

  /* ---------- GitHub sync ---------- */
  const encode = text => { let out = ''; const bytes = new TextEncoder().encode(text); for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(out); };
  const decode = b64 => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), ch => ch.charCodeAt(0)));

  async function github(method, body, token = store.get(KEY.token)) {
    let res;
    try {
      res = await fetch(method === 'GET' ? `${API}?ref=${BRANCH}` : API, {
        method, cache: 'no-store', body: body && JSON.stringify(body),
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', ...(body && { 'Content-Type': 'application/json' }) }
      });
    } catch { throw Object.assign(new Error('Can’t reach GitHub. Your answers are safe here. Try again when you’re online.'), { code: 0 }); }
    if (res.ok) return res.json();
    const limited = res.headers.get('x-ratelimit-remaining') === '0';
    const message = {
      401: 'GitHub rejected the token. It may have expired or been cut short when pasted.',
      403: limited ? 'GitHub’s hourly limit is used up. Try again in a while.' : 'This token can’t write here. Give it Contents: Read and write on review-hub.',
      404: 'This token can’t see the repository. Check that review-hub is selected for it.',
      409: 'GitHub was busy with another change. Tap Sync Now to try again.',
      422: 'GitHub didn’t accept the update. Tap Sync Now to try again.'
    }[res.status] || `GitHub had a problem (${res.status}). Try again in a minute.`;
    throw Object.assign(new Error(message), { code: res.status });
  }
  async function readRemote(token) {
    let file;
    try { file = await github('GET', null, token); } catch (error) { if (error.code === 404) return { sha: undefined, data: {}, missing: true }; throw error; }
    let data;
    try { data = JSON.parse(decode(file.content) || '{}'); } catch { throw new Error('responses.json on GitHub is damaged, so nothing was overwritten. Ask Nate to fix it.'); }
    return { sha: file.sha, data, raw: file.content };
  }
  /** Read the latest file, merge card by card, write it back. One retry if someone else wrote in between. */
  async function pushOnce() {
    const { sha, data } = await readRemote();
    adopt(data);
    const at = new Date().toISOString();
    const out = { ...data };
    const sending = Object.keys(S.local).filter(id => ms(S.local[id].updatedAt) > ms(data[id]?.updatedAt));
    for (const id of sending) out[id] = { ...S.local[id], syncedAt: ms(at) >= ms(S.local[id].updatedAt) ? at : S.local[id].updatedAt };
    if (sending.length) {
      const names = sending.map(id => `${id}: ${out[id].status}`);
      await github('PUT', { message: `Review Hub: ${names.length > 2 ? `${names.length} cards updated` : names.join(', ')}`, content: encode(JSON.stringify(out, null, 2) + '\n'), branch: BRANCH, ...(sha && { sha }) });
      // Anything typed while the request was in flight keeps its own newer time and stays unsynced.
      for (const id of sending) if (S.local[id].updatedAt === out[id].updatedAt) S.local[id].syncedAt = out[id].syncedAt;
    }
    writeLocal();
    return sending.length;
  }
  async function sync({ manual = false } = {}) {
    if (!store.get(KEY.token)) { if (manual) { tokenResult('Add a token first, then sync.', 'bad'); $('token').focus(); } return; }
    if (S.sync.busy) { S.sync.again = true; return; }
    S.sync.busy = true; S.sync.error = '';
    refresh();
    try {
      let sentCount;
      try { sentCount = await pushOnce(); } catch (error) { if (error.code !== 409) throw error; sentCount = await pushOnce(); }
      S.sync.at = new Date().toISOString();
      toast(sentCount || !manual ? 'Synced to GitHub' : 'Synced to GitHub. Already up to date.', { tone: 'good' });
    } catch (error) {
      S.sync.error = error.message;
      toast(error.message, { tone: 'bad', hold: 7000 });
    }
    S.sync.busy = false;
    refresh();
    if (S.sync.again) { S.sync.again = false; if (Object.keys(S.local).some(unsynced)) sync(); }
  }
  /** A write aimed at a version that doesn't exist: GitHub answers 409 if the token may write, 403 if not. Nothing is committed. */
  async function testToken() {
    const token = $('token').value.trim() || store.get(KEY.token);
    if (!token) { tokenResult('Paste a token first.', 'bad'); $('token').focus(); return false; }
    tokenResult('Checking…');
    try {
      const remote = await readRemote(token);
      if (remote.missing) throw new Error('This token can’t see data/responses.json. Check that review-hub is selected for it.');
      try { await github('PUT', { message: 'Review Hub: connection test', content: remote.raw.replace(/\s/g, ''), sha: '0'.repeat(40), branch: BRANCH }, token); } catch (error) { if (error.code !== 409 && error.code !== 422) throw error; }
      tokenResult('Connected. This token can read and write.', 'good');
      return true;
    } catch (error) { tokenResult(error.message, 'bad'); return false; }
  }
  const tokenResult = (text, tone = '') => { $('tokenResult').textContent = text; $('tokenResult').dataset.tone = tone; };
  function renderSyncState() {
    const token = store.get(KEY.token);
    const waiting = Object.keys(S.local).filter(unsynced).length;
    const state = !token ? 'off' : S.sync.busy ? 'busy' : S.sync.error ? 'error' : waiting ? 'unsynced' : 'synced';
    $('syncDot').dataset.state = state;
    const text = {
      off: waiting ? `No token. ${plural(waiting, 'change')} saved in this browser only.` : 'No token. Answers stay in this browser.',
      busy: 'Syncing…', error: S.sync.error, unsynced: `${plural(waiting, 'change')} waiting to sync`, synced: S.sync.at ? `Synced to GitHub · ${time(S.sync.at)}` : 'Connected. Everything is synced.'
    }[state];
    $('syncStatus').textContent = text;
    $('openSync').setAttribute('aria-label', `GitHub Sync settings. ${text}`);
    $('syncNow').disabled = S.sync.busy;
    $('syncNow').textContent = S.sync.busy ? 'Syncing…' : waiting && token ? `Sync Now (${waiting})` : 'Sync Now';
    $('testToken').disabled = $('clearToken').disabled = false;
    $('clearToken').disabled = !token;
    $('token').placeholder = token ? 'Saved. Paste a new one to replace it' : 'github_pat_…';
  }

  /* ---------- Lightbox ---------- */
  const lightbox = (() => {
    let images = [], at = 0, actual = false, drag = null, moved = false, touch = null, opener = null;
    const box = () => $('lightbox'), stage = () => $('lbStage'), img = () => $('lbImg');
    function fit() {
      const { naturalWidth: w, naturalHeight: h } = img();
      if (!w) return;
      // Fit leaves room to tap outside: side gutters for the arrows on PC, the bottom strip on phones.
      const [gutterX, gutterY] = wide.matches ? [176, 32] : [0, 84];
      const scale = actual ? 1 : Math.min((stage().clientWidth - gutterX) / w, (stage().clientHeight - gutterY) / h);
      img().style.width = `${Math.floor(w * scale)}px`;
      img().style.height = `${Math.floor(h * scale)}px`;
      img().classList.toggle('pixels', Boolean(images[at].pixelArt) && scale >= 1);
      stage().classList.toggle('actual', actual);
      $('lbZoom').textContent = actual ? 'Fit to Screen' : '100% Zoom';
    }
    function zoom(to, x = 0.5, y = 0.5) {
      actual = to;
      fit();
      stage().scrollTo((stage().scrollWidth - stage().clientWidth) * x, (stage().scrollHeight - stage().clientHeight) * y);
    }
    function show(i) {
      at = (i + images.length) % images.length;
      actual = false;
      const image = images[at];
      const node = img();
      node.style.animation = 'none'; void node.offsetWidth; node.style.animation = '';
      node.style.width = node.style.height = '';
      node.alt = image.alt || image.caption;
      node.src = image.src;
      $('lbCount').textContent = `${at + 1} / ${images.length}`;
      $('lbCaption').textContent = image.caption;
      $('lbPrev').hidden = $('lbNext').hidden = images.length < 2;
      if (node.complete) fit();
    }
    function init() {
      img().addEventListener('load', fit);
      addEventListener('resize', () => box().open && fit());
      $('lbPrev').onclick = () => show(at - 1);
      $('lbNext').onclick = () => show(at + 1);
      $('lbClose').onclick = () => box().close();
      $('lbZoom').onclick = () => zoom(!actual);
      box().addEventListener('close', () => { img().removeAttribute('src'); opener?.focus?.({ preventScroll: true }); });
      box().addEventListener('keydown', e => {
        if (e.key === 'ArrowLeft') { e.preventDefault(); show(at - 1); }
        if (e.key === 'ArrowRight') { e.preventDefault(); show(at + 1); }
      });
      stage().addEventListener('click', e => {
        if (moved) { moved = false; return; }
        if (e.target !== img()) { box().close(); return; }
        const r = img().getBoundingClientRect();
        zoom(!actual, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
      });
      // Mouse drags pan at 100%. Touch already scrolls natively.
      stage().addEventListener('pointerdown', e => { moved = false; if (actual && e.pointerType === 'mouse' && e.button === 0) drag = { x: e.clientX, y: e.clientY, l: stage().scrollLeft, t: stage().scrollTop }; });
      addEventListener('pointermove', e => {
        if (!drag) return;
        if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 4) { moved = true; stage().classList.add('dragging'); }
        stage().scrollTo(drag.l - (e.clientX - drag.x), drag.t - (e.clientY - drag.y));
      });
      addEventListener('pointerup', () => { drag = null; stage().classList.remove('dragging'); });
      stage().addEventListener('touchstart', e => { touch = e.touches.length === 1 && !actual ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null; }, { passive: true });
      stage().addEventListener('touchend', e => {
        if (!touch) return;
        const dx = e.changedTouches[0].clientX - touch.x;
        const dy = e.changedTouches[0].clientY - touch.y;
        touch = null;
        if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.5 && images.length > 1) { moved = true; show(at + (dx < 0 ? 1 : -1)); setTimeout(() => { moved = false; }, 350); }
      }, { passive: true });
    }
    return { init, open(c, i) { opener = document.activeElement; images = c.images; box().showModal(); show(i); } };
  })();

  /* ---------- Loading ---------- */
  async function getJSON(path) {
    const res = await fetch(`${path}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`${path} (${res.status})`);
    return res.json();
  }
  /** GitHub Pages can lag a minute behind a commit, so with a token the freshest answers come from the API. */
  async function pull() {
    const before = JSON.stringify(S.local);
    let changed = [];
    try { changed = adopt(await getJSON(FILE)); } catch { /* offline or missing: what is saved here still works */ }
    if (store.get(KEY.token) && !S.sync.busy) {
      try { changed = [...changed, ...adopt((await readRemote()).data)]; S.sync.error = ''; } catch (error) { S.sync.error = error.message; }
    }
    if (JSON.stringify(S.local) !== before) writeLocal();
    return changed;
  }
  async function load() {
    $('cards').replaceChildren(...[1, 2, 3, 4].map(() => el('li', { class: 'skeleton' })));
    try {
      S.reviews = await getJSON('data/reviews.json');
    } catch {
      const failed = () => el('div', { class: 'state' }, el('h2', {}, 'The reviews didn’t load'), el('p', {}, location.protocol === 'file:' ? 'Open this through a web server, not as a file.' : 'Check your connection and try again. Your saved answers are safe.'), el('button', { type: 'button', class: 'btn', onclick: load }, 'Try Again'));
      $('cards').replaceChildren(el('li', {}, failed()));
      $('detail').replaceChildren(failed());
      return;
    }
    S.projects = S.reviews.projects;
    S.cards = S.reviews.cards.map(c => ({ images: [], sections: [], questions: [], ...c }));
    readLocal();
    await pull();
    S.loadedAt = Date.now();
    const wanted = decodeURIComponent(location.hash.slice(1));
    if (card(wanted)) {
      if (tabOf(wanted) !== S.filter) S.filter = 'all';
      openCard(wanted, { focus: false });
    } else {
      renderQueue();
      if (wide.matches) { if (!queue().length) { S.filter = 'all'; renderQueue(); } selectFirst(); }
    }
  }
  /** Phones keep tabs alive for days, so check again whenever the page comes back into view. */
  async function recheck() {
    if (document.hidden || !S.cards.length || Date.now() - S.loadedAt < 60000) return;
    S.loadedAt = Date.now();
    const changed = await pull();
    refresh();
    if (changed.length) toast(`${plural(changed.length, 'card')} updated from your other device.`);
    try {
      const latest = await getJSON('data/reviews.json');
      if (latest.updatedAt !== S.reviews.updatedAt) toast('New review cards are in.', { action: 'Reload', run: () => location.reload(), hold: 12000 });
    } catch { /* offline: the next visit checks again */ }
  }

  /* ---------- Start ---------- */
  document.addEventListener('DOMContentLoaded', () => {
    const themeButton = () => {
      const light = document.documentElement.dataset.theme === 'light';
      $('themeToggle').replaceChildren(icon(light ? 'i-moon' : 'i-sun'));
      $('themeToggle').setAttribute('aria-label', light ? 'Switch to dark mode' : 'Switch to light mode');
    };
    setTheme(document.documentElement.dataset.theme);
    themeButton();
    lightbox.init();
    $('themeToggle').onclick = () => { const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'; setTheme(next); store.set(KEY.theme, next); themeButton(); };
    $('copyPack').onclick = copyPack;
    $('search').oninput = e => { S.search = e.target.value.trim().toLowerCase(); S.pinned = null; renderQueue(); };

    $('openSync').onclick = () => { tokenResult(''); renderSyncState(); $('syncDrawer').showModal(); };
    $('syncNow').onclick = () => sync({ manual: true });
    $('testToken').onclick = testToken;
    $('tokenForm').onsubmit = async e => {
      e.preventDefault();
      const token = $('token').value.trim();
      if (!token) { tokenResult('Paste a token first.', 'bad'); return; }
      if (!store.set(KEY.token, token)) { tokenResult('This browser won’t let the page save it. Turn off private browsing and try again.', 'bad'); return; }
      const ok = await testToken();
      $('token').value = '';
      S.sync.error = ok ? '' : $('tokenResult').textContent;
      if (ok) await pull();
      refresh();
    };
    $('clearToken').onclick = () => { store.drop(KEY.token); $('token').value = ''; S.sync.error = ''; S.sync.at = null; tokenResult('Token removed from this browser.', 'good'); refresh(); };
    for (const dialog of document.querySelectorAll('dialog')) {
      dialog.addEventListener('close', () => document.body.append($('toasts')));
      if (dialog.id !== 'lightbox') dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
      dialog.querySelector('[data-close]')?.addEventListener('click', () => dialog.close());
    }

    document.addEventListener('keydown', e => {
      if (e.metaKey || e.ctrlKey || e.altKey || document.querySelector('dialog[open]') || e.target.closest?.('input, textarea, select, [contenteditable]')) return;
      const key = e.key.toLowerCase();
      if (key === 'j' || key === 'k') { e.preventDefault(); step(key === 'j' ? 1 : -1); }
    });
    addEventListener('popstate', () => { document.querySelectorAll('dialog[open]').forEach(d => d.close()); const id = decodeURIComponent(location.hash.slice(1)); if (card(id)) openCard(id); else if (!wide.matches) showQueue(); });
    wide.addEventListener('change', () => { if (wide.matches && S.cards.length && !S.id) selectFirst(); });
    // Two tabs open on the same device share one saved copy.
    addEventListener('storage', e => { if (e.key === KEY.responses && S.cards.length) { readLocal(); refresh(); } });
    document.addEventListener('visibilitychange', recheck);
    load();
  });
})();
