// ==UserScript==
// @name         Block Builder Edit Toolkit
// @namespace    rcpi-block-builder
// @description  Alt+right-click toolkit for the RCPI block builder: Tools/Add/Edit tabs with click-to-place markers, tables, wrap+columns, convert, item-ops, row colour/align, icon swap, image figure/decorative/transcript/search, fix/repair, outline, saved replacement rules, citation linking, strip formatting, Alt-hint overlay, leader-key shortcuts, new-page filename slugify, backend filename display, Manage Files launcher + popup locator. Left dock. Alt-text copilot link.
// @match        https://brightspace.rcpi.ie/d2l/le/lessons/*/edit/*
// @match        https://brightspace.rcpi.ie/d2l/lms/content/*/edit/*
// @match        https://brightspace.rcpi.ie/d2l/lp/manageFiles/*
// @version      10.4.5
// @require      https://raw.githubusercontent.com/stevenpillayRCPI/TamperMonkey/refs/heads/main/rcpi-shared-core.js
// @updateURL    https://raw.githubusercontent.com/stevenpillayRCPI/TamperMonkey/refs/heads/main/edit-toolkit.user.js
// @downloadURL  https://raw.githubusercontent.com/stevenpillayRCPI/TamperMonkey/refs/heads/main/edit-toolkit.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      api.crossref.org
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // Shared detection/UI library (rcpi-shared-core.js via @require). This
  // toolkit is the only one of the two allowed to WRITE — every write below
  // still goes through tinyWrite; S is only ever used for detection/lookup.
  const S = (typeof unsafeWindow !== 'undefined' && unsafeWindow.RCPIShared) ? unsafeWindow.RCPIShared : window.RCPIShared;
  if (!S) console.error('[Edit Toolkit] RCPIShared not loaded — check @require. New Outline/Replace/Citations panels will be unavailable.');

  // ─── MANAGE FILES POPUP — early exit ───────────────────────────────────
  // Folded in from the standalone "D2L Manage Files Locator" script (see
  // runManageFilesLocator() near the bottom of this file) so everything
  // ships as one script instead of three. The Manage Files popup is a
  // completely different D2L tool with no TinyMCE/editor present, so none
  // of the block-builder code below applies there — this branch runs the
  // locator alone and returns before touching anything else.
  if (/\/d2l\/lp\/manageFiles\//i.test(location.pathname)) {
    runManageFilesLocator();
    return;
  }

  // These two are independent of TinyMCE/the block builder (they operate on
  // D2L's own title field and Save button, and on a background fetch
  // intercept), so they run immediately rather than waiting behind
  // waitForTinyMCE(init) below — on a brand-new page in particular, we want
  // the fetch intercept installed well before anyone can click Save.
  // Folded in from "New Page Unique Names" and "Edit Page Filename & Manage
  // Files" respectively; each is fully self-contained (own local helpers,
  // no shared state with the block-builder code) and no-ops when it
  // doesn't apply — see isNewPage() / isNewPageContext() inside each.
  initNewPageUniqueNames();
  initFilenameDisplayAndManageFiles();

  // ─── CONFIG ────────────────────────────────────────────────────────────────
  const BB_ORIGIN = '*'; // tighten to your block builder origin if known
  // Org Copilot agent — clicking the menu item copies the image to the
  // clipboard then opens this in a new tab. No URL-based prompt prefill is
  // used (Microsoft locked that down after the Reprompt disclosure), so you
  // paste the image and type your own prompt once the tab opens.
  const COPILOT_AGENT_URL = 'https://m365.cloud.microsoft/chat/?titleId=T_6347c6bd-ff19-7352-8a7a-2537a0566213';
  const HISTORY_MAX = 6;
  const AUDIT_DEBOUNCE_MS = 800;

  // ─── MASTER TOGGLES ─────────────────────────────────────────────────────────
  // Flip these without touching the rest of the code.
  // Small helpers to read persisted booleans (GM storage). Fall back to the
  // given default when unset or when GM storage is unavailable.
  function gmBool(key, dflt) {
    try { const v = GM_getValue(key, null); if (v === '1') return true; if (v === '0') return false; } catch {}
    return dflt;
  }

  const CONFIG = {
    // Direct-write is always on now: every editor write goes through
    // tinymce.activeEditor (one click, no paste), falling back to clipboard only
    // if the editor API is genuinely unreachable. (Previously a footer toggle.)
    USE_TINYMCE_API: true,

    // Verbose console logging ([BB]-prefixed). Code-level switch — flip to true
    // here when debugging. No longer surfaced in the panel.
    DEBUG: false,

    // Suppress TinyMCE's native right-click menu when our handler claims the
    // event. If you ever want D2L's menu back, set false.
    SUPPRESS_NATIVE_MENU: true,
  };

  function dbg(...args) { if (CONFIG.DEBUG) console.log('[BB]', ...args); }

  // ─── DIRECT-WRITE HELPER (TinyMCE API) ──────────────────────────────────────
  // Central place for all editor writes. Returns true on success, false if the
  // editor API is unavailable (caller then does the paste/clipboard fallback).
  // Every write flags the editor dirty + fires input so D2L's Save activates.
  // `opts.ungated` is retained for call-site clarity but no longer changes
  // behaviour, since direct-write is always attempted.
  function tinyWrite(mutateFn, label, opts) {
    const ed = getTinyEditor();
    if (!ed) {
      dbg('tinyWrite failed (no activeEditor):', label);
      return false;
    }
    try {
      const body = ed.getBody();
      if (!body) { dbg('tinyWrite failed (no body):', label); return false; }
      mutateFn(ed, body);
      ed.setDirty(true);
      ed.dispatch('input');
      dbg('tinyWrite OK:', label);
      return true;
    } catch (err) {
      dbg('tinyWrite threw:', label, err);
      return false;
    }
  }

  // Walk up from `node` to find the direct child of `container` that contains
  // it (e.g. the top-level block inside a row's .editable-row-content). Shared
  // by splitRowAt and the row menu's "insert component at clicked block".
  function directChildOf(container, node) {
    let el = node;
    while (el && el.parentElement && el.parentElement !== container) el = el.parentElement;
    return (el && el.parentElement === container) ? el : null;
  }

  // ─── SAVE & NEXT (TOC-based navigation) ─────────────────────────────────────
  // Walks the LE content API (root + module structure, recursively) to build a
  // flat pre-order list matching Lessons TOC display order, finds the current
  // topic in it, and jumps straight to the next item's edit URL — skipping the
  // save → exit to view → click next → re-enter edit loop.
  //
  // Every /content/modules/{id}/structure/ fetch returns its direct children
  // already fully resolved — topics carry TopicType + Url inline, so no extra
  // per-topic fetch is needed (confirmed via devtools). Container edit URLs use
  // loadUnit for depth 0, loadActivity/lesson for depth 1, loadActivity/folder
  // for depth 2+ (confirmed folder-in-folder still uses "folder").
  function initSaveAndNext() {
    const _fetch = window.fetch.bind(window);
    const TOC_CACHE_KEY = 'bb-toc-cache-v1';
    const TOC_CACHE_TTL_MS = 5 * 60 * 1000;

    function getOu() {
      const m = location.pathname.match(/\/lessons\/(\d+)\//);
      return m ? m[1] : null;
    }

    function currentTopicId() {
      const m = location.pathname.match(/\/loadActivity\/(?:file|lesson|folder)\/(\d+)/);
      if (m) return m[1];
      const u = location.pathname.match(/\/loadUnit\/(\d+)/);
      return u ? u[1] : null;
    }

    async function getJson(url) {
      const res = await _fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return res.json();
    }

    // Module structure fetches run in parallel (capped) but the result is still
    // assembled in strict pre-order, identical to the old one-at-a-time walk.
    async function buildToc(ou) {
      const ver = 'unstable';
      const MAX_PARALLEL = 6;
      let active = 0;
      const waiters = [];
      async function limitedGet(url) {
        while (active >= MAX_PARALLEL) await new Promise(r => waiters.push(r));
        active++;
        try { return await getJson(url); }
        finally { active--; const w = waiters.shift(); if (w) w(); }
      }
      async function walk(items, depth) {
        const parts = await Promise.all(items.map(async item => {
          if (item.Type === 1) {
            return [{ id: item.Id, kind: 'topic', topicType: item.TopicType ?? null, parentModuleId: item.ParentModuleId ?? null }];
          }
          if (item.Type === 0) {
            const kids = await limitedGet(`/d2l/api/le/${ver}/${ou}/content/modules/${item.Id}/structure/`);
            return [
              { id: item.Id, kind: 'container', depth, parentModuleId: item.ParentModuleId ?? null },
              ...(await walk(kids, depth + 1))
            ];
          }
          return [];
        }));
        return parts.flat();
      }
      const root = await limitedGet(`/d2l/api/le/${ver}/${ou}/content/root/`);
      return walk(root, 0);
    }

    // One shared in-flight request per course, so a Save & Next click during the
    // prefetch waits on it instead of starting a second walk.
    let tocInFlight = null; // { ou, p }
    async function getToc(ou) {
      try {
        const cached = JSON.parse(GM_getValue(TOC_CACHE_KEY, 'null'));
        if (cached && cached.ou === ou && (Date.now() - cached.ts) < TOC_CACHE_TTL_MS) return cached.list;
      } catch {}
      if (tocInFlight && tocInFlight.ou === ou) return tocInFlight.p;
      const p = buildToc(ou).then(list => {
        try { GM_setValue(TOC_CACHE_KEY, JSON.stringify({ ou, ts: Date.now(), list })); } catch {}
        return list;
      }).finally(() => { tocInFlight = null; });
      tocInFlight = { ou, p };
      return p;
    }

    function buildUrl(lessonsId, node) {
      if (node.kind === 'topic') {
        // Anything other than a file topic (quiz, discussion, etc.) uses an
        // opaque activity token for its edit URL — can't be constructed, so
        // land on its view page instead.
        if (node.topicType !== 1) return `https://brightspace.rcpi.ie/d2l/le/lessons/${lessonsId}/topics/${node.id}`;
        return `https://brightspace.rcpi.ie/d2l/le/lessons/${lessonsId}/edit/${node.parentModuleId}/loadActivity/file/${node.id}?isNew=false`;
      }
      if (node.depth === 0) return `https://brightspace.rcpi.ie/d2l/le/lessons/${lessonsId}/edit/loadUnit/${node.id}`;
      const kindSeg = node.depth === 1 ? 'lesson' : 'folder';
      return `https://brightspace.rcpi.ie/d2l/le/lessons/${lessonsId}/edit/${node.parentModuleId}/loadActivity/${kindSeg}/${node.id}?isNew=false`;
    }

    function findSaveButton() {
      // The buttons host can sit inside another component's shadow root on
      // existing (non-new) pages — a plain querySelector can't pierce that,
      // so search recursively through every shadow root.
      function deepQuery(root, selector) {
        const hit = root.querySelector(selector);
        if (hit) return hit;
        for (const el of root.querySelectorAll('*')) {
          if (el.shadowRoot) {
            const r = deepQuery(el.shadowRoot, selector);
            if (r) return r;
          }
        }
        return null;
      }
      const buttonsHost = deepQuery(document, 'd2l-activity-editor-buttons');
      const buttons = buttonsHost?.shadowRoot?.querySelectorAll('d2l-button');
      if (!buttons) return null;
      for (const btn of buttons) {
        if (btn.textContent?.trim().toLowerCase() === 'save') return btn;
      }
      return null;
    }

    async function saveAndNext(btn) {
      const ou = getOu();
      const topicId = currentTopicId();
      if (!ou || !topicId) { toast('Could not identify this page', 'error'); return; }

      const origLabel = btn.textContent;
      const reset = () => { btn.disabled = false; btn.textContent = origLabel; };
      btn.disabled = true;
      btn.textContent = '⏳ Loading TOC…';

      let toc;
      try {
        toc = await getToc(ou);
      } catch (e) {
        dbg('Save & Next: TOC fetch failed', e);
        toast('Could not load course structure', 'error');
        reset();
        return;
      }

      const idx = toc.findIndex(n => String(n.id) === String(topicId));
      if (idx === -1) { toast('Current page not found in course structure', 'warn'); reset(); return; }
      if (idx === toc.length - 1) { toast('Already on the last item', 'warn'); reset(); return; }
      const nextUrl = buildUrl(ou, toc[idx + 1]);

      const saveBtn = findSaveButton();
      if (!saveBtn) { toast('Save button not found', 'error'); reset(); return; }
      btn.textContent = '⏳ Saving…';
      const done = watchSave();
      saveBtn.click();
      const res = await done;
      if (!res.ok) {
        toast(res.reason, 'error');
        reset();
        return;
      }

      location.href = nextUrl;
    }

    // Completion signal: track non-GET requests (page fetch + XHR) made after the
    // Save click. Save is done once at least one write has started, every write
    // has finished OK, and nothing new has started for QUIET_MS.
    const pw = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
    const tracker = { pending: 0, started: 0, failed: 0, lastEnd: 0, on: false };
    const isWrite = m => !/^(GET|HEAD|OPTIONS)$/i.test(m || 'GET');
    function begin() { if (!tracker.on) return false; tracker.pending++; tracker.started++; return true; }
    function end(ok) { tracker.pending--; if (!ok) tracker.failed++; tracker.lastEnd = Date.now(); }
    try {
      const pf = pw.fetch;
      pw.fetch = function (input, init) {
        const method = (init && init.method) || (input && input.method) || 'GET';
        if (!isWrite(method) || !begin()) return pf.apply(this, arguments);
        return pf.apply(this, arguments).then(
          r => { end(r.ok); return r; },
          e => { end(false); throw e; }
        );
      };
      const px = pw.XMLHttpRequest.prototype;
      const po = px.open, ps = px.send;
      px.open = function (m) { this.__bbWrite = isWrite(m); return po.apply(this, arguments); };
      px.send = function () {
        if (this.__bbWrite && begin()) {
          this.addEventListener('loadend', () => end(this.status >= 200 && this.status < 400));
        }
        return ps.apply(this, arguments);
      };
    } catch (e) { dbg('Save & Next: request tracking unavailable', e); }

    function watchSave() {
      const QUIET_MS = 700, NO_REQUEST_MS = 8000, TIMEOUT_MS = 60000;
      Object.assign(tracker, { pending: 0, started: 0, failed: 0, lastEnd: 0, on: true });
      const t0 = Date.now();
      return new Promise(resolve => {
        const iv = setInterval(() => {
          const now = Date.now();
          const finish = r => { clearInterval(iv); tracker.on = false; resolve(r); };
          if (tracker.failed) return finish({ ok: false, reason: 'Save failed, not moving on' });
          if (tracker.started && !tracker.pending && now - tracker.lastEnd >= QUIET_MS) return finish({ ok: true });
          if (!tracker.started && now - t0 > NO_REQUEST_MS) return finish({ ok: false, reason: 'No save detected after 8s, not moving on' });
          if (now - t0 > TIMEOUT_MS) return finish({ ok: false, reason: 'Save still running after 60s, not moving on. Check it saved, then go next manually' });
        }, 150);
      });
    }

    // Prefetch the TOC on every edit page load (no-op while the cache is fresh)
    // so the first Save & Next click in a course is instant.
    const ouNow = getOu();
    if (ouNow) setTimeout(() => getToc(ouNow).catch(e => dbg('TOC prefetch failed', e)), 1000);

    return { saveAndNext };
  }

  const SaveNext = initSaveAndNext();

  // ─── STATE ─────────────────────────────────────────────────────────────────
  let tinyDoc = null;       // TinyMCE iframe document
  let tinyWin = null;       // TinyMCE iframe window
  let tinyFrame = null;     // the iframe element itself
  let overlayEl = null;     // the floating + overlay div
  let iconPickTarget = null; // { iEl, context } for icon-swap modal
  let auditTimer = null;
  let clipHistory = [];     // [{label, html, ts}]

  // ─── GROUND-TRUTH TEMPLATES ─────────────────────────────────────────────────
  // Exact structures captured from the live block-builder output (DevTools dump),
  // cleaned of TinyMCE's bogus <br> padding and data-mce-* attributes. These are
  // FALLBACKS: when an action can clone a matching live component it does (so it
  // always matches whatever is actually on the page); only when nothing suitable
  // exists on the page do we fall back to these. {TXT} / {HTML} are substitution
  // points; uid-N marks where fresh ids are injected.
  const TPL = {
    // Empty row wrapper. The block builder uses <br> in the guards for caret
    // landing; we include them so the inserted row behaves identically.
    rowOpen: cls => `<div class="row${cls ? ' ' + cls : ''} wysiwyg-mode" contenteditable="false"><div class="deletion-guard" contenteditable="true"><br></div><div class="editable-row-content wysiwyg-mode" contenteditable="true">`,
    rowClose: `</div><div class="deletion-guard" contenteditable="true"><br></div></div>`,

    // Wrap a finished inner block in the standard row wrapper.
    wrapRow(innerHTML, cls) { return this.rowOpen(cls) + innerHTML + this.rowClose; },

    // Card (white / primary / secondary). Note the contenteditable="false"
    // wrapper div then col-12 then the card — matches the live dump exactly.
    card: (variant, txt) => `<div contenteditable="false"><div class="col-12"><div class="card card-${variant}" contenteditable="false"><div class="card-body"><div contenteditable="true"><h3 class="card-title">Title</h3><p class="card-text">${txt}</p></div></div></div></div></div>`,

    // Icon card (icon-left only — the only variant the builder produces).
    iconCard: (txt, variant = 'white') => `<div contenteditable="false"><div class="col-12"><div class="card card-${variant} card-with-icon" contenteditable="false"><div class="card-body d-flex"><div class="icon-column"><i class="bi bi-star-fill" style="color: var(--bs-tertiary-dark);"></i></div><div class="content-column"><div contenteditable="true"><h3 class="card-title">Title</h3><p class="card-text">${txt}</p></div></div></div></div></div></div>`,

    // Two-column image+text and text+image (image uses col-md-6).
    colImageText: txt => `<div contenteditable="false"><div class="image-column"><div class="col-12 col-md-6"><div class="figure-wrapper"><figure class="wysiwyg-mode"><div class="image-container" style="position: relative;" contenteditable="false"><div contenteditable="true"><img src="https://placehold.co/1920x1080/EEE/31343C" alt="REQUIRED" class="img-fluid"></div></div><figcaption contenteditable="false"><span contenteditable="true">Caption </span></figcaption></figure></div></div><div class="col-12 col-md-6" contenteditable="false"><div contenteditable="true"><p>${txt}</p></div></div></div></div>`,
    colTextImage: txt => `<div contenteditable="false"><div class="image-column"><div class="col-12 col-md-6" contenteditable="false"><div contenteditable="true"><p>${txt}</p></div></div><div class="col-12 col-md-6"><div class="figure-wrapper"><figure class="wysiwyg-mode"><div class="image-container" style="position: relative;" contenteditable="false"><div contenteditable="true"><img src="https://placehold.co/1920x1080/EEE/31343C" alt="REQUIRED" class="img-fluid"></div></div><figcaption contenteditable="false"><span contenteditable="true">Caption </span></figcaption></figure></div></div></div></div>`,

    // Two-column icon+text and text+icon (icon uses col-sm-6 + icon-container).
    colIconText: txt => `<div contenteditable="false"><div class="image-column"><div class="col-12 col-sm-6"><div class="icon-container" contenteditable="false" style="white-space: nowrap;"><div class="d-flex justify-content-center align-items-center h-100"><i class="bi bi-info icon-xl" aria-hidden="true"></i></div></div></div><div class="col-12 col-sm-6" contenteditable="false"><div contenteditable="true"><p>${txt}</p></div></div></div></div>`,
    colTextIcon: txt => `<div contenteditable="false"><div class="image-column"><div class="col-12 col-sm-6" contenteditable="false"><div contenteditable="true"><p>${txt}</p></div></div><div class="col-12 col-sm-6 icon-container" contenteditable="false" style="white-space: nowrap;"><div class="d-flex justify-content-center align-items-center h-100"><i class="bi bi-info icon-xl" aria-hidden="true"></i></div></div></div></div>`,

    // Accordion (plain). Header is a DIV with the h3 nested inside it.
    accordion(id, itemsHTML) {
      return `<div class="col-12"><div class="d-flex justify-content-end" contenteditable="false"><button class="btn btn-secondary mb-3 accordion-toggle-button" data-accordion-id="${id}">Open All</button></div><div class="accordion" id="${id}">${itemsHTML}</div></div>`;
    },
    accordionItem(id, i, heading, bodyHTML) {
      return `<div class="accordion-item"><div class="accordion-header" role="heading" aria-level="3" id="${id}-header-${i}"><div class="deletion-guard" contenteditable="true"><br></div><h3><button class="accordion-button collapsed" type="button" data-bs-toggle="collapse" data-bs-target="#${id}-collapse-${i}" aria-expanded="true" aria-controls="${id}-collapse-${i}" contenteditable="false"> <span contenteditable="true">${heading}</span> </button></h3></div><div id="${id}-collapse-${i}" class="accordion-collapse collapse show" aria-labelledby="${id}-header-${i}"><div class="deletion-guard" contenteditable="true"><br></div><div class="accordion-body"><div contenteditable="false"><div contenteditable="true">${bodyHTML}</div></div></div></div></div>`;
    },

    // Transcript accordion: a single-item accordion for an image's long
    // description / text transcript. NO "Open All" button, and the class
    // "transcript" is added alongside "accordion" on the same div. Lives in its
    // own row so it can be deleted independently of the image.
    transcriptAccordion(id, heading, bodyHTML) {
      const item = this.accordionItem(id, 0, heading || 'Image description', bodyHTML || '<p>Describe the image / transcribe its text here.</p>');
      return `<div class="col-12"><div class="accordion transcript" id="${id}">${item}</div></div>`;
    },

    // Horizontal tabs. Nav <ul> carries the classes; content in a separate div.
    horizontalTabs(id, navHTML, panesHTML) {
      return `<div class="col-12"><ul class="nav nav-tabs nav-fill horizontal-tabs wysiwyg-mode" id="${id}-nav" role="tablist" contenteditable="false">${navHTML}</ul><div class="tab-content border border-1 p-3 wysiwyg-mode" id="${id}-content" contenteditable="false">${panesHTML}</div></div>`;
    },
    hTabNav(id, i, heading, active) {
      return `<li class="nav-item" role="presentation"><span class="deletion-guard" contenteditable="true"></span> <button class="nav-link${active ? ' active' : ' '}" id="${id}-tab-${i}" data-bs-toggle="tab" data-bs-target="#${id}-content-${i}" role="tab" aria-controls="${id}-content-${i}" aria-selected="${active ? 'true' : 'false'}" type="button" contenteditable="false"><span class="deletion-guard" contenteditable="true">&nbsp;</span><span contenteditable="true">${heading}</span><span class="deletion-guard" contenteditable="true">&nbsp;</span></button><span class="deletion-guard" contenteditable="true"></span></li>`;
    },
    hTabPane(id, i, bodyHTML, active) {
      return `<div class="tab-pane${active ? ' active' : ' '}" id="${id}-content-${i}" role="tabpanel" aria-labelledby="${id}-tab-${i}"><div contenteditable="true">${bodyHTML}</div></div>`;
    },

    // Flip cards. The COLUMN class depends on the total card count (the block
    // builder rebalances: 2 -> col-12 col-sm-6; 3 -> col-12 col-md-4;
    // 4+ -> col-12 col-sm-6 col-lg-3). Pass the column class in.
    flipCards(cardsHTML) {
      return `<div class="flip-cards" contenteditable="false">${cardsHTML}</div>`;
    },
    flipCard(i, front, backHeading, backBody, colClass) {
      return `<div class="${colClass || 'col-12 col-sm-6'}"><div class="flip-card-container"><div class="flip-card mx-auto my-3 show" aria-labelledby="flip-card-title-${i}"><div class="flip-card-inner" aria-label="Flip card" tabindex="0"><div class="flip-card-front"><div class="flip-card-front-content"><div contenteditable="true"><h3 id="flip-card-title-${i}">${front}</h3></div></div></div><div class="flip-card-back"><div class="flip-card-back-content"><div class="flip-card-header-primary"><div contenteditable="true"><h3>${backHeading}</h3></div></div><div class="flip-card-back-body"><div contenteditable="true"><p>${backBody}</p></div></div></div></div></div></div></div></div>`;
    },

    // PDF embed. .pdf-container carries the aspect-ratio (modern CSS), the embed
    // points at the PDF (with #toolbar=0 by default). Lives in a col-12.
    // (Note: loading="lazy" isn't honoured on <embed>, so it's not set here;
    // it IS set on YouTube <iframe>s where it works.)
    pdfEmbed(src, ratioCss) {
      return `<div class="col-12"><div class="pdf-container" style="aspect-ratio: ${ratioCss};"><embed src="${src}" type="application/pdf" width="100%" height="100%"></div></div>`;
    },
  };

  // Aspect-ratio presets for PDF embeds. value = CSS aspect-ratio (width / height).
  // A4 portrait is 1 : √2 ≈ 1 : 1.414; landscape is the inverse.
  const PDF_RATIOS = [
    { label: 'A4 portrait (1 : 1.414)',  css: '1 / 1.414', default: true },
    { label: 'A4 landscape (1.414 : 1)', css: '1.414 / 1' },
    { label: '4 : 3',                    css: '4 / 3' },
    { label: '16 : 9',                   css: '16 / 9' },
    { label: 'Custom…',                  css: null },
  ];


  // The column class the block builder applies to each flip card given the TOTAL
  // number of cards. Matches the builder's responsive breakpoints.
  function flipColClass(count) {
    if (count <= 2) return 'col-12 col-sm-6';
    if (count === 3) return 'col-12 col-md-4';
    return 'col-12 col-sm-6 col-lg-3'; // 4 or more
  }

  // Re-apply the correct column class to every flip card in a .flip-cards
  // container, based on how many there are. Call after adding/removing a card.
  function rebalanceFlipCards(flipCardsEl) {
    const cols = flipCardsEl.querySelectorAll(':scope > [class*="col-"]');
    const cls = flipColClass(cols.length);
    cols.forEach(col => { col.className = cls; });
  }

  // ─── BOOTSTRAP ICONS (quick set, shown first in the picker) ────────────────
  const QUICK_ICONS = [
    'star-fill','check-circle-fill','info-circle-fill','exclamation-triangle-fill',
    'lightbulb-fill','heart-fill','bookmark-fill','gear-fill','person-fill',
    'people-fill','shield-fill','rocket-takeoff-fill','mortarboard-fill','trophy-fill',
    'clock-fill','calendar-fill','envelope-fill','telephone-fill','house-fill',
    'folder-fill','file-earmark-text-fill','bar-chart-fill','pie-chart-fill',
    'graph-up-arrow','arrow-right-circle-fill','plus-circle-fill','dash-circle-fill',
    'x-circle-fill','question-circle-fill','chat-dots-fill','megaphone-fill',
    'bell-fill','flag-fill','tag-fill','lock-fill','unlock-fill','key-fill',
    'tools','wrench-adjustable','cpu-fill','hdd-fill','wifi','bluetooth',
    'camera-fill','image-fill','play-circle-fill','music-note-beamed','film',
    'globe','globe2','map-fill','geo-alt-fill','compass','hospital-fill',
    'capsule-pill','heart-pulse-fill','activity','bandaid-fill','lungs-fill'
  ];

  // Full Bootstrap Icons 1.11.3 set (matches the CSS version loaded by the picker).
  // QUICK_ICONS are shown first, the rest follow alphabetically.
  const BI_ALL_NAMES = '0-circle 0-circle-fill 0-square 0-square-fill 1-circle 1-circle-fill 1-square 1-square-fill 123 2-circle 2-circle-fill 2-square 2-square-fill 3-circle 3-circle-fill 3-square 3-square-fill 4-circle 4-circle-fill 4-square 4-square-fill 5-circle 5-circle-fill 5-square 5-square-fill 6-circle 6-circle-fill 6-square 6-square-fill 7-circle 7-circle-fill 7-square 7-square-fill 8-circle 8-circle-fill 8-square 8-square-fill 9-circle 9-circle-fill 9-square 9-square-fill activity airplane airplane-engines airplane-engines-fill airplane-fill alarm alarm-fill alexa align-bottom align-center align-end align-middle align-start align-top alipay alphabet alphabet-uppercase alt amazon amd android android2 app app-indicator apple archive archive-fill arrow-90deg-down arrow-90deg-left arrow-90deg-right arrow-90deg-up arrow-bar-down arrow-bar-left arrow-bar-right arrow-bar-up arrow-clockwise arrow-counterclockwise arrow-down arrow-down-circle arrow-down-circle-fill arrow-down-left arrow-down-left-circle arrow-down-left-circle-fill arrow-down-left-square arrow-down-left-square-fill arrow-down-right arrow-down-right-circle arrow-down-right-circle-fill arrow-down-right-square arrow-down-right-square-fill arrow-down-short arrow-down-square arrow-down-square-fill arrow-down-up arrow-left arrow-left-circle arrow-left-circle-fill arrow-left-right arrow-left-short arrow-left-square arrow-left-square-fill arrow-repeat arrow-return-left arrow-return-right arrow-right arrow-right-circle arrow-right-circle-fill arrow-right-short arrow-right-square arrow-right-square-fill arrow-through-heart arrow-through-heart-fill arrow-up arrow-up-circle arrow-up-circle-fill arrow-up-left arrow-up-left-circle arrow-up-left-circle-fill arrow-up-left-square arrow-up-left-square-fill arrow-up-right arrow-up-right-circle arrow-up-right-circle-fill arrow-up-right-square arrow-up-right-square-fill arrow-up-short arrow-up-square arrow-up-square-fill arrows arrows-angle-contract arrows-angle-expand arrows-collapse arrows-collapse-vertical arrows-expand arrows-expand-vertical arrows-fullscreen arrows-move arrows-vertical aspect-ratio aspect-ratio-fill asterisk at award award-fill back backpack backpack-fill backpack2 backpack2-fill backpack3 backpack3-fill backpack4 backpack4-fill backspace backspace-fill backspace-reverse backspace-reverse-fill badge-3d badge-3d-fill badge-4k badge-4k-fill badge-8k badge-8k-fill badge-ad badge-ad-fill badge-ar badge-ar-fill badge-cc badge-cc-fill badge-hd badge-hd-fill badge-sd badge-sd-fill badge-tm badge-tm-fill badge-vo badge-vo-fill badge-vr badge-vr-fill badge-wc badge-wc-fill bag bag-check bag-check-fill bag-dash bag-dash-fill bag-fill bag-heart bag-heart-fill bag-plus bag-plus-fill bag-x bag-x-fill balloon balloon-fill balloon-heart balloon-heart-fill ban ban-fill bandaid bandaid-fill bank bank2 bar-chart bar-chart-fill bar-chart-line bar-chart-line-fill bar-chart-steps basket basket-fill basket2 basket2-fill basket3 basket3-fill battery battery-charging battery-full battery-half behance bell bell-fill bell-slash bell-slash-fill bezier bezier2 bicycle bing binoculars binoculars-fill blockquote-left blockquote-right bluetooth body-text book book-fill book-half bookmark bookmark-check bookmark-check-fill bookmark-dash bookmark-dash-fill bookmark-fill bookmark-heart bookmark-heart-fill bookmark-plus bookmark-plus-fill bookmark-star bookmark-star-fill bookmark-x bookmark-x-fill bookmarks bookmarks-fill bookshelf boombox boombox-fill bootstrap bootstrap-fill bootstrap-reboot border border-all border-bottom border-center border-inner border-left border-middle border-outer border-right border-style border-top border-width bounding-box bounding-box-circles box box-arrow-down box-arrow-down-left box-arrow-down-right box-arrow-in-down box-arrow-in-down-left box-arrow-in-down-right box-arrow-in-left box-arrow-in-right box-arrow-in-up box-arrow-in-up-left box-arrow-in-up-right box-arrow-left box-arrow-right box-arrow-up box-arrow-up-left box-arrow-up-right box-fill box-seam box-seam-fill box2 box2-fill box2-heart box2-heart-fill boxes braces braces-asterisk bricks briefcase briefcase-fill brightness-alt-high brightness-alt-high-fill brightness-alt-low brightness-alt-low-fill brightness-high brightness-high-fill brightness-low brightness-low-fill brilliance broadcast broadcast-pin browser-chrome browser-edge browser-firefox browser-safari brush brush-fill bucket bucket-fill bug bug-fill building building-add building-check building-dash building-down building-exclamation building-fill building-fill-add building-fill-check building-fill-dash building-fill-down building-fill-exclamation building-fill-gear building-fill-lock building-fill-slash building-fill-up building-fill-x building-gear building-lock building-slash building-up building-x buildings buildings-fill bullseye bus-front bus-front-fill c-circle c-circle-fill c-square c-square-fill cake cake-fill cake2 cake2-fill calculator calculator-fill calendar calendar-check calendar-check-fill calendar-date calendar-date-fill calendar-day calendar-day-fill calendar-event calendar-event-fill calendar-fill calendar-heart calendar-heart-fill calendar-minus calendar-minus-fill calendar-month calendar-month-fill calendar-plus calendar-plus-fill calendar-range calendar-range-fill calendar-week calendar-week-fill calendar-x calendar-x-fill calendar2 calendar2-check calendar2-check-fill calendar2-date calendar2-date-fill calendar2-day calendar2-day-fill calendar2-event calendar2-event-fill calendar2-fill calendar2-heart calendar2-heart-fill calendar2-minus calendar2-minus-fill calendar2-month calendar2-month-fill calendar2-plus calendar2-plus-fill calendar2-range calendar2-range-fill calendar2-week calendar2-week-fill calendar2-x calendar2-x-fill calendar3 calendar3-event calendar3-event-fill calendar3-fill calendar3-range calendar3-range-fill calendar3-week calendar3-week-fill calendar4 calendar4-event calendar4-range calendar4-week camera camera-fill camera-reels camera-reels-fill camera-video camera-video-fill camera-video-off camera-video-off-fill camera2 capslock capslock-fill capsule capsule-pill car-front car-front-fill card-checklist card-heading card-image card-list card-text caret-down caret-down-fill caret-down-square caret-down-square-fill caret-left caret-left-fill caret-left-square caret-left-square-fill caret-right caret-right-fill caret-right-square caret-right-square-fill caret-up caret-up-fill caret-up-square caret-up-square-fill cart cart-check cart-check-fill cart-dash cart-dash-fill cart-fill cart-plus cart-plus-fill cart-x cart-x-fill cart2 cart3 cart4 cash cash-coin cash-stack cassette cassette-fill cast cc-circle cc-circle-fill cc-square cc-square-fill chat chat-dots chat-dots-fill chat-fill chat-heart chat-heart-fill chat-left chat-left-dots chat-left-dots-fill chat-left-fill chat-left-heart chat-left-heart-fill chat-left-quote chat-left-quote-fill chat-left-text chat-left-text-fill chat-quote chat-quote-fill chat-right chat-right-dots chat-right-dots-fill chat-right-fill chat-right-heart chat-right-heart-fill chat-right-quote chat-right-quote-fill chat-right-text chat-right-text-fill chat-square chat-square-dots chat-square-dots-fill chat-square-fill chat-square-heart chat-square-heart-fill chat-square-quote chat-square-quote-fill chat-square-text chat-square-text-fill chat-text chat-text-fill check check-all check-circle check-circle-fill check-lg check-square check-square-fill check2 check2-all check2-circle check2-square chevron-bar-contract chevron-bar-down chevron-bar-expand chevron-bar-left chevron-bar-right chevron-bar-up chevron-compact-down chevron-compact-left chevron-compact-right chevron-compact-up chevron-contract chevron-double-down chevron-double-left chevron-double-right chevron-double-up chevron-down chevron-expand chevron-left chevron-right chevron-up circle circle-fill circle-half circle-square clipboard clipboard-check clipboard-check-fill clipboard-data clipboard-data-fill clipboard-fill clipboard-heart clipboard-heart-fill clipboard-minus clipboard-minus-fill clipboard-plus clipboard-plus-fill clipboard-pulse clipboard-x clipboard-x-fill clipboard2 clipboard2-check clipboard2-check-fill clipboard2-data clipboard2-data-fill clipboard2-fill clipboard2-heart clipboard2-heart-fill clipboard2-minus clipboard2-minus-fill clipboard2-plus clipboard2-plus-fill clipboard2-pulse clipboard2-pulse-fill clipboard2-x clipboard2-x-fill clock clock-fill clock-history cloud cloud-arrow-down cloud-arrow-down-fill cloud-arrow-up cloud-arrow-up-fill cloud-check cloud-check-fill cloud-download cloud-download-fill cloud-drizzle cloud-drizzle-fill cloud-fill cloud-fog cloud-fog-fill cloud-fog2 cloud-fog2-fill cloud-hail cloud-hail-fill cloud-haze cloud-haze-fill cloud-haze2 cloud-haze2-fill cloud-lightning cloud-lightning-fill cloud-lightning-rain cloud-lightning-rain-fill cloud-minus cloud-minus-fill cloud-moon cloud-moon-fill cloud-plus cloud-plus-fill cloud-rain cloud-rain-fill cloud-rain-heavy cloud-rain-heavy-fill cloud-slash cloud-slash-fill cloud-sleet cloud-sleet-fill cloud-snow cloud-snow-fill cloud-sun cloud-sun-fill cloud-upload cloud-upload-fill clouds clouds-fill cloudy cloudy-fill code code-slash code-square coin collection collection-fill collection-play collection-play-fill columns columns-gap command compass compass-fill cone cone-striped controller cookie copy cpu cpu-fill credit-card credit-card-2-back credit-card-2-back-fill credit-card-2-front credit-card-2-front-fill credit-card-fill crop crosshair crosshair2 cup cup-fill cup-hot cup-hot-fill cup-straw currency-bitcoin currency-dollar currency-euro currency-exchange currency-pound currency-rupee currency-yen cursor cursor-fill cursor-text dash dash-circle dash-circle-dotted dash-circle-fill dash-lg dash-square dash-square-dotted dash-square-fill database database-add database-check database-dash database-down database-exclamation database-fill database-fill-add database-fill-check database-fill-dash database-fill-down database-fill-exclamation database-fill-gear database-fill-lock database-fill-slash database-fill-up database-fill-x database-gear database-lock database-slash database-up database-x device-hdd device-hdd-fill device-ssd device-ssd-fill diagram-2 diagram-2-fill diagram-3 diagram-3-fill diamond diamond-fill diamond-half dice-1 dice-1-fill dice-2 dice-2-fill dice-3 dice-3-fill dice-4 dice-4-fill dice-5 dice-5-fill dice-6 dice-6-fill disc disc-fill discord display display-fill displayport displayport-fill distribute-horizontal distribute-vertical door-closed door-closed-fill door-open door-open-fill dot download dpad dpad-fill dribbble dropbox droplet droplet-fill droplet-half duffle duffle-fill ear ear-fill earbuds easel easel-fill easel2 easel2-fill easel3 easel3-fill egg egg-fill egg-fried eject eject-fill emoji-angry emoji-angry-fill emoji-astonished emoji-astonished-fill emoji-dizzy emoji-dizzy-fill emoji-expressionless emoji-expressionless-fill emoji-frown emoji-frown-fill emoji-grimace emoji-grimace-fill emoji-grin emoji-grin-fill emoji-heart-eyes emoji-heart-eyes-fill emoji-kiss emoji-kiss-fill emoji-laughing emoji-laughing-fill emoji-neutral emoji-neutral-fill emoji-smile emoji-smile-fill emoji-smile-upside-down emoji-smile-upside-down-fill emoji-sunglasses emoji-sunglasses-fill emoji-surprise emoji-surprise-fill emoji-tear emoji-tear-fill emoji-wink emoji-wink-fill envelope envelope-arrow-down envelope-arrow-down-fill envelope-arrow-up envelope-arrow-up-fill envelope-at envelope-at-fill envelope-check envelope-check-fill envelope-dash envelope-dash-fill envelope-exclamation envelope-exclamation-fill envelope-fill envelope-heart envelope-heart-fill envelope-open envelope-open-fill envelope-open-heart envelope-open-heart-fill envelope-paper envelope-paper-fill envelope-paper-heart envelope-paper-heart-fill envelope-plus envelope-plus-fill envelope-slash envelope-slash-fill envelope-x envelope-x-fill eraser eraser-fill escape ethernet ev-front ev-front-fill ev-station ev-station-fill exclamation exclamation-circle exclamation-circle-fill exclamation-diamond exclamation-diamond-fill exclamation-lg exclamation-octagon exclamation-octagon-fill exclamation-square exclamation-square-fill exclamation-triangle exclamation-triangle-fill exclude explicit explicit-fill exposure eye eye-fill eye-slash eye-slash-fill eyedropper eyeglasses facebook fan fast-forward fast-forward-btn fast-forward-btn-fill fast-forward-circle fast-forward-circle-fill fast-forward-fill feather feather2 file file-arrow-down file-arrow-down-fill file-arrow-up file-arrow-up-fill file-bar-graph file-bar-graph-fill file-binary file-binary-fill file-break file-break-fill file-check file-check-fill file-code file-code-fill file-diff file-diff-fill file-earmark file-earmark-arrow-down file-earmark-arrow-down-fill file-earmark-arrow-up file-earmark-arrow-up-fill file-earmark-bar-graph file-earmark-bar-graph-fill file-earmark-binary file-earmark-binary-fill file-earmark-break file-earmark-break-fill file-earmark-check file-earmark-check-fill file-earmark-code file-earmark-code-fill file-earmark-diff file-earmark-diff-fill file-earmark-easel file-earmark-easel-fill file-earmark-excel file-earmark-excel-fill file-earmark-fill file-earmark-font file-earmark-font-fill file-earmark-image file-earmark-image-fill file-earmark-lock file-earmark-lock-fill file-earmark-lock2 file-earmark-lock2-fill file-earmark-medical file-earmark-medical-fill file-earmark-minus file-earmark-minus-fill file-earmark-music file-earmark-music-fill file-earmark-pdf file-earmark-pdf-fill file-earmark-person file-earmark-person-fill file-earmark-play file-earmark-play-fill file-earmark-plus file-earmark-plus-fill file-earmark-post file-earmark-post-fill file-earmark-ppt file-earmark-ppt-fill file-earmark-richtext file-earmark-richtext-fill file-earmark-ruled file-earmark-ruled-fill file-earmark-slides file-earmark-slides-fill file-earmark-spreadsheet file-earmark-spreadsheet-fill file-earmark-text file-earmark-text-fill file-earmark-word file-earmark-word-fill file-earmark-x file-earmark-x-fill file-earmark-zip file-earmark-zip-fill file-easel file-easel-fill file-excel file-excel-fill file-fill file-font file-font-fill file-image file-image-fill file-lock file-lock-fill file-lock2 file-lock2-fill file-medical file-medical-fill file-minus file-minus-fill file-music file-music-fill file-pdf file-pdf-fill file-person file-person-fill file-play file-play-fill file-plus file-plus-fill file-post file-post-fill file-ppt file-ppt-fill file-richtext file-richtext-fill file-ruled file-ruled-fill file-slides file-slides-fill file-spreadsheet file-spreadsheet-fill file-text file-text-fill file-word file-word-fill file-x file-x-fill file-zip file-zip-fill files files-alt filetype-aac filetype-ai filetype-bmp filetype-cs filetype-css filetype-csv filetype-doc filetype-docx filetype-exe filetype-gif filetype-heic filetype-html filetype-java filetype-jpg filetype-js filetype-json filetype-jsx filetype-key filetype-m4p filetype-md filetype-mdx filetype-mov filetype-mp3 filetype-mp4 filetype-otf filetype-pdf filetype-php filetype-png filetype-ppt filetype-pptx filetype-psd filetype-py filetype-raw filetype-rb filetype-sass filetype-scss filetype-sh filetype-sql filetype-svg filetype-tiff filetype-tsx filetype-ttf filetype-txt filetype-wav filetype-woff filetype-xls filetype-xlsx filetype-xml filetype-yml film filter filter-circle filter-circle-fill filter-left filter-right filter-square filter-square-fill fingerprint fire flag flag-fill floppy floppy-fill floppy2 floppy2-fill flower1 flower2 flower3 folder folder-check folder-fill folder-minus folder-plus folder-symlink folder-symlink-fill folder-x folder2 folder2-open fonts forward forward-fill front fuel-pump fuel-pump-diesel fuel-pump-diesel-fill fuel-pump-fill fullscreen fullscreen-exit funnel funnel-fill gear gear-fill gear-wide gear-wide-connected gem gender-ambiguous gender-female gender-male gender-neuter gender-trans geo geo-alt geo-alt-fill geo-fill gift gift-fill git github gitlab globe globe-americas globe-asia-australia globe-central-south-asia globe-europe-africa globe2 google google-play gpu-card graph-down graph-down-arrow graph-up graph-up-arrow grid grid-1x2 grid-1x2-fill grid-3x2 grid-3x2-gap grid-3x2-gap-fill grid-3x3 grid-3x3-gap grid-3x3-gap-fill grid-fill grip-horizontal grip-vertical h-circle h-circle-fill h-square h-square-fill hammer hand-index hand-index-fill hand-index-thumb hand-index-thumb-fill hand-thumbs-down hand-thumbs-down-fill hand-thumbs-up hand-thumbs-up-fill handbag handbag-fill hash hdd hdd-fill hdd-network hdd-network-fill hdd-rack hdd-rack-fill hdd-stack hdd-stack-fill hdmi hdmi-fill headphones headset headset-vr heart heart-arrow heart-fill heart-half heart-pulse heart-pulse-fill heartbreak heartbreak-fill hearts heptagon heptagon-fill heptagon-half hexagon hexagon-fill hexagon-half highlighter highlights hospital hospital-fill hourglass hourglass-bottom hourglass-split hourglass-top house house-add house-add-fill house-check house-check-fill house-dash house-dash-fill house-door house-door-fill house-down house-down-fill house-exclamation house-exclamation-fill house-fill house-gear house-gear-fill house-heart house-heart-fill house-lock house-lock-fill house-slash house-slash-fill house-up house-up-fill house-x house-x-fill houses houses-fill hr hurricane hypnotize image image-alt image-fill images inbox inbox-fill inboxes inboxes-fill incognito indent infinity info info-circle info-circle-fill info-lg info-square info-square-fill input-cursor input-cursor-text instagram intersect journal journal-album journal-arrow-down journal-arrow-up journal-bookmark journal-bookmark-fill journal-check journal-code journal-medical journal-minus journal-plus journal-richtext journal-text journal-x journals joystick justify justify-left justify-right kanban kanban-fill key key-fill keyboard keyboard-fill ladder lamp lamp-fill laptop laptop-fill layer-backward layer-forward layers layers-fill layers-half layout-sidebar layout-sidebar-inset layout-sidebar-inset-reverse layout-sidebar-reverse layout-split layout-text-sidebar layout-text-sidebar-reverse layout-text-window layout-text-window-reverse layout-three-columns layout-wtf life-preserver lightbulb lightbulb-fill lightbulb-off lightbulb-off-fill lightning lightning-charge lightning-charge-fill lightning-fill line link link-45deg linkedin list list-check list-columns list-columns-reverse list-nested list-ol list-stars list-task list-ul lock lock-fill luggage luggage-fill lungs lungs-fill magic magnet magnet-fill mailbox mailbox-flag mailbox2 mailbox2-flag map map-fill markdown markdown-fill marker-tip mask mastodon medium megaphone megaphone-fill memory menu-app menu-app-fill menu-button menu-button-fill menu-button-wide menu-button-wide-fill menu-down menu-up messenger meta mic mic-fill mic-mute mic-mute-fill microsoft microsoft-teams minecart minecart-loaded modem modem-fill moisture moon moon-fill moon-stars moon-stars-fill mortarboard mortarboard-fill motherboard motherboard-fill mouse mouse-fill mouse2 mouse2-fill mouse3 mouse3-fill music-note music-note-beamed music-note-list music-player music-player-fill newspaper nintendo-switch node-minus node-minus-fill node-plus node-plus-fill noise-reduction nut nut-fill nvidia nvme nvme-fill octagon octagon-fill octagon-half opencollective optical-audio optical-audio-fill option outlet p-circle p-circle-fill p-square p-square-fill paint-bucket palette palette-fill palette2 paperclip paragraph pass pass-fill passport passport-fill patch-check patch-check-fill patch-exclamation patch-exclamation-fill patch-minus patch-minus-fill patch-plus patch-plus-fill patch-question patch-question-fill pause pause-btn pause-btn-fill pause-circle pause-circle-fill pause-fill paypal pc pc-display pc-display-horizontal pc-horizontal pci-card pci-card-network pci-card-sound peace peace-fill pen pen-fill pencil pencil-fill pencil-square pentagon pentagon-fill pentagon-half people people-fill percent person person-add person-arms-up person-badge person-badge-fill person-bounding-box person-check person-check-fill person-circle person-dash person-dash-fill person-down person-exclamation person-fill person-fill-add person-fill-check person-fill-dash person-fill-down person-fill-exclamation person-fill-gear person-fill-lock person-fill-slash person-fill-up person-fill-x person-gear person-heart person-hearts person-lines-fill person-lock person-plus person-plus-fill person-raised-hand person-rolodex person-slash person-square person-standing person-standing-dress person-up person-vcard person-vcard-fill person-video person-video2 person-video3 person-walking person-wheelchair person-workspace person-x person-x-fill phone phone-fill phone-flip phone-landscape phone-landscape-fill phone-vibrate phone-vibrate-fill pie-chart pie-chart-fill piggy-bank piggy-bank-fill pin pin-angle pin-angle-fill pin-fill pin-map pin-map-fill pinterest pip pip-fill play play-btn play-btn-fill play-circle play-circle-fill play-fill playstation plug plug-fill plugin plus plus-circle plus-circle-dotted plus-circle-fill plus-lg plus-slash-minus plus-square plus-square-dotted plus-square-fill postage postage-fill postage-heart postage-heart-fill postcard postcard-fill postcard-heart postcard-heart-fill power prescription prescription2 printer printer-fill projector projector-fill puzzle puzzle-fill qr-code qr-code-scan question question-circle question-circle-fill question-diamond question-diamond-fill question-lg question-octagon question-octagon-fill question-square question-square-fill quora quote r-circle r-circle-fill r-square r-square-fill radar radioactive rainbow receipt receipt-cutoff reception-0 reception-1 reception-2 reception-3 reception-4 record record-btn record-btn-fill record-circle record-circle-fill record-fill record2 record2-fill recycle reddit regex repeat repeat-1 reply reply-all reply-all-fill reply-fill rewind rewind-btn rewind-btn-fill rewind-circle rewind-circle-fill rewind-fill robot rocket rocket-fill rocket-takeoff rocket-takeoff-fill router router-fill rss rss-fill rulers safe safe-fill safe2 safe2-fill save save-fill save2 save2-fill scissors scooter screwdriver sd-card sd-card-fill search search-heart search-heart-fill segmented-nav send send-arrow-down send-arrow-down-fill send-arrow-up send-arrow-up-fill send-check send-check-fill send-dash send-dash-fill send-exclamation send-exclamation-fill send-fill send-plus send-plus-fill send-slash send-slash-fill send-x send-x-fill server shadows share share-fill shield shield-check shield-exclamation shield-fill shield-fill-check shield-fill-exclamation shield-fill-minus shield-fill-plus shield-fill-x shield-lock shield-lock-fill shield-minus shield-plus shield-shaded shield-slash shield-slash-fill shield-x shift shift-fill shop shop-window shuffle sign-dead-end sign-dead-end-fill sign-do-not-enter sign-do-not-enter-fill sign-intersection sign-intersection-fill sign-intersection-side sign-intersection-side-fill sign-intersection-t sign-intersection-t-fill sign-intersection-y sign-intersection-y-fill sign-merge-left sign-merge-left-fill sign-merge-right sign-merge-right-fill sign-no-left-turn sign-no-left-turn-fill sign-no-parking sign-no-parking-fill sign-no-right-turn sign-no-right-turn-fill sign-railroad sign-railroad-fill sign-stop sign-stop-fill sign-stop-lights sign-stop-lights-fill sign-turn-left sign-turn-left-fill sign-turn-right sign-turn-right-fill sign-turn-slight-left sign-turn-slight-left-fill sign-turn-slight-right sign-turn-slight-right-fill sign-yield sign-yield-fill signal signpost signpost-2 signpost-2-fill signpost-fill signpost-split signpost-split-fill sim sim-fill sim-slash sim-slash-fill sina-weibo skip-backward skip-backward-btn skip-backward-btn-fill skip-backward-circle skip-backward-circle-fill skip-backward-fill skip-end skip-end-btn skip-end-btn-fill skip-end-circle skip-end-circle-fill skip-end-fill skip-forward skip-forward-btn skip-forward-btn-fill skip-forward-circle skip-forward-circle-fill skip-forward-fill skip-start skip-start-btn skip-start-btn-fill skip-start-circle skip-start-circle-fill skip-start-fill skype slack slash slash-circle slash-circle-fill slash-lg slash-square slash-square-fill sliders sliders2 sliders2-vertical smartwatch snapchat snow snow2 snow3 sort-alpha-down sort-alpha-down-alt sort-alpha-up sort-alpha-up-alt sort-down sort-down-alt sort-numeric-down sort-numeric-down-alt sort-numeric-up sort-numeric-up-alt sort-up sort-up-alt soundwave sourceforge speaker speaker-fill speedometer speedometer2 spellcheck spotify square square-fill square-half stack stack-overflow star star-fill star-half stars steam stickies stickies-fill sticky sticky-fill stop stop-btn stop-btn-fill stop-circle stop-circle-fill stop-fill stoplights stoplights-fill stopwatch stopwatch-fill strava stripe subscript substack subtract suit-club suit-club-fill suit-diamond suit-diamond-fill suit-heart suit-heart-fill suit-spade suit-spade-fill suitcase suitcase-fill suitcase-lg suitcase-lg-fill suitcase2 suitcase2-fill sun sun-fill sunglasses sunrise sunrise-fill sunset sunset-fill superscript symmetry-horizontal symmetry-vertical table tablet tablet-fill tablet-landscape tablet-landscape-fill tag tag-fill tags tags-fill taxi-front taxi-front-fill telegram telephone telephone-fill telephone-forward telephone-forward-fill telephone-inbound telephone-inbound-fill telephone-minus telephone-minus-fill telephone-outbound telephone-outbound-fill telephone-plus telephone-plus-fill telephone-x telephone-x-fill tencent-qq terminal terminal-dash terminal-fill terminal-plus terminal-split terminal-x text-center text-indent-left text-indent-right text-left text-paragraph text-right text-wrap textarea textarea-resize textarea-t thermometer thermometer-half thermometer-high thermometer-low thermometer-snow thermometer-sun threads threads-fill three-dots three-dots-vertical thunderbolt thunderbolt-fill ticket ticket-detailed ticket-detailed-fill ticket-fill ticket-perforated ticket-perforated-fill tiktok toggle-off toggle-on toggle2-off toggle2-on toggles toggles2 tools tornado train-freight-front train-freight-front-fill train-front train-front-fill train-lightrail-front train-lightrail-front-fill translate transparency trash trash-fill trash2 trash2-fill trash3 trash3-fill tree tree-fill trello triangle triangle-fill triangle-half trophy trophy-fill tropical-storm truck truck-flatbed truck-front truck-front-fill tsunami tv tv-fill twitch twitter twitter-x type type-bold type-h1 type-h2 type-h3 type-h4 type-h5 type-h6 type-italic type-strikethrough type-underline ubuntu ui-checks ui-checks-grid ui-radios ui-radios-grid umbrella umbrella-fill unindent union unity universal-access universal-access-circle unlock unlock-fill upc upc-scan upload usb usb-c usb-c-fill usb-drive usb-drive-fill usb-fill usb-micro usb-micro-fill usb-mini usb-mini-fill usb-plug usb-plug-fill usb-symbol valentine valentine2 vector-pen view-list view-stacked vignette vimeo vinyl vinyl-fill virus virus2 voicemail volume-down volume-down-fill volume-mute volume-mute-fill volume-off volume-off-fill volume-up volume-up-fill vr wallet wallet-fill wallet2 watch water webcam webcam-fill wechat whatsapp wifi wifi-1 wifi-2 wifi-off wikipedia wind window window-dash window-desktop window-dock window-fullscreen window-plus window-sidebar window-split window-stack window-x windows wordpress wrench wrench-adjustable wrench-adjustable-circle wrench-adjustable-circle-fill x x-circle x-circle-fill x-diamond x-diamond-fill x-lg x-octagon x-octagon-fill x-square x-square-fill xbox yelp yin-yang youtube zoom-in zoom-out'.split(' ');
  const ALL_ICONS = [...new Set([...QUICK_ICONS, ...BI_ALL_NAMES])];

  // ─── UTILITY ───────────────────────────────────────────────────────────────
  function uid(prefix = 'bb') {
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  // Safe CSS identifier escaper. Uses native CSS.escape where available, with a
  // fallback so a missing CSS.escape can never throw mid-clone.
  function cssEsc(s) {
    s = String(s);
    try {
      if (typeof CSS !== 'undefined' && CSS && typeof CSS.escape === 'function') {
        return CSS.escape(s);
      }
    } catch {}
    return s.replace(/[^a-zA-Z0-9_-]/g, ch => '\\' + ch);
  }

  function copyToClipboard(html) {
    // Rich (WYSIWYG) copy — for history re-copy
    const blob = new Blob([html], { type: 'text/html' });
    const item = new ClipboardItem({ 'text/html': blob });
    navigator.clipboard.write([item]).catch(() => {
      navigator.clipboard.writeText(html);
    });
  }

  function copyAsText(text) {
    // Plain-text copy — for HTML source view paste
    navigator.clipboard.writeText(text).catch(err => {
      console.warn('[Edit Toolkit] clipboard.writeText failed', err);
    });
  }

  function toast(msg, type = 'success') {
    const el = document.createElement('div');
    el.textContent = msg;
    Object.assign(el.style, {
      position: 'fixed', bottom: '80px', left: '50%', transform: 'translateX(-50%)',
      background: type === 'success' ? '#198754' : type === 'warn' ? '#fd7e14' : '#dc3545',
      color: '#fff', padding: '8px 18px', borderRadius: '6px', fontSize: '13px',
      zIndex: 2000000, pointerEvents: 'none', boxShadow: '0 2px 8px rgba(0,0,0,.3)'
    });
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2800);
  }

  // ─── TINY MCE DETECTION ────────────────────────────────────────────────────
  // D2L exposes tinymce on the main page window. We use unsafeWindow to reach
  // through Tampermonkey's sandbox, then access the editor iframe document
  // directly via tinymce.activeEditor.getDoc() / iframeElement.

  function getTinyEditor() {
    try {
      const tm = unsafeWindow.tinymce;
      if (!tm) return null;
      return tm.activeEditor || (tm.editors && tm.editors[0]) || null;
    } catch { return null; }
  }

  function syncTinyRefs() {
    const ed = getTinyEditor();
    if (!ed) return false;
    try {
      tinyDoc   = ed.getDoc();
      tinyWin   = tinyDoc.defaultView;
      tinyFrame = ed.iframeElement;
      return !!(tinyDoc && tinyDoc.body);
    } catch { return false; }
  }

  function waitForTinyMCE(callback, attempts = 0) {
    if (attempts > 80) {
      // Give up waiting but still build the panel — shows "editor not found"
      console.warn('[Edit Toolkit] TinyMCE not found after 40s — building panel anyway');
      callback();
      return;
    }
    if (syncTinyRefs()) {
      callback();
    } else {
      setTimeout(() => waitForTinyMCE(callback, attempts + 1), 500);
    }
  }

  // ─── COMPONENT REGISTRY ─────────────────────────────────────────────────────
  // The single list of components. The Add tab tiles, "On this page", the Edit
  // tab, item actions, placement markers, convert, Wrap in and Alt hints all
  // read from it.
  //
  // TO ADD A COMPONENT: add one entry to COMPONENTS.
  //   tile, group, art   how it looks on the Add tab (art = SVG shapes, 48 x 32)
  //   category           heading in the "Wrap in" menu
  //   styles             [{ style, name, build }]; build returns a complete row
  //                      (see the shell* functions). Two or more styles open a
  //                      chooser under the tile; one inserts straight away.
  //   slots              (optional) selectors for typing areas inside it, so
  //                      "+ Inside" markers appear there
  //   types              (optional) how to recognise it on a page:
  //     type             name shown in the toolkit
  //     sel, match       CSS selector, plus an optional extra test
  //     itemSel, items   for repeating items: selector and behaviour. Most need
  //                      only items: ITEMS.list
  //     menu             CSS selector, to give it a component Alt+right-click menu
  //     owner            (optional) selector that stops items of a nested copy
  //                      being counted, usually the same as sel
  //     kind, family, pairs   only for components that can be converted
  // Most components need nothing else. The three cases below need extra code.
  //
  // UNUSUAL ITEMS (one item is made of separate parts, like tab + pane)
  //   1. Copy the ITEMS.tabs pattern:
  //        ITEMS.mine = Object.assign({}, ITEMS.list, { ...only what differs });
  //   2. Functions you can replace (el = the component element):
  //        find(el, itemSel)           return the items
  //        clicked(el, target, itemSel) return the item that was clicked
  //        append(el, itemSel, token)  add a blank item, return true if added
  //        duplicate(el, item, token)  copy an item, using token in new ids
  //        remove(el, item)            delete an item and its other parts
  //        moved(el, item, dir)        runs after move up (-1) or down (1)
  //        placed(el, added, ref)      runs after "Add item" puts added before ref
  //        changed(el)                 tidy-up used by the default functions
  //        sideBySide                  true if a lone item sits in a row
  //   3. Set items: ITEMS.mine on the type.
  //   If part of it sits outside the matched element, also set paneOutside, and
  //   check findTabContent, componentParts, routeFor and parentLevelOf, which
  //   currently assume that outside part is .tab-content.
  //
  // NEW CONVERSION TARGET ("Convert to <new component>")
  //   1. CONVERT_TARGETS: add { kind, label }.
  //   2. buildFromPairs: add a branch for that kind. It receives
  //      [{ heading, bodyHTML }] and must return a row (TPL.wrapRow).
  //   3. On the component's type set family to the same kind, so it is not
  //      offered as a conversion to itself.
  //   To also convert FROM it, set kind and pairs on the type and add a branch
  //   to extractPairs that returns the same [{ heading, bodyHTML }] list.
  //   Converting replaces the whole row.
  //
  // NEW ACCORDION STYLE (joins "Swap to ...")
  //   1. Write its item generator and shell* function, then add it to the
  //      Accordion tile's styles.
  //   2. Add a type ABOVE plain 'Accordion' with family 'accordion', its own
  //      kind and pairs, items: ITEMS.list, owner and menu '.accordion'. Change
  //      the match tests of the other accordion types so they exclude it.
  //   3. ACCORDION_VARIANTS: add { kind, label }.
  //   4. extractPairs: add the kind to the accordion branch.
  //   5. buildFromPairs: add the kind to the first condition.
  //   6. accordionVariantHTML: add a branch that builds it. Without this, any
  //      style that is not numbered is built as an icon accordion.
  const itemToken = () => Date.now().toString(36).slice(-4) + Math.floor(Math.random() * 99);

  const ITEMS = {};
  // Repeating blocks that are siblings of each other.
  ITEMS.list = {
    sideBySide: false,
    find: (el, itemSel) => [...el.querySelectorAll(itemSel)],
    clicked: (el, tgt, itemSel) => tgt.closest(itemSel),
    // Clone the last item verbatim (collapse/show state included, so it stays
    // visible while editing), give it fresh ids and blank its text.
    append(el, itemSel, token) {
      const items = el.querySelectorAll(itemSel);
      if (!items.length) return false;
      const item = items[items.length - 1].cloneNode(true);
      reidSubtree(item, token);
      blankEditableText(item);
      items[items.length - 1].parentNode.appendChild(item);
      return true;
    },
    duplicate(el, item, token) {
      const clone = item.cloneNode(true);
      reidSubtree(clone, token);
      item.parentNode.insertBefore(clone, item.nextSibling);
      this.changed(el);
    },
    remove(el, item) { item.remove(); this.changed(el); },
    moved(el) { this.changed(el); },                     // after move up / down
    placed(el) { this.changed(el); },                    // after "add item here"
    changed() {},                                        // tidy-up hook
  };

  ITEMS.revealRows = Object.assign({}, ITEMS.list, {
    append(el, itemSel, token) {
      const tbody = el.querySelector('tbody');
      const rows = tbody ? tbody.querySelectorAll('tr') : [];
      if (!rows.length) return false;
      const clone = rows[rows.length - 1].cloneNode(true);
      reidSubtree(clone, token);
      tbody.appendChild(clone);
      return true;
    },
  });

  // Flip cards: the repeating unit is the col-* wrapper around each card.
  ITEMS.flipcards = Object.assign({}, ITEMS.list, {
    sideBySide: true,
    find: (el, itemSel) => [...el.querySelectorAll(itemSel)].map(c => c.closest('[class*="col-"]') || c),
    clicked: (el, tgt) => { const c = tgt.closest('.flip-card-container'); return c ? c.closest('[class*="col-"]') || c : null; },
    append(el, itemSel, token) {
      const containers = el.querySelectorAll(itemSel);
      if (!containers.length) return false;
      const lastCol = containers[containers.length - 1].closest('[class*="col-"]');
      if (!lastCol) return false;
      const col = lastCol.cloneNode(true);
      reidSubtree(col, token);
      const front = col.querySelector('.flip-card-front-content :is(h1,h2,h3,h4,h5,h6)');
      if (front) { front.id = 'flip-card-title-' + token; front.textContent = 'Front Title'; }
      const back = col.querySelector('.flip-card-header-primary :is(h1,h2,h3,h4,h5,h6)');
      if (back) back.textContent = 'Back Title';
      const backBody = col.querySelector('.flip-card-back-body [contenteditable="true"]');
      if (backBody) backBody.innerHTML = '<p>Content</p>';
      const flip = col.querySelector('.flip-card');
      if (flip) flip.setAttribute('aria-labelledby', 'flip-card-title-' + token);
      lastCol.parentNode.appendChild(col);
      rebalanceFlipCards(el);
      return true;
    },
    moved() {},
    placed: el => rebalanceFlipCards(el),
    changed: el => rebalanceFlipCards(el.querySelector('.flip-cards') || el),
  });

  ITEMS.carousel = Object.assign({}, ITEMS.list, {
    append: appendCarouselSlide,
    remove(el, item) {
      item.remove();
      const inner = el.querySelector('.carousel-inner');    // keep one slide active
      if (inner && !inner.querySelector('.carousel-item.active')) {
        const first = inner.querySelector('.carousel-item');
        if (first) first.classList.add('active');
      }
      this.changed(el);
    },
    changed: el => resequenceCarousel(el),
  });

  // Tabs: each nav item is paired with a pane in .tab-content.
  ITEMS.tabs = Object.assign({}, ITEMS.list, {
    append: appendTab,
    clicked: clickedTab,
    duplicate: duplicateTab,
    remove: removeTab,
    moved: (el, item, dir) => moveTabPane(el, item, dir),
    placed(el, added, ref) {
      const content = findTabContent(el);
      const paneOf = li => {
        const target = (li.querySelector('.nav-link') || li).getAttribute('data-bs-target');
        return target && content && content.querySelector('#' + cssEsc(target.slice(1)));
      };
      const a = paneOf(added), b = ref && paneOf(ref);
      if (a && b) b.parentNode.insertBefore(a, b);
    },
  });
  ITEMS.horizontalTabs = Object.assign({}, ITEMS.tabs, { sideBySide: true });

  const slotsIn = (...sels) => sels.map(s => s + ' [contenteditable="true"]');
  const artRect = (x, y, w, h, fill) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="1.5"${fill ? ` fill="${fill}"` : ''}/>`;
  const artPath = (...d) => d.map(p => `<path d="${p}"/>`).join('');
  const artLines = (x, w, ys) => artPath(...ys.map(y => `M${x} ${y}h${w}`));
  const artPic = x => artRect(x, 5, 18, 22) + artPath(`M${x + 2} 23l5-7 4 5 3-3 3 5`);
  const artInfo = x => `<circle cx="${x + 9}" cy="16" r="8"/>` + artPath(`M${x + 9} 15v5`, `M${x + 9} 11.5v.5`);
  const NAVY = '#002d72', PALE = '#c9d6ea';
  const one = (name, build) => [{ style: name, name, build }];
  const colourStyles = (prefix, build) => ['white', 'primary', 'secondary', 'tertiary'].map(v => {
    const style = v.charAt(0).toUpperCase() + v.slice(1);
    return { style, name: `${prefix} (${style})`, build: () => build(v) };
  });
  const accordionPairs = kind => el => extractPairs(el, kind);

  const COMPONENTS = [
    { group: 'Text and lists', category: 'Text & Lists', tile: '2 columns',
      art: artLines(5, 15, [8, 14, 20, 26]) + artLines(28, 15, [8, 14, 20, 26]),
      styles: [{ style: 'With line', name: '2-Column Text', build: shellColumns2 }, { style: 'No line', name: '2-Column Text (No Line)', build: shellColumns2NoLine }] },
    { group: 'Text and lists', category: 'Text & Lists', tile: '3 columns',
      art: artLines(4, 10, [8, 14, 20, 26]) + artLines(19, 10, [8, 14, 20, 26]) + artLines(34, 10, [8, 14, 20, 26]),
      styles: one('3-Column Text', shellColumns3) },
    { group: 'Text and lists', category: 'Text & Lists', tile: 'Number list',
      art: [3, 13, 23].map(y => artRect(5, y, 7, 7, NAVY) + artLines(17, 26, [y + 4])).join(''),
      styles: one('Large Number List', shellLargeNumberList) },
    { group: 'Text and lists', category: 'Text & Lists', tile: 'Icon list',
      art: [6, 16, 26].map(y => `<circle cx="8" cy="${y}" r="3.2" fill="${NAVY}"/>` + artLines(17, 26, [y])).join(''),
      styles: one('Icon List', shellIconList),
      types: [{ type: 'Icon List', sel: '.icon-list', itemSel: 'li', items: ITEMS.list }] },

    { group: 'Images and icons', category: 'Images', tile: 'Image', art: artPic(15),
      styles: [{ style: 'Standard', name: 'Image Placeholder', build: shellImagePlaceholder }, { style: 'Decorative', name: 'Decorative Image Placeholder', build: shellDecorativeImagePlaceholder }],
      types: [{ type: 'Image', sel: '.image-container' }] },
    { group: 'Images and icons', category: 'Images', tile: 'Image + Text', art: artPic(4) + artLines(28, 16, [9, 16, 23]),
      styles: one('Image + Text', shellImageTextLeft), types: [{ type: 'Image Column', sel: '.image-column' }] },
    { group: 'Images and icons', category: 'Images', tile: 'Text + Image', art: artLines(4, 16, [9, 16, 23]) + artPic(26),
      styles: one('Text + Image', shellImageTextRight) },
    { group: 'Images and icons', category: 'Images', tile: 'Icon + Text', art: artInfo(4) + artLines(28, 16, [9, 16, 23]),
      styles: one('Icon + Text', shellIconTextLeft) },
    { group: 'Images and icons', category: 'Images', tile: 'Text + Icon', art: artLines(4, 16, [9, 16, 23]) + artInfo(26),
      styles: one('Text + Icon', shellIconTextRight) },

    { group: 'Cards', category: 'Cards', tile: 'Card',
      art: artRect(8, 4, 32, 24) + artLines(13, 14, [11]) + artLines(13, 22, [17, 22]),
      styles: colourStyles('Card', shellCard), slots: slotsIn('.card-body') },
    { group: 'Cards', category: 'Cards', tile: 'Icon card',
      art: artRect(4, 5, 40, 22) + `<circle cx="13" cy="16" r="4.5" fill="${NAVY}"/>` + artLines(23, 16, [12, 18]),
      styles: colourStyles('Icon Card', shellIconCard), types: [{ type: 'Icon Card', sel: '.card-with-icon' }] },

    { group: 'Interactive', category: 'Accordions', tile: 'Accordion',
      art: artRect(6, 3, 36, 7, PALE) + artRect(6, 13, 36, 7) + artRect(6, 23, 36, 7),
      styles: [{ style: 'Standard', name: 'Accordion', build: shellAccordion }, { style: 'Numbered', name: 'Numbered Accordion', build: shellNumberedAccordion }, { style: 'Icon', name: 'Icon Accordion', build: shellIconAccordion }],
      slots: slotsIn('.accordion-body'),
      // Order matters: the first match wins.
      types: [
        { type: 'Numbered Accordion', sel: '.accordion.numbered-accordion', itemSel: '.accordion-item', items: ITEMS.list, owner: '.accordion', menu: '.accordion',
          kind: 'numbered-accordion', family: 'accordion', pairs: accordionPairs('numbered-accordion') },
        { type: 'Icon Accordion', sel: '.accordion', itemSel: '.accordion-item', items: ITEMS.list, owner: '.accordion', menu: '.accordion',
          match: el => !el.classList.contains('numbered-accordion') && !!el.querySelector('.accordion-button.icon-header'),
          kind: 'icon-accordion', family: 'accordion', pairs: accordionPairs('icon-accordion') },
        { type: 'Accordion', sel: '.accordion', itemSel: '.accordion-item', items: ITEMS.list, owner: '.accordion', menu: '.accordion',
          match: el => !el.classList.contains('numbered-accordion') && !el.querySelector('.accordion-button.icon-header'),
          kind: 'accordion', family: 'accordion', pairs: accordionPairs('accordion') },
      ] },
    { group: 'Interactive', category: 'Tabs', tile: 'Tabs',
      art: artRect(5, 4, 12, 7, NAVY) + artRect(18, 4, 12, 7) + artRect(31, 4, 12, 7) + artRect(5, 11, 38, 17),
      styles: [{ style: 'Horizontal', name: 'Horizontal Tabs', build: shellHorizontalTabs }, { style: 'Vertical', name: 'Vertical Tabs', build: shellVerticalTabs }],
      slots: slotsIn('.tab-pane'),
      types: [
        // paneOutside: the tab content is a sibling of the matched element.
        { type: 'Horizontal Tabs', sel: '.horizontal-tabs', itemSel: '.nav-item', items: ITEMS.horizontalTabs, owner: '.horizontal-tabs, .vertical-tabs-wrapper', menu: '.horizontal-tabs', paneOutside: true,
          kind: 'horizontal-tabs', family: 'horizontal-tabs', pairs: accordionPairs('horizontal-tabs') },
        { type: 'Vertical Tabs', sel: '.vertical-tabs-wrapper', itemSel: '.nav-item', items: ITEMS.tabs, owner: '.horizontal-tabs, .vertical-tabs-wrapper', menu: '.vertical-tabs-wrapper',
          kind: 'vertical-tabs', family: 'vertical-tabs', pairs: accordionPairs('vertical-tabs') },
      ] },
    { group: 'Interactive', category: 'Carousels', tile: 'Flip cards',
      art: artRect(5, 7, 17, 18, PALE) + artRect(26, 7, 17, 18) + artPath('M20 5c4-4 8-4 11 0', 'M31 1v4h-4'),
      styles: one('Flip Cards', shellFlipCards), slots: slotsIn('.flip-card-front-content', '.flip-card-back-body'),
      types: [{ type: 'Flipcards', sel: '.flip-cards', itemSel: '.flip-card-container', items: ITEMS.flipcards, menu: '.flip-cards',
        kind: 'flipcards', family: 'flipcards', pairs: accordionPairs('flipcards') }] },
    { group: 'Interactive', category: 'Carousels', tile: 'Carousel',
      art: artRect(11, 5, 26, 19) + artPath('M6 11l-3 4 3 4', 'M42 11l3 4-3 4', 'M20 29h1', 'M24 29h1', 'M28 29h1'),
      styles: [{ style: 'Text', name: 'Text Carousel', build: shellTextCarousel }, { style: 'Image', name: 'Image Carousel', build: shellImageCarousel }],
      slots: slotsIn('.text-carousel-content', '.carousel-caption'),
      types: [
        { type: 'Text Carousel', sel: '.text-carousel', itemSel: '.carousel-item', items: ITEMS.carousel, menu: '.text-carousel', pairs: el => extractPairsGeneric(el, 'Text Carousel') },
        { type: 'Image Carousel', sel: '.image-carousel', itemSel: '.carousel-item', items: ITEMS.carousel, menu: '.image-carousel', pairs: el => extractPairsGeneric(el, 'Image Carousel') },
      ] },
    { group: 'Interactive', category: 'Interactive', tile: 'Click reveal',
      art: artRect(14, 3, 20, 9, NAVY) + artRect(8, 17, 32, 12) + artPath('M24 12v4'),
      styles: one('Click and Reveal', shellClickAndReveal), slots: slotsIn('.reveal-item .collapse'),
      types: [{ type: 'Click and Reveal', sel: '[class*="reveal-container"]' }] },
    { group: 'Interactive', category: 'Tables', tile: 'Reveal table',
      art: artRect(5, 5, 38, 22) + artPath('M5 12h38', 'M5 19h38', 'M22 5v22') + artRect(26, 13.5, 13, 4, NAVY),
      styles: one('Reveal Table', shellRevealTable),
      types: [{ type: 'Reveal Table', sel: '.reveal-table', itemSel: 'tbody tr', items: ITEMS.revealRows, menu: '.reveal-table', pairs: el => extractPairsGeneric(el, 'Reveal Table') }] },
    { group: 'Interactive', category: 'Timeline', tile: 'Timeline',
      art: artPath('M12 3v26') + [7, 16, 25].map(y => `<circle cx="12" cy="${y}" r="3" fill="${NAVY}"/>` + artLines(20, 22, [y])).join(''),
      styles: one('Timeline', shellTimeline), slots: ['.timeline-content > div[contenteditable="true"]'],
      types: [{ type: 'Timeline', sel: '.timeline', itemSel: '.timeline-item', items: ITEMS.list, owner: '.timeline', menu: '.timeline' }] },

    { group: 'Other', category: 'Tables', tile: 'Table',
      art: artRect(5, 5, 38, 22) + artPath('M5 12h38', 'M5 19h38', 'M18 5v22', 'M30 5v22'),
      styles: one('Table', shellTable) },
    { group: 'Other', category: 'Interactive', tile: 'Reflection',
      art: artRect(7, 3, 34, 26) + artLines(12, 24, [9]) + artRect(12, 15, 24, 9, PALE),
      styles: [{ style: 'With heading', name: 'Reflection', build: shellReflection }, { style: 'Content only', name: 'Reflection (content only)', build: shellReflectionContentOnly }] },
  ];

  // ── Everything below is derived from COMPONENTS ──
  const COMPONENT_DETECTORS = COMPONENTS.flatMap(c => c.types || []);
  const TYPE_DEF = Object.fromEntries(COMPONENT_DETECTORS.map(d => [d.type, d]));
  const itemsBehaviour = type => TYPE_DEF[type]?.items || null;
  // "Wrap in" lists these under category headings, in this order.
  const CATEGORY_ORDER = ['Text & Lists', 'Images', 'Cards', 'Accordions', 'Tabs', 'Carousels', 'Tables', 'Timeline', 'Interactive'];
  const INSERT_LIBRARY = COMPONENTS
    .flatMap(c => c.styles.map(s => ({ category: c.category, label: s.name, build: s.build })))
    .sort((a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category));
  const COMPONENT_SEL = [...new Set(COMPONENT_DETECTORS.map(d => d.menu).filter(Boolean))].join(', ');
  const CONTAINER_SEL = `.card, .reveal-container, .tab-content, ${COMPONENT_SEL}`;
  const CONTENT_SLOT_SEL = COMPONENTS.flatMap(c => c.slots || []).join(', ');

  // ─── COMPONENT DETECTION ───────────────────────────────────────────────────
  function detectComponents() {
    if (!tinyDoc) return [];
    const found = [];
    const seen = new Set(); // avoid double-listing an element under two detectors
    for (const d of COMPONENT_DETECTORS) {
      const els = tinyDoc.querySelectorAll(d.sel);
      els.forEach(el => {
        if (seen.has(el)) return;
        if (d.match && !d.match(el)) return;
        seen.add(el);
        const count = d.itemSel ? el.querySelectorAll(d.itemSel).length : null;
        found.push({ type: d.type, el, count, detector: d });
      });
    }
    // The loop above groups results by detector (all accordions, then all tabs,
    // …). Re-sort into the order the elements actually appear on the page, using
    // DOM position, so the panel list mirrors top-to-bottom page order.
    found.sort((a, b) => {
      if (a.el === b.el) return 0;
      const pos = a.el.compareDocumentPosition(b.el);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1; // a before b
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;  // a after b
      return 0;
    });
    return found;
  }

  // ─── FIX / REPAIR PAGE (preview-first) ──────────────────────────────────────
  // Two phases: scanFixIssues() inspects the page WITHOUT mutating and returns a
  // structured list of (a) auto-fixable actions, each with an apply() closure and
  // an individual toggle, and (b) review-only flags needing human judgement.
  // showFixPreview() renders both as a checklist; only the toggled-on fixes run
  // when the user clicks Apply (all within one tinyWrite = one undo step).

  // Word/Office attribute cruft: paraid, paraeid, data-contrast,
  // data-ccp-props, xml:lang, plus any w:/o:/m:/v: namespaced attrs.
  // Shared between the row-level "Strip Word/paste formatting" action and
  // the page-wide one-click fix.
  const WORD_ATTR = /^(paraid|paraeid|data-contrast|data-ccp-props|data-ccp-parse-fields|xml:lang|lang)$/i;

  function scanFixIssues(root) {
    const ed = getTinyEditor();
    if (!ed) return null;
    const body = root || ed.getBody();
    const fixes = [];
    const reviews = [];
    let n = 0;
    const fid = () => 'fx' + (++n);

    // 1. Duplicate ids.
    {
      const seen = new Map();
      const dups = [];
      body.querySelectorAll('[id]').forEach(el => {
        if (!seen.has(el.id)) { seen.set(el.id, el); return; }
        dups.push(el);
      });
      dups.forEach(el => {
        const origId = el.id;
        fixes.push({
          id: fid(), category: 'Structure',
          label: `Duplicate id "${origId}" → make unique`,
          apply: () => {
            const newId = origId + '-' + Math.random().toString(36).slice(2, 6);
            const sel = `[data-bs-target="#${cssEsc(origId)}"],[aria-controls="${cssEsc(origId)}"],[aria-labelledby="${cssEsc(origId)}"]`;
            // only rewrite references inside the component that owns this duplicate
            let root = el.parentElement;
            while (root && root !== body && !root.querySelector(sel)) root = root.parentElement;
            if (root && root !== body) root.querySelectorAll(sel).forEach(r => {
              if (r.getAttribute('data-bs-target') === '#' + origId) r.setAttribute('data-bs-target', '#' + newId);
              if (r.getAttribute('aria-controls') === origId) r.setAttribute('aria-controls', newId);
              if (r.getAttribute('aria-labelledby') === origId) r.setAttribute('aria-labelledby', newId);
            });
            el.id = newId;
          }
        });
      });
    }

    // 1b. Tab buttons not wired to their own panes -> rewire by position.
    body.querySelectorAll('ul.nav-tabs').forEach(nav => {
      const tc = nav.parentElement && nav.parentElement.querySelector(':scope > .tab-content');
      if (!tc) return;
      const links = [...nav.querySelectorAll('.nav-link[data-bs-target]')];
      const panes = [...tc.querySelectorAll(':scope > .tab-pane')];
      if (!links.length || links.length !== panes.length) return;
      const broken = links.some((l, i) =>
        l.getAttribute('data-bs-target') !== '#' + panes[i].id ||
        l.getAttribute('aria-controls') !== panes[i].id ||
        panes[i].getAttribute('aria-labelledby') !== l.id);
      if (!broken) return;
      fixes.push({
        id: fid(), category: 'Structure',
        label: 'Tab buttons not wired to their own panes → rewire by position',
        apply: () => links.forEach((l, i) => {
          l.setAttribute('data-bs-target', '#' + panes[i].id);
          l.setAttribute('aria-controls', panes[i].id);
          panes[i].setAttribute('aria-labelledby', l.id);
        })
      });
    });

    // 2. "Open All" on single-item accordion.
    body.querySelectorAll('.accordion:not(.transcript)').forEach(acc => {
      if (acc.querySelectorAll('.accordion-item').length <= 1) {
        const btn = acc.parentElement && acc.parentElement.querySelector(`.accordion-toggle-button[data-accordion-id="${cssEsc(acc.id)}"]`);
        if (btn) fixes.push({
          id: fid(), category: 'Structure',
          label: 'Remove "Open All" from a single-item accordion',
          apply: () => { (btn.closest('.d-flex.justify-content-end') || btn).remove(); }
        });
      }
    });


    // 3. "Open All" on transcript accordion.
    body.querySelectorAll('.accordion.transcript').forEach(acc => {
      const btn = acc.parentElement && acc.parentElement.querySelector('.accordion-toggle-button');
      if (btn) fixes.push({
        id: fid(), category: 'Structure',
        label: 'Remove "Open All" from a transcript accordion',
        apply: () => { (btn.closest('.d-flex.justify-content-end') || btn).remove(); }
      });
    });
    // 4. Carousel desync.
    body.querySelectorAll('.text-carousel, .image-carousel').forEach(car => {
      const wrapper = car.classList.contains('carousel') ? car : car.querySelector('.carousel');
      fixes.push({
        id: fid(), category: 'Structure',
        label: 'Re-sync carousel indicators & slide labels',
        apply: () => { resequenceCarousel(wrapper || car); }
      });
    });

    // 4b. Accordion button self-contradicts (collapsed class vs aria-expanded)
    // — a WYSIWYG paste/clone artifact. Editor intent is "all open", so sync
    // the button to match aria-expanded rather than forcing closed; the
    // published page's own enforceCollapsedBaseline() will close everything
    // correctly at runtime regardless of what ships here.
    body.querySelectorAll('.accordion-button, .reveal-button').forEach(btn => {
      const ariaOpen = btn.getAttribute('aria-expanded') === 'true';
      const classOpen = !btn.classList.contains('collapsed');
      if (ariaOpen === classOpen) return;
      fixes.push({
        id: fid(), category: 'Structure',
        label: 'Accordion/reveal button state contradicts itself (collapsed class vs aria-expanded) → sync',
        apply: () => { btn.classList.toggle('collapsed', !ariaOpen); }
      });
    });

    // 5. Decorative image must have alt="" (auto-fixable).
    body.querySelectorAll('img').forEach(img => {
      const figure = img.closest('figure');
      const isDecorative = (figure && figure.classList.contains('decorative')) || img.classList.contains('decorative');
      if (isDecorative && img.getAttribute('alt') !== '') {
        fixes.push({
          id: fid(), category: 'Accessibility',
          label: 'Decorative image → alt=""',
          apply: () => { img.setAttribute('alt', ''); }
        });
      }
    });

    // 6. Image accessibility REVIEW flags (no safe auto-fix).
    body.querySelectorAll('img').forEach(img => {
      const figure = img.closest('figure');
      const cap = figure && figure.querySelector('figcaption');
      const hasCaption = !!cap;
      const isDecorative = (figure && figure.classList.contains('decorative')) || img.classList.contains('decorative');
      const alt = img.getAttribute('alt');
      const src = img.getAttribute('src') || '';
      const placeholder = /placehold/i.test(src);
      if (isDecorative) return;
      if (!hasCaption && (alt === '' || alt == null)) {
        reviews.push({ category: 'Accessibility', el: img,
          label: 'Informative image has no caption AND no alt — add a caption or alt text' + (placeholder ? ' (placeholder image)' : '') });
      } else if (hasCaption && alt && alt !== 'REQUIRED' && alt.trim() === (cap.textContent || '').trim()) {
        reviews.push({ category: 'Accessibility', el: img,
          label: 'Image alt duplicates its caption — consider alt="" to avoid double-reading' });
      } else if (alt === 'REQUIRED') {
        reviews.push({ category: 'Accessibility', el: img,
          label: 'Image still has placeholder alt "REQUIRED" — set real alt or make decorative' });
      }
    });

    // 7. Heading hierarchy, in two steps.
    // (a) Component consistency: the title headings of one component (accordion
    //     items, flip card fronts and backs, card row, tab panes, carousel
    //     captions, timeline items) must all use the level of the FIRST title in
    //     that component. This is applied virtually (the `want` map) so one fix
    //     per heading covers both steps.
    // (b) Outline: rebuild the outline so no heading jumps more than one level
    //     below its parent. A stack of { orig, eff } keeps headings that were
    //     siblings at the same new level, and keeps deeper headings nested under
    //     them (h4 under a lifted h4 becomes h5 under h3, etc.). A shallower
    //     heading ends the section. The first heading on the page is left as is.
    {
      const HS = 'h1,h2,h3,h4,h5,h6';
      const HIS = ':is(h1,h2,h3,h4,h5,h6)';
      const lvlOf = el => parseInt(el.tagName[1], 10);
      const heads = Array.from(body.querySelectorAll(HS))
        .filter(h => (h.textContent || '').trim() !== '');
      const headSet = new Set(heads);

      // (a) component groups: heading -> level of the first title in its component
      const want = new Map();
      const addGroup = titles => {
        const t = titles.filter(x => x && headSet.has(x));
        if (t.length < 2) return;
        const first = lvlOf(t[0]);
        t.forEach(x => { if (!want.has(x)) want.set(x, first); });
      };
      const rowOf = el => el.closest('.row') || el.parentElement;
      const byRoot = (items, rootOf) => {
        const m = new Map();
        items.forEach(it => { const r = rootOf(it); if (!r) return; if (!m.has(r)) m.set(r, []); m.get(r).push(it); });
        return m;
      };
      const own = (root, sel, rootSel) => Array.from(root.querySelectorAll(sel)).filter(n => n.closest(rootSel) === root);

      body.querySelectorAll('.accordion').forEach(root => {
        addGroup(own(root, '.accordion-item', '.accordion').map(item => {
          const hd = item.querySelector('.accordion-header');
          if (!hd) return null;
          return hd.matches(HS) ? hd : hd.querySelector(HS);
        }));
      });
      byRoot(Array.from(body.querySelectorAll('.flip-card')), rowOf).forEach(items => {
        const t = [];
        items.forEach(it => {
          t.push(it.querySelector('.flip-card-front-content ' + HIS));
          t.push(it.querySelector('[class*="flip-card-header"] ' + HIS));
        });
        addGroup(t);
      });
      byRoot(Array.from(body.querySelectorAll('.card')), rowOf).forEach(items => {
        addGroup(items.map(c => c.querySelector(HIS + '.card-title')));
      });
      byRoot(Array.from(body.querySelectorAll('.tab-pane')), p => p.parentElement).forEach(panes => {
        addGroup(panes.map(p => p.querySelector(':scope > div[contenteditable="true"] > ' + HIS)));
      });
      body.querySelectorAll('.carousel').forEach(root => {
        addGroup(own(root, '.carousel-item', '.carousel').map(s => s.querySelector('.carousel-caption ' + HIS)));
      });
      body.querySelectorAll('.timeline').forEach(root => {
        addGroup(own(root, '.timeline-item', '.timeline').map(i => i.querySelector('.timeline-content ' + HIS)));
      });

      // (b) outline rebuild, using the component-adjusted level as the starting point
      const stack = []; // { orig, eff }
      heads.forEach(h => {
        const actual = lvlOf(h);
        const w = want.get(h);
        const orig = w !== undefined ? w : actual;
        while (stack.length && stack[stack.length - 1].orig > orig) stack.pop();
        const top = stack[stack.length - 1];
        let eff;
        if (!top) eff = orig;
        else if (top.orig === orig) eff = top.eff;
        else eff = Math.min(orig, top.eff + 1);
        if (!top || top.orig !== orig) stack.push({ orig, eff });
        if (eff !== actual) {
          let label;
          if (w !== undefined && w !== actual) {
            label = eff === w
              ? `Heading differs from the first in its component (h${actual}) → set to h${eff}`
              : `Heading differs from the first in its component and skips a level (h${actual}) → set to h${eff}`;
          } else {
            label = `Heading skips a level (h${actual}) → promote to h${eff}`;
          }
          fixes.push({
            id: fid(), category: 'Accessibility',
            label,
            apply: () => {
              const repl = tinyDoc.createElement('h' + eff);
              for (const a of Array.from(h.attributes)) repl.setAttribute(a.name, a.value);
              // keep ARIA in step: the heading itself and any role="heading" wrapper
              // (accordion headers wrap the real <h3> in a div with aria-level)
              if (repl.hasAttribute('aria-level')) repl.setAttribute('aria-level', String(eff));
              const wrap = h.parentElement && h.parentElement.closest('[role="heading"][aria-level]');
              if (wrap) wrap.setAttribute('aria-level', String(eff));
              while (h.firstChild) repl.appendChild(h.firstChild);
              h.replaceWith(repl);
            }
          });
        }
      });
    }

    // 7b. Multiple <h1> elements: only one per page. Keep the first, downgrade
    // the rest to <h2> (the heading-hierarchy check above then catches any
    // resulting skip on a re-run).
    {
      const h1s = Array.from(body.querySelectorAll('h1'));
      if (h1s.length > 1) {
        const extra = h1s.slice(1);
        fixes.push({
          id: fid(), category: 'Accessibility',
          label: `${extra.length} extra <h1>(s) found → downgrade to <h2> (first one kept)`,
          apply: () => {
            extra.forEach(h => {
              const repl = tinyDoc.createElement('h2');
              for (const a of Array.from(h.attributes)) repl.setAttribute(a.name, a.value);
              while (h.firstChild) repl.appendChild(h.firstChild);
              h.replaceWith(repl);
            });
          }
        });
      }
    }

    // 7c. Links to PDF files should say so in the link text. If some form of
    // "pdf" is already present, normalise it to the standard "[PDF]" marker
    // instead of appending a second one.
    body.querySelectorAll('a[href]').forEach(a => {
      const href = a.getAttribute('href') || '';
      if (!/\.pdf(?:[?#]|$)/i.test(href)) return;
      const text = (a.textContent || '').trim();
      if (!text || /\[PDF\]$/.test(text)) return;
      const hasPdfMention = /pdf/i.test(text);
      fixes.push({
        id: fid(), category: 'Links',
        label: (hasPdfMention ? 'Standardise PDF mention → "[PDF]": "' : 'Add "[PDF]" to link text: "') + text.slice(0, 30) + '"',
        apply: () => {
          if (hasPdfMention) {
            const walker = tinyDoc.createTreeWalker(a, NodeFilter.SHOW_TEXT);
            let node;
            while ((node = walker.nextNode())) {
              if (/pdf/i.test(node.nodeValue)) {
                node.nodeValue = node.nodeValue.replace(/\(?\s*pdf\s*\)?/i, '[PDF]');
                return;
              }
            }
            a.appendChild(tinyDoc.createTextNode(' [PDF]'));
          } else {
            a.appendChild(tinyDoc.createTextNode(' [PDF]'));
          }
        }
      });
    });

    // 8. Table accessibility: missing <caption>; header row not using
    // <th scope="col">; first-column row headers not using <th scope="row">.
    body.querySelectorAll('table').forEach(tbl => {
      if (!tbl.querySelector('caption')) {
        fixes.push({
          id: fid(), category: 'Accessibility',
          label: 'Table has no caption → add one (you fill in the text)',
          apply: () => {
            const cap = tinyDoc.createElement('caption');
            cap.textContent = 'Table caption';
            tbl.insertBefore(cap, tbl.firstChild);
          }
        });
      }
      const firstRow = tbl.querySelector('tr');
      const isRowHeaderTable = !tbl.querySelector('thead') &&
        [...tbl.querySelectorAll('tr')].every(tr =>
          tr.firstElementChild?.tagName === 'TH' &&
          tr.firstElementChild.getAttribute('scope') === 'row');
      if (firstRow && !isRowHeaderTable) {
        const tds = firstRow.querySelectorAll('td');
        const thsNoScope = firstRow.querySelectorAll('th:not([scope])');
        if (tds.length) {
          fixes.push({
            id: fid(), category: 'Accessibility',
            label: 'Table header row uses <td> → convert to <th scope="col">',
            apply: () => {
              firstRow.querySelectorAll('td').forEach(td => {
                const th = tinyDoc.createElement('th');
                th.setAttribute('scope', 'col');
                for (const a of Array.from(td.attributes)) th.setAttribute(a.name, a.value);
                while (td.firstChild) th.appendChild(td.firstChild);
                td.replaceWith(th);
              });
            }
          });
        } else if (thsNoScope.length) {
          fixes.push({
            id: fid(), category: 'Accessibility',
            label: 'Table header cells missing scope → add scope="col"',
            apply: () => { firstRow.querySelectorAll('th:not([scope])').forEach(th => th.setAttribute('scope', 'col')); }
          });
        }
      }

      // Row-header pattern: every row's first cell is a <th> (common for
      // "spec sheet" style tables where the left column labels each row).
      // Handles the common single-header-column case automatically; a
      // table mixing both a header row AND a header column, or with
      // multi-level/spanning headers, is genuinely ambiguous and is left
      // for manual review rather than guessed at.
      const rows = [...tbl.querySelectorAll('tr')];
      if (rows.length > 1) {
        const allFirstCellsAreTh = rows.every(tr => tr.firstElementChild && tr.firstElementChild.tagName === 'TH');
        const bodyRows = rows.slice(firstRow && firstRow.querySelectorAll('th').length ? 1 : 0); // skip an already-handled header row
        const rowHeaderThsNoScope = bodyRows
          .map(tr => tr.firstElementChild)
          .filter(th => th && th.tagName === 'TH' && !th.getAttribute('scope'));
        if (allFirstCellsAreTh && rowHeaderThsNoScope.length) {
          fixes.push({
            id: fid(), category: 'Accessibility',
            label: `Row-header table: ${rowHeaderThsNoScope.length} first-column <th> missing scope → add scope="row"`,
            apply: () => { rowHeaderThsNoScope.forEach(th => th.setAttribute('scope', 'row')); }
          });
        }
      }
    });

    // 8b. Missing lang attribute on the page's <html> element → default to English.
    // The editor keeps the saved page's <html ...> tag outside the iframe DOM, so
    // the iframe's own <html> has no lang even when the page has lang="en". Read
    // the real tag from the editor's content string first; only fall back to the
    // iframe <html> when the content has no <html> tag (fragment mode).
    {
      const htmlEl = body.ownerDocument && body.ownerDocument.documentElement;
      let rawHtml = '';
      try { rawHtml = ed.getContent({ format: 'raw' }) || ''; } catch (e) { /* fall back below */ }
      const htmlTag = /<html\b[^>]*>/i.exec(rawHtml);
      let hasLang;
      if (htmlTag) {
        // \s before "lang" so xml:lang / data-lang don't count; needs a real value
        hasLang = /\slang\s*=\s*["']?[A-Za-z]/i.test(htmlTag[0]) || !!body.getAttribute('lang');
      } else {
        hasLang = !!((htmlEl && htmlEl.getAttribute('lang')) || body.getAttribute('lang'));
      }
      if (htmlEl && !hasLang) {
        fixes.push({
          id: fid(), category: 'Structure',
          label: 'No lang attribute on the page → set lang="en"',
          apply: () => { htmlEl.setAttribute('lang', 'en'); }
        });
      }
    }

    // 9. Link-text quality (review only): vague link text or bare URLs.
    body.querySelectorAll('a[href]').forEach(a => {
      const t = (a.textContent || '').trim().toLowerCase();
      if (!t) return;
      const vague = ['click here', 'here', 'read more', 'more', 'link', 'this', 'this link'];
      if (vague.includes(t)) {
        reviews.push({ category: 'Accessibility', el: a, label: `Vague link text "${a.textContent.trim()}" — describe the destination` });
      } else if (/^https?:\/\//i.test(a.textContent.trim())) {
        reviews.push({ category: 'Accessibility', el: a, label: 'Link text is a bare URL — use descriptive words instead' });
      }
    });

    // 10. Oversized images (review only): natural width far larger than ~1920.
    body.querySelectorAll('img').forEach(img => {
      const nw = img.naturalWidth || 0;
      if (nw && nw > 2400) {
        reviews.push({ category: 'Performance', el: img, label: `Large image (${nw}px wide source) — consider resizing to ~1920px` });
      }
    });

    // 11. Links carrying tracking params (page-wide strip).
    {
      const dirty = [];
      body.querySelectorAll('a[href]').forEach(a => {
        const r = stripTrackingFromUrl(a.getAttribute('href') || '');
        if (r.removed.length) dirty.push({ a, url: r.url, removed: r.removed });
      });
      if (dirty.length) {
        const total = dirty.reduce((s, d) => s + d.removed.length, 0);
        fixes.push({
          id: fid(), category: 'Links',
          label: `Strip tracking params from ${dirty.length} link(s) (${total} param(s))`,
          apply: () => { dirty.forEach(d => { d.a.setAttribute('href', d.url); d.a.removeAttribute('data-mce-href'); }); }
        });
      }
    }

    // 12. External links missing target/rel (page-wide).
    {
      const ext = [];
      body.querySelectorAll('a[href]').forEach(a => {
        if (isExternalHref(a.getAttribute('href') || '') && a.getAttribute('target') !== '_blank') ext.push(a);
      });
      if (ext.length) {
        fixes.push({
          id: fid(), category: 'Links',
          label: `Make ${ext.length} external link(s) open in a new tab (+ safe rel)`,
          apply: () => { ext.forEach(a => { a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer'); }); }
        });
      }
    }

    // 13. Embeds without loading="lazy" (page-wide perf).
    {
      const eager = [];
      body.querySelectorAll('iframe:not([loading])').forEach(f => eager.push(f));
      if (eager.length) {
        fixes.push({
          id: fid(), category: 'Performance',
          label: `Add lazy-loading to ${eager.length} iframe embed(s)`,
          apply: () => { eager.forEach(f => f.setAttribute('loading', 'lazy')); }
        });
      }
    }

    // 13b. Word/Office attribute cruft anywhere in the page (paraid, paraeid,
    // data-contrast, data-ccp-props, xml:lang, w:/o:/m:/v: namespaced attrs).
    {
      const dirty = [];
      body.querySelectorAll('*').forEach(el => {
        if ([...el.attributes].some(a => WORD_ATTR.test(a.name) || /^(w|o|m|v):/i.test(a.name))) dirty.push(el);
      });
      if (dirty.length) {
        fixes.push({
          id: fid(), category: 'Hygiene',
          label: `Strip Word attribute cruft (paraid/data-contrast/xml:lang/etc.) from ${dirty.length} element(s)`,
          apply: () => { dirty.forEach(el => { [...el.attributes].forEach(a => { if (WORD_ATTR.test(a.name) || /^(w|o|m|v):/i.test(a.name)) el.removeAttribute(a.name); }); }); }
        });
      }
    }

    // 14. Full WCAG 2.1 AA pass via the shared detection engine (same rules
    // the Audit Toolkit reports in view mode — kept in sync by living in
    // rcpi-shared-core.js instead of being hand-duplicated here). A handful
    // of categories have a safe, unambiguous auto-fix; everything else is
    // review-only, same as Audit's read-only report.
    if (S) {
      try {
        const a11y = S.runA11y(body);
        a11y.issues.forEach(is => {
          // Tables: this section's own check #8 (above) already owns
          // caption + scope handling with table-aware context (which row
          // is the header row, etc.) that the shared engine can't see —
          // skip here so the same table doesn't get flagged twice.
          if (is.category === 'Tables') return;
          // Multiple <h1>s: this section's own check #7b (above) already
          // owns this with a real fix — skip so it isn't also review-flagged
          // once per extra <h1>.
          if (is.category === 'Headings' && /Multiple h1/.test(is.msg)) return;
          // lang attribute: this section's own check #8b (above) already
          // owns this with a real fix.
          if (is.category === 'Structure' && /lang attribute/.test(is.msg)) return;
          if (!is.el) { if (is.severity !== 'info') reviews.push({ category: is.category, el: null, label: is.msg }); return; }
          if (is.fix === 'add-empty-alt') {
            fixes.push({ id: fid(), category: 'Accessibility', label: `Decorative image → alt="" — "${is.msg.slice(0, 40)}"`,
              apply: () => is.el.setAttribute('alt', '') });
          } else if (is.fix === 'b-to-strong') {
            fixes.push({ id: fid(), category: 'Semantics', label: `<b> → <strong>: "${is.el.textContent.trim().slice(0, 30)}"`,
              apply: () => { const r = tinyDoc.createElement('strong'); for (const a of Array.from(is.el.attributes)) r.setAttribute(a.name, a.value); while (is.el.firstChild) r.appendChild(is.el.firstChild); is.el.replaceWith(r); } });
          } else if (is.fix === 'remove-empty') {
            fixes.push({ id: fid(), category: 'Hygiene', label: 'Remove empty paragraph (paste artefact)', apply: () => is.el.remove() });
          } else if (is.fix === 'add-new-window-note') {
            // Handled at runtime by bootstrap-custom-cleanup.js
            // (initNewTabNotes), not written into the page HTML.
          } else if (is.severity !== 'info') {
            // No safe auto-fix — surface for human review, same bucket as
            // the existing image-alt review flags above.
            reviews.push({ category: is.category, el: is.el, label: is.msg });
          }
        });
      } catch (e) { dbg('shared a11y scan failed', e); }
    }

    // 14b. Remove stored "(opens in a new tab)" screen-reader-only text from
    // links. bootstrap-custom-cleanup.js (initNewTabNotes) adds it at runtime.
    body.querySelectorAll('a .visually-hidden, a .sr-only').forEach(sp => {
      if (!/new (window|tab)|opens in (a )?new/i.test(sp.textContent)) return;
      fixes.push({ id: fid(), category: 'Links', label: `Remove stored new-tab note (added at runtime): "${(sp.closest('a').textContent || '').trim().slice(0, 30)}"`,
        apply: () => sp.remove() });
    });

    // 15. Reveal items must stay expanded (.collapse.show) while editing.
    // Only the runtime cleanup script (bootstrap-custom-cleanup.js,
    // initRevealBaseline/enforceCollapsedBaseline) is meant to collapse
    // these — for view-mode learners. Inside the editor they should always
    // be visibly open; a panel missing either class means the author sees
    // it closed/hidden and may not realise there's content underneath.
    body.querySelectorAll('.reveal-item').forEach(item => {
      const panel = item.querySelector(':scope > div[id^="reveal-"]') || item.querySelector(':scope > div.collapse') || item.querySelector(':scope > div');
      if (!panel) return;
      const missingCollapse = !panel.classList.contains('collapse');
      const missingShow = !panel.classList.contains('show');
      if (missingCollapse || missingShow) {
        const missing = [missingCollapse && '"collapse"', missingShow && '"show"'].filter(Boolean).join(' and ');
        fixes.push({
          id: fid(), category: 'Structure',
          label: `Reveal item panel missing ${missing} class → expand it for editing`,
          apply: () => { panel.classList.add('collapse', 'show'); }
        });
      }
    });

    // 16. Bare text directly inside a <div> (typically
    // <div contenteditable="true">Text<br>) -> wrap in <p>. Only runs that
    // contain a real text node are wrapped. Skipped: non-editable zones,
    // buttons/links/headings/captions/badges, and anything inside li/td/th
    // (rule 17 keeps those free of <p>).
    {
      const INLINE = /^(A|B|STRONG|EM|I|U|SPAN|SUB|SUP|CODE|MARK|SMALL|BR|ABBR|CITE|S|DEL|INS|KBD|Q)$/;
      const SKIP_ANC = 'button, a, figcaption, h1, h2, h3, h4, h5, h6, p, li, td, th, label, .deletion-guard, .btn, .badge, [data-mce-bogus]';
      const bareRuns = (div) => {
        const runs = []; let cur = [];
        const flush = () => {
          if (cur.some(n => n.textContent.trim())) runs.push(cur);
          cur = [];
        };
        div.childNodes.forEach(n => {
          if (n.nodeType === 3 || (n.nodeType === 1 && INLINE.test(n.tagName))) cur.push(n); else flush();
        });
        flush();
        return runs;
      };
      body.querySelectorAll('div').forEach(div => {
        if (div.classList.contains('deletion-guard') || div.classList.contains('btn') || div.classList.contains('badge')) return;
        if (div.closest(SKIP_ANC)) return;
        const ce = div.closest('[contenteditable]');
        if (ce && ce.getAttribute('contenteditable') === 'false') return;
        const runs = bareRuns(div);
        if (!runs.length) return;
        const sample = runs[0].map(n => n.textContent).join('').trim().slice(0, 40);
        fixes.push({
          id: fid(), category: 'Structure',
          label: `Wrap bare text in <p> (${runs.length} block${runs.length === 1 ? '' : 's'}): "${sample}"`,
          apply: () => {
            bareRuns(div).forEach(run => {
              const pEl = tinyDoc.createElement('p');
              run[0].parentNode.insertBefore(pEl, run[0]);
              run.forEach(n => pEl.appendChild(n));
              while (pEl.firstChild && pEl.firstChild.nodeName === 'BR') pEl.firstChild.remove();
              while (pEl.lastChild && pEl.lastChild.nodeName === 'BR') pEl.lastChild.remove();
            });
          }
        });
      });
    }

    // 17. A lone <p> inside <li>/<td>/<th> -> unwrap (cells and list items hold
    // bare text). Skipped when the cell has other block content, more than one
    // <p>, or the <p> carries a class.
    {
      const BLOCK = 'p, div, ul, ol, table, h1, h2, h3, h4, h5, h6, blockquote, figure, pre';
      body.querySelectorAll('li, td, th').forEach(cell => {
        const kids = [...cell.children].filter(c => c.matches(BLOCK));
        if (kids.length !== 1 || kids[0].tagName !== 'P') return;
        const pEl = kids[0];
        if (pEl.className || ![...cell.childNodes].every(n => n === pEl || (n.nodeType === 3 && !n.nodeValue.trim()) || (n.nodeType === 1 && !n.matches(BLOCK)))) return;
        if (!pEl.textContent.trim() && !pEl.querySelector('img, i, svg')) return;
        fixes.push({
          id: fid(), category: 'Structure',
          label: `Remove <p> inside <${cell.tagName.toLowerCase()}>: "${pEl.textContent.trim().slice(0, 40)}"`,
          apply: () => { while (pEl.firstChild) pEl.parentNode.insertBefore(pEl.firstChild, pEl); pEl.remove(); }
        });
      });
    }

    // 17b. Text stuck inside a locked component wrapper (cannot be typed in)
    // -> move it just outside, where it can be edited.
    {
      const stuck = [...body.querySelectorAll('p, h2, h3, h4, h5, h6, ul, ol')].filter(n => {
        const box = n.parentElement;
        return box.matches('[class*="col-"], div[contenteditable="false"]:not([class])') && isLockedBox(box)
          && !n.hasAttribute('contenteditable') && !n.querySelector('[contenteditable]')
          && !n.closest('d2l-element, [class*="d2l-cplus"], .mceNonEditable');
      });
      // Text above the component moves above it, text below moves below.
      const moves = stuck.map(n => {
        let prev = n.previousElementSibling;
        while (prev && stuck.includes(prev)) prev = prev.previousElementSibling;
        return { n, before: !prev };
      });
      // Applied one at a time, so below-moves run last-first to keep their order.
      [...moves.filter(m => m.before), ...moves.filter(m => !m.before).reverse()].forEach(({ n, before }) => {
        fixes.push({
          id: fid(), category: 'Structure',
          label: `Move text that cannot be edited out of its component: "${n.textContent.trim().slice(0, 40) || '(blank)'}"`,
          apply: () => {
            if (!n.isConnected) return;
            const anchor = insertAnchor(n.parentElement, before);
            anchor.parentNode.insertBefore(n, before ? anchor : anchor.nextSibling);
          }
        });
      });
    }

    // 18. Attribute-less wrapper <div>s (pasted HTML). A <div> with no attributes
    // whose descendants carry no class/id (so it is not a block-builder wrapper)
    // is unwrapped, children kept. Aggregated into one toggle.
    {
      const plain = [...body.querySelectorAll('div')].filter(d => {
        if (d.attributes.length) return false;
        if (d.closest('.mceNonEditable, d2l-element, [class*="d2l-cplus"]')) return false;
        if (d.querySelector('[class], [id]')) return false;
        return !!(d.textContent.trim() || d.querySelector('img, i, svg'));
      });
      if (plain.length) {
        fixes.push({
          id: fid(), category: 'Structure',
          label: `Remove ${plain.length} unneeded wrapper <div>${plain.length === 1 ? '' : 's'} (no class/id)`,
          apply: () => {
            plain.slice().reverse().forEach(d => {
              if (!d.parentNode) return;
              while (d.firstChild) d.parentNode.insertBefore(d.firstChild, d);
              d.remove();
            });
          }
        });
      }
    }

    // 18b. A reflection textarea (textarea.reflection-text) with no .reflection /
    // .prompt-box / .worksheet wrapper never gets Copy / Save / Reset buttons,
    // because fixes 19 and 20 and the runtime all start from those wrappers.
    // Wrap the textarea and the heading / paragraphs just above it in
    // <div class="reflection" data-reflection data-title>. Run Apply again
    // afterwards so fix 20 can add the button row.
    {
      const orphans = [...body.querySelectorAll('textarea.reflection-text')]
        .filter(t => !t.closest('.reflection, .prompt-box, .worksheet'));
      orphans.forEach(t => {
        const host = t.parentElement && t.parentElement.closest('[contenteditable="true"]');
        if (!host) return;
        let end = t;
        while (end.parentNode && end.parentNode !== host) end = end.parentNode;
        if (end.parentNode !== host) return;
        let start = end;
        while (start.previousElementSibling && /^(P|H[1-6]|UL|OL|BLOCKQUOTE)$/.test(start.previousElementSibling.tagName)) start = start.previousElementSibling;
        const heading = [start, ...(function () { const a = []; let e = start; while (e && e !== end) { e = e.nextElementSibling; if (e) a.push(e); } return a; })()]
          .find(e => /^H[1-6]$/.test(e.tagName));
        const title = heading ? heading.textContent.trim() : '';
        fixes.push({
          id: fid(), category: 'Structure',
          label: `Reflection textarea${title ? ` "${title.slice(0, 30)}"` : ''} has no .reflection wrapper → wrap it`,
          apply: () => {
            if (!start.parentNode || start.parentNode !== end.parentNode) return;
            const used = new Set([...body.querySelectorAll('[data-reflection]')].map(b => b.getAttribute('data-reflection')));
            let i = 1;
            while (used.has('reflection-' + i)) i++;
            const wrap = start.ownerDocument.createElement('div');
            wrap.className = 'reflection';
            wrap.setAttribute('data-reflection', 'reflection-' + i);
            if (title) wrap.setAttribute('data-title', title);
            start.parentNode.insertBefore(wrap, start);
            let n = start;
            while (n) {
              const next = n === end ? null : n.nextSibling;
              wrap.appendChild(n);
              n = next;
            }
          }
        });
      });
    }

    // 19. Worksheet / prompt / reflection blocks need a unique data-worksheet /
    // data-prompt / data-reflection id: the runtime keys localStorage on it, so a
    // missing or repeated id makes blocks overwrite each other's saved text.
    // The first block keeps its id; later duplicates get a numeric suffix.
    // Renaming resets any text a learner already saved for that block.
    [['.worksheet', 'data-worksheet', 'worksheet'], ['.prompt-box', 'data-prompt', 'prompt'], ['.reflection', 'data-reflection', 'reflection']].forEach(([sel, attr, base]) => {
      const blocks = [...body.querySelectorAll(sel)];
      const used = new Set(blocks.map(b => (b.getAttribute(attr) || '').trim()).filter(Boolean));
      const seen = new Set();
      blocks.forEach(b => {
        const cur = (b.getAttribute(attr) || '').trim();
        if (cur && !seen.has(cur)) { seen.add(cur); return; }
        fixes.push({
          id: fid(), category: 'Structure',
          label: cur ? `Duplicate ${attr} "${cur}" → make unique` : `Missing ${attr} → add unique id`,
          apply: () => {
            const stem = cur || base;
            let i = cur ? 2 : 1;
            while (used.has(stem + '-' + i)) i++;
            const next = stem + '-' + i;
            used.add(next);
            b.setAttribute(attr, next);
          }
        });
      });
    });

    // 20. Input blocks (reflection / prompt box / worksheet): replace the single
    // Save button with a Copy / Save to Word / Reset row written into the page
    // markup. Ticked by default. The learner-view runtime adds these buttons
    // itself, so this is about storing them in the page HTML (visible in edit
    // view, no reliance on the runtime). Set defaultOff: true on the fix to
    // make it start unticked (the preview supports it).
    // Buttons carry data-bb-action (no new classes, so validate_pages.py's
    // class check is unaffected) and the runtime moves them into its own
    // full-width row.
    {
      const BTN_SEL = {
        copy: '[data-bb-action="copy"], .bb-copy, .prompt-copy',
        export: '[data-bb-action="export"], .bb-export, .prompt-export, .worksheet-export',
        reset: '[data-bb-action="reset"], .bb-reset, .prompt-reset, .worksheet-reset'
      };
      body.querySelectorAll('.reflection, .prompt-box, .worksheet').forEach(block => {
        if (!block.querySelector('textarea')) return;
        const hasAll = Object.values(BTN_SEL).every(s => block.querySelector(s));
        if (hasAll) return;
        const kind = block.matches('.worksheet') ? 'worksheet' : block.matches('.prompt-box') ? 'prompt box' : 'reflection';
        const resetLabel = kind === 'worksheet' ? 'Reset table' : kind === 'prompt box' ? 'Reset to original' : 'Reset';
        const heading = block.querySelector('.reflection-title, h2, h3, caption, p');
        const hint = ((heading && heading.textContent) || '').trim().slice(0, 30);
        fixes.push({
          id: fid(), category: 'Structure',
          label: `${kind[0].toUpperCase() + kind.slice(1)}${hint ? ` "${hint}"` : ''}: replace Save button with Copy / Save to Word / Reset`,
          apply: () => {
            const doc = block.ownerDocument;
            const olds = [...new Set([
              ...Object.values(BTN_SEL).flatMap(s => [...block.querySelectorAll(s)]),
              ...block.querySelectorAll('.save-reflection')
            ])];

            const mk = (action, label, cls) => {
              const b = doc.createElement('button');
              b.type = 'button';
              b.className = cls;
              b.setAttribute('data-bb-action', action);
              b.setAttribute('style', 'flex:1 1 9rem;width:auto;margin:0;padding:0.625rem 1rem;font-size:1rem;');
              b.textContent = label;
              return b;
            };
            const row = doc.createElement('div');
            row.setAttribute('style', 'display:flex;flex-wrap:wrap;gap:0.5rem;width:100%;');
            row.appendChild(mk('copy', 'Copy to clipboard', 'btn btn-primary'));
            // keep .save-reflection on a reflection's export button so
            // anything that looks for it still finds it
            row.appendChild(mk('export', 'Save to Word Document',
              kind === 'reflection' ? 'btn btn-primary save-reflection' : 'btn btn-primary'));
            row.appendChild(mk('reset', resetLabel, 'btn btn-outline-primary'));

            if (olds.length) {
              const first = olds[0];
              let host = first.parentNode;
              const onlyButtons = host !== block &&
                [...host.children].every(c => olds.includes(c)) &&
                host.textContent.replace(/\s+/g, '') === olds.map(o => o.textContent).join('').replace(/\s+/g, '');
              if (onlyButtons) {
                host.parentNode.insertBefore(row, host);
                host.remove();
              } else {
                first.parentNode.insertBefore(row, first);
                olds.forEach(o => o.remove());
              }
            } else {
              const anchor = block.matches('.worksheet')
                ? (block.querySelector('.table-responsive') || block.querySelector('table'))
                : [...block.querySelectorAll('textarea')].pop();
              if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(row, anchor.nextSibling);
              else block.appendChild(row);
            }
          }
        });
      });
    }

        // 21. Tables: strip inline width/height (styles + attributes) and make sure
    // every table sits inside .table-responsive.
    {
      const SIZE_PROPS = ['width', 'height', 'min-width', 'max-width', 'min-height', 'max-height'];
      const TBL_SEL = 'table, colgroup, col, thead, tbody, tfoot, tr, td, th';
      const sized = [...body.querySelectorAll(TBL_SEL)].filter(el =>
        el.hasAttribute('width') || el.hasAttribute('height') ||
        SIZE_PROPS.some(p => el.style.getPropertyValue(p)));
      if (sized.length) {
        fixes.push({
          id: fid(), category: 'Tables',
          label: `Remove inline width/height from ${sized.length} table element(s)`,
          apply: () => sized.forEach(el => {
            SIZE_PROPS.forEach(p => el.style.removeProperty(p));
            el.removeAttribute('width');
            el.removeAttribute('height');
            if (!el.getAttribute('style')) el.removeAttribute('style');
            el.removeAttribute('data-mce-style');
          })
        });
      }
      const unwrapped = [...body.querySelectorAll('table')].filter(t => !t.closest('.table-responsive'));
      if (unwrapped.length) {
        fixes.push({
          id: fid(), category: 'Tables',
          label: `Wrap ${unwrapped.length} table(s) in .table-responsive`,
          apply: () => unwrapped.forEach(t => {
            const w = tinyDoc.createElement('div');
            w.className = 'table-responsive';
            t.parentNode.insertBefore(w, t);
            w.appendChild(t);
          })
        });
      }
    }

    // 22. Header images are always decorative: .header-image-wrapper and its img
    //     both get class "decorative", and the img gets alt="".
    {
      const wrappers = [...body.querySelectorAll('.header-image-wrapper')];
      const needs = wrappers.filter(w => {
        const img = w.querySelector('img');
        return !w.classList.contains('decorative') ||
          (img && (!img.classList.contains('decorative') || img.getAttribute('alt') !== ''));
      });
      if (needs.length) {
        fixes.push({
          id: fid(), category: 'Accessibility',
          label: `Mark ${needs.length} header image(s) as decorative`,
          apply: () => needs.forEach(w => {
            w.classList.add('decorative');
            const img = w.querySelector('img');
            if (img) { img.classList.add('decorative'); img.setAttribute('alt', ''); }
          })
        });
      }
    }

    // Expansion point: anything registered via RCPIShared.registerFixCheck()
    // elsewhere gets merged in here automatically — add new fixes without
    // touching this function.
    if (S) {
      try {
        S.runCustomFixChecks({ body, ed: getTinyEditor(), doc: root ? body.ownerDocument : tinyDoc }).forEach(f => {
          fixes.push({ id: fid(), category: f.category || 'Custom', label: f.label, apply: f.apply });
        });
      } catch (e) { dbg('custom fix checks failed', e); }
    }

    // Saved replacement rules (Replaces tab): each ticked rule with matches is a fix.
    try {
      loadRules().filter(r => r.enabled).forEach(r => {
        const res = runRule(r, body, true);
        if (res.error) { reviews.push({ category: 'Replacements', el: null, label: `Rule "${r.name || ruleSummary(r)}" is invalid: ${res.error}` }); return; }
        if (res.count) fixes.push({
          id: fid(), category: 'Replacements',
          label: `${r.name || ruleSummary(r)}: ${res.count} match(es)${res.skipped ? ` (${res.skipped} skipped)` : ''}`,
          apply: (b) => { runRule(r, b || body, false); }
        });
      });
    } catch (e) { dbg('replacement rules failed', e); }

    return { fixes, reviews };
  }

  function showFixPreview() {
    syncTinyRefs();
    const scan = scanFixIssues();
    if (!scan) { toast('Editor API unavailable — cannot scan', 'error'); return; }
    const { fixes, reviews } = scan;

    if (!fixes.length && !reviews.length) {
      toast('✓ No issues found — page looks clean', 'success');
      return;
    }

    const byCat = (arr) => {
      const g = {};
      arr.forEach(x => { (g[x.category] = g[x.category] || []).push(x); });
      return g;
    };

    let html = '';
    if (fixes.length) {
      html += `<div class="bb-fix-sec-h">Available fixes (${fixes.length}) — ticked ones will be applied, untick to skip:</div>`;
      const groups = byCat(fixes);
      Object.keys(groups).forEach(cat => {
        html += `<div class="bb-fix-cat">${escapeHtml(cat)}</div>`;
        groups[cat].forEach(f => {
          html += `<label class="bb-fix-row"><input type="checkbox" class="bb-fix-chk" data-fix="${f.id}"${f.defaultOff ? '' : ' checked'}> <span>${escapeHtml(f.label)}</span></label>`;
        });
      });
    }
    if (reviews.length) {
      html += `<div class="bb-fix-sec-h bb-fix-sec-review">Needs your attention (${reviews.length}) — no automatic fix:</div>`;
      const groups = byCat(reviews);
      Object.keys(groups).forEach(cat => {
        html += `<div class="bb-fix-cat">${escapeHtml(cat)}</div>`;
        groups[cat].forEach((r, i) => {
          const rid = 'rv' + i + '-' + cat.replace(/\s/g, '');
          r._rid = rid;
          html += `<div class="bb-fix-row bb-fix-review"><span>${escapeHtml(r.label)}</span>${r.el ? ` <button class="bb-fix-goto" data-rid="${rid}">↗</button>` : ''}</div>`;
        });
      });
    }
    html += `<div class="bb-fix-actions"><button id="bb-fix-apply" class="bb-btn bb-btn-img">Apply ticked fixes</button> <button id="bb-fix-apply-next" class="bb-btn bb-btn-img" title="Apply ticked fixes, save this page, and jump to the next item in the course TOC">✅➡️ Apply, save &amp; next</button> <button id="bb-fix-cancel" class="bb-btn bb-btn-goto">Close</button></div>`;

    showModal('Page check & fix', html);

    const modal = document.getElementById('bb-modal');
    if (!modal) return;

    modal.querySelectorAll('.bb-fix-goto').forEach(btn => {
      btn.addEventListener('click', () => {
        const rid = btn.getAttribute('data-rid');
        const r = reviews.find(x => x._rid === rid);
        if (r && r.el) { try { r.el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {} }
      });
    });

    const cancel = modal.querySelector('#bb-fix-cancel');
    if (cancel) cancel.addEventListener('click', () => modal.remove());

    // Shared by both action buttons: applies whichever fixes are ticked and
    // returns how many were attempted plus whether the write succeeded.
    function applyTickedFixes() {
      const chosen = new Set();
      modal.querySelectorAll('.bb-fix-chk:checked').forEach(c => chosen.add(c.getAttribute('data-fix')));
      const toApply = fixes.filter(f => chosen.has(f.id));
      if (!toApply.length) return { applied: 0, ok: true };
      const didWrite = tinyWrite((ed) => {
        const b = ed.getBody();
        toApply.forEach(f => { try { f.apply(b); } catch (err) { dbg('fix failed', f.label, err); } });
      }, 'apply page fixes', { ungated: true });
      return { applied: toApply.length, ok: didWrite };
    }

    const applyBtn = modal.querySelector('#bb-fix-apply');
    if (applyBtn) applyBtn.addEventListener('click', () => {
      const { applied, ok } = applyTickedFixes();
      modal.remove();
      if (!applied) { toast('No fixes ticked', 'warn'); return; }
      if (ok) {
        toast(`✓ Applied ${applied} fix${applied > 1 ? 'es' : ''}`, 'success');
        scheduleAudit();
        refreshComponentList();
      } else {
        toast('Editor API unavailable — could not apply', 'error');
      }
    });

    const applyNextBtn = modal.querySelector('#bb-fix-apply-next');
    if (applyNextBtn) applyNextBtn.addEventListener('click', () => {
      const ed = getTinyEditor();
      if (!ed) { toast('Editor not found', 'error'); return; }
      // Re-run the scan on a copy of the page and apply the ticked fixes to it.
      const ticked = new Set([...modal.querySelectorAll('.bb-fix-chk:checked')].map(c => c.getAttribute('data-fix')));
      const chosen = fixes.filter(f => ticked.has(f.id));
      const before = ed.getBody();
      const copy = copyBody(before);
      const copyScan = scanFixIssues(copy);
      const failed = [];
      chosen.forEach(f => {
        const twin = copyScan && copyScan.fixes.find(x => x.id === f.id && x.label === f.label);
        if (!twin) { failed.push(f.label); return; }
        try { twin.apply(copy); } catch (err) { failed.push(f.label); }
      });
      const notes = chosen.map(f => f.label);
      if (!chosen.length) notes.push('No fixes ticked. The page will be saved as it is.');
      failed.forEach(l => notes.push('Could not preview: ' + l));
      showChangePreview({
        title: 'Preview: apply, save and next',
        before, after: copy, notes,
        confirmLabel: 'Apply, save and next',
        onConfirm: applyAndNext
      });
    });

    function applyAndNext() {
      const { applied, ok } = applyTickedFixes();
      if (applied && !ok) { toast('Editor API unavailable — could not apply fixes', 'error'); return; }
      if (applied) {
        toast(`✓ Applied ${applied} fix${applied > 1 ? 'es' : ''} — saving & moving on`, 'success');
        scheduleAudit();
        refreshComponentList();
      }
      modal.remove();
      SaveNext.saveAndNext(applyNextBtn);
    }
  }

  // The 🔧 button / shortcut now opens the preview-first flow.
  function runFixPage() { showFixPreview(); }

  // ── legacy (unused): kept temporarily for reference, not called ─────────────
  function runFixPageLegacy() {
    const report = { fixed: [], review: [] };

    const didWrite = tinyWrite((ed) => {
      const body = ed.getBody();

      // 1. Duplicate ids -> suffix later duplicates to make them unique.
      const seen = new Map();
      body.querySelectorAll('[id]').forEach(el => {
        const id = el.id;
        if (!seen.has(id)) { seen.set(id, el); return; }
        // duplicate: re-id this one and fix its internal references within its
        // nearest component/row so wiring stays consistent.
        const scope = el.closest('.row.wysiwyg-mode') || body;
        const newId = id + '-' + Math.random().toString(36).slice(2, 6);
        scope.querySelectorAll(`[data-bs-target="#${cssEsc(id)}"]`).forEach(r => r.setAttribute('data-bs-target', '#' + newId));
        scope.querySelectorAll(`[aria-controls="${cssEsc(id)}"]`).forEach(r => r.setAttribute('aria-controls', newId));
        scope.querySelectorAll(`[aria-labelledby="${cssEsc(id)}"]`).forEach(r => r.setAttribute('aria-labelledby', newId));
        el.id = newId;
        report.fixed.push(`Duplicate id "${id}" → made unique`);
      });

      // 2. Single-item accordion with an "Open All" button -> remove the button.
      // (Open All only makes sense with 2+ items.) Skip transcript accordions.
      body.querySelectorAll('.accordion:not(.transcript)').forEach(acc => {
        const items = acc.querySelectorAll('.accordion-item').length;
        if (items <= 1) {
          // the toggle button is a sibling above, in a d-flex wrapper
          const wrap = acc.parentElement && acc.parentElement.querySelector('.d-flex.justify-content-end');
          const btn = acc.parentElement && acc.parentElement.querySelector(`.accordion-toggle-button[data-accordion-id="${cssEsc(acc.id)}"]`);
          if (btn) {
            const container = btn.closest('.d-flex.justify-content-end') || btn;
            container.remove();
            report.fixed.push('Removed "Open All" from a single-item accordion');
          }
        }
      });

      // 3. Transcript accordions should never have an Open All button.
      body.querySelectorAll('.accordion.transcript').forEach(acc => {
        const btn = acc.parentElement && acc.parentElement.querySelector('.accordion-toggle-button');
        if (btn) {
          (btn.closest('.d-flex.justify-content-end') || btn).remove();
          report.fixed.push('Removed "Open All" from a transcript accordion');
        }
      });

      // 4. Carousels: repair indicator aria-controls / slide-to / labels and slide
      // ids so they all reference the carousel's real id.
      body.querySelectorAll('.text-carousel, .image-carousel').forEach(car => {
        const wrapper = car.classList.contains('carousel') ? car : car.querySelector('.carousel');
        resequenceCarousel(wrapper || car);
        report.fixed.push('Re-synced carousel indicators & slide labels');
      });

      // 5. Image accessibility review (report only — needs human judgement).
      body.querySelectorAll('img').forEach(img => {
        const figure = img.closest('figure');
        const hasCaption = !!(figure && figure.querySelector('figcaption'));
        const isDecorative = (figure && figure.classList.contains('decorative')) || img.classList.contains('decorative');
        const alt = img.getAttribute('alt');
        const src = img.getAttribute('src') || '';
        const placeholder = /placehold/i.test(src);

        if (isDecorative) {
          // decorative -> must have alt="" ; auto-fix that (safe).
          if (alt !== '') { img.setAttribute('alt', ''); report.fixed.push('Decorative image → alt=""'); }
        } else if (!hasCaption && (alt === '' || alt == null)) {
          report.review.push('Informative image has no caption AND empty/no alt — add a caption or alt text' + (placeholder ? ' (placeholder image)' : ''));
        } else if (hasCaption && alt && alt !== 'REQUIRED' && alt.trim() === (figure.querySelector('figcaption')?.textContent || '').trim()) {
          report.review.push('Image alt duplicates its caption — consider alt="" to avoid double-reading');
        } else if (alt === 'REQUIRED') {
          report.review.push('Image still has placeholder alt "REQUIRED" — set real alt or make decorative');
        }
      });
    }, 'fix page', { ungated: true });

    // Show the report
    if (!didWrite) { toast('Editor API unavailable — cannot run fix', 'error'); return; }
    scheduleAudit();
    refreshComponentList();
    showFixReport(report);
  }

  function showFixReport(report) {
    const total = report.fixed.length + report.review.length;
    if (total === 0) { toast('✓ No issues found — page looks clean', 'success'); return; }

    // De-duplicate repetitive messages with counts.
    const summarize = (arr) => {
      const counts = {};
      arr.forEach(m => { counts[m] = (counts[m] || 0) + 1; });
      return Object.entries(counts).map(([m, n]) => n > 1 ? `${m} ×${n}` : m);
    };
    const fixed = summarize(report.fixed);
    const review = summarize(report.review);

    let html = '';
    if (fixed.length) html += `<div style="font-weight:700;color:#198754;margin-bottom:4px;">Auto-fixed (${report.fixed.length}):</div><ul style="margin:0 0 8px;padding-left:18px;">${fixed.map(m => `<li>${escapeHtml(m)}</li>`).join('')}</ul>`;
    if (review.length) html += `<div style="font-weight:700;color:#fd7e14;margin-bottom:4px;">Needs your review (${report.review.length}):</div><ul style="margin:0;padding-left:18px;">${review.map(m => `<li>${escapeHtml(m)}</li>`).join('')}</ul>`;

    showModal('Page check & fix', html);
    toast(`Fixed ${report.fixed.length}, ${report.review.length} need review`, report.review.length ? 'warn' : 'success');
  }

  // Minimal modal for the fix report.
  function showModal(title, bodyHTML) {
    const old = document.getElementById('bb-modal');
    if (old) old.remove();
    const overlay = document.createElement('div');
    overlay.id = 'bb-modal';
    overlay.innerHTML = `
      <div class="bb-modal-card">
        <div class="bb-modal-head">${escapeHtml(title)}<button class="bb-modal-x">×</button></div>
        <div class="bb-modal-body">${bodyHTML}</div>
      </div>`;
    overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
    overlay.querySelector('.bb-modal-x').addEventListener('click', () => overlay.remove());
    document.body.appendChild(overlay);
  }

  // ─── CONTENT AUDIT ─────────────────────────────────────────────────────────
  function runAudit() {
    if (!tinyDoc) return { issues: [], warnings: 0, errors: 0 };
    const issues = [];

    // Images missing alt
    tinyDoc.querySelectorAll('img').forEach(img => {
      if (!img.hasAttribute('alt')) {
        issues.push({ type: 'error', el: img, msg: 'Image has no alt attribute' });
      } else if (img.alt.trim() === '' && !img.closest('.decorative')) {
        // blank alt is fine for decorative; flag if not inside .decorative
        if (!img.classList.contains('decorative') && !img.closest('figure.decorative')) {
          issues.push({ type: 'warn', el: img, msg: 'Image has empty alt. Mark it as decorative if that is intended' });
        }
      } else if (/\.(png|jpg|jpeg|gif|webp|svg)$/i.test(img.alt)) {
        issues.push({ type: 'warn', el: img, msg: `Alt text looks like a filename: "${img.alt}"` });
      }
    });

    // Empty headings
    tinyDoc.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach(h => {
      if (h.textContent.trim() === '') {
        issues.push({ type: 'error', el: h, msg: `Empty ${h.tagName.toLowerCase()} heading` });
      }
    });

    // Fake headings (short <p> that is entirely bold/strong)
    tinyDoc.querySelectorAll('p').forEach(p => {
      const text = p.textContent.trim();
      if (!text) return;
      const inner = p.innerHTML.trim();
      if (text.length < 80 && (inner.startsWith('<strong>') || inner.startsWith('<b>'))) {
        const strongText = p.querySelector('strong, b');
        if (strongText && strongText.textContent.trim() === text) {
          issues.push({ type: 'warn', el: p, msg: 'Possible fake heading. Consider using a real h2 or h3' });
        }
      }
    });

    // Non-descriptive links
    const badLinkText = ['click here','here','read more','more','link','this','learn more','see here','source','article'];
    tinyDoc.querySelectorAll('a[href]').forEach(a => {
      const t = a.textContent.trim().toLowerCase();
      if (badLinkText.includes(t)) {
        issues.push({ type: 'warn', el: a, msg: `Non-descriptive link text: "${a.textContent.trim()}"` });
      }
    });

    // Broken Bootstrap icon classes (bi class present but bi-* absent)
    tinyDoc.querySelectorAll('i.bi').forEach(i => {
      const hasBiIcon = [...i.classList].some(c => c.startsWith('bi-'));
      if (!hasBiIcon) {
        issues.push({ type: 'error', el: i, msg: 'Bootstrap icon element missing bi-* class' });
      }
    });

    // Empty accordion headers
    tinyDoc.querySelectorAll('.accordion-button span[contenteditable]').forEach(span => {
      if (!span.textContent.trim()) {
        issues.push({ type: 'warn', el: span, msg: 'Accordion item has empty heading' });
      }
    });

    // Empty tab labels
    tinyDoc.querySelectorAll('.nav-link span[contenteditable], .nav-link').forEach(el => {
      const t = el.textContent.trim();
      if (!t || t === 'Tab') {
        issues.push({ type: 'warn', el, msg: 'Tab label appears empty or default' });
      }
    });

    const errors   = issues.filter(i => i.type === 'error').length;
    const warnings = issues.filter(i => i.type === 'warn').length;
    return { issues, errors, warnings };
  }

  // ─── NEW ITEM HTML GENERATORS ───────────────────────────────────────────────
  // These mirror the utils.js addXxx functions but return HTML string (no DOM side-effects)

  function genAccordionItem(parentId, index) {
    const id = `${parentId}-item-${index}`;
    return `<div class="accordion-item">
  <div class="accordion-header" role="heading" aria-level="3">
    <div class="deletion-guard" contenteditable="true"></div>
    <h3>
      <button class="accordion-button collapsed" type="button"
              data-bs-toggle="collapse" data-bs-target="#${id}"
              aria-expanded="false" aria-controls="${id}" contenteditable="false">
        <span contenteditable="true">New Item </span>
      </button>
    </h3>
  </div>
  <div id="${id}" class="accordion-collapse collapse show">
    <div class="deletion-guard" contenteditable="true"></div>
    <div class="accordion-body">
      <div contenteditable="false"><div contenteditable="true"><p>Content </p></div></div>
    </div>
  </div>
</div>`;
  }

  function genNumberedAccordionItem(parentId, index) {
    const id = `${parentId}-item-${index}`;
    return `<div class="accordion-item">
  <div class="deletion-guard" contenteditable="true"></div>
  <h3 class="accordion-header" role="heading" aria-level="3">
    <button class="accordion-button collapsed" type="button"
            data-bs-toggle="collapse" data-bs-target="#${id}"
            aria-expanded="false" aria-controls="${id}" contenteditable="false">
      <span contenteditable="true">New Item </span>
    </button>
  </h3>
  <div id="${id}" class="accordion-collapse collapse show">
    <div class="deletion-guard" contenteditable="true"></div>
    <div class="accordion-body">
      <div contenteditable="false"><div contenteditable="true"><p>Content </p></div></div>
    </div>
  </div>
</div>`;
  }

  function genIconAccordionItem(parentId, index) {
    const collapseId = `${parentId}-collapse-${index}`;
    const headerId   = `${parentId}-header-${index}`;
    return `<div class="accordion-item">
  <div class="deletion-guard" contenteditable="true"></div>
  <h3 class="accordion-header" role="heading" aria-level="3" id="${headerId}">
    <button class="accordion-button collapsed d-flex align-items-center gap-2 icon-header"
            type="button" data-bs-toggle="collapse" data-bs-target="#${collapseId}"
            aria-expanded="false" aria-controls="${collapseId}" contenteditable="false">
      <i class="bi bi-star-fill icon"></i>
      <span contenteditable="true">New Item </span>
    </button>
  </h3>
  <div id="${collapseId}" class="accordion-collapse collapse show" aria-labelledby="${headerId}">
    <div class="deletion-guard" contenteditable="true"></div>
    <div class="accordion-body">
      <div contenteditable="false"><div contenteditable="true"><p>Content </p></div></div>
    </div>
  </div>
</div>`;
  }

  function genVerticalTabItem(parentId, index) {
    const tabId     = `${parentId}-vtab-${index}`;
    const contentId = `${parentId}-vtab-${index}-content`;
    return {
      nav: `<li class="nav-item" role="presentation">
  <button class="nav-link" id="${tabId}-tab" data-bs-toggle="tab" data-bs-target="#${contentId}"
          role="tab" aria-controls="${contentId}" aria-selected="false" type="button">
    <span class="deletion-guard" contenteditable="true"></span>
    <span contenteditable="true">New Tab</span>
    <span class="deletion-guard" contenteditable="true"></span>
  </button>
</li>`,
      content: `<div class="tab-pane" id="${contentId}" role="tabpanel" aria-labelledby="${tabId}-tab">
  <div class="deletion-guard" contenteditable="true"></div>
  <div contenteditable="true"><h3>New Tab </h3><p>Content </p></div>
  <div class="deletion-guard" contenteditable="true"></div>
</div>`
    };
  }

  function genCarouselSlide(parentId, index) {
    return `<div class="carousel-item${index === 0 ? ' active' : ''}" id="${parentId}-item-${index}" role="tabpanel"
     aria-roledescription="slide" aria-label="${index + 1} of ?">
  <div class="deletion-guard" contenteditable="true"></div>
  <div class="carousel-image" contenteditable="false">
    <div contenteditable="true">
      <img src="https://placehold.co/600x400/EEE/31343C?text=Image" alt="" class="d-block w-100">
    </div>
  </div>
  <div class="deletion-guard" contenteditable="true"></div>
  <div class="carousel-caption d-md-block" contenteditable="false">
    <div contenteditable="true"><h3>Heading </h3><p>Caption </p></div>
  </div>
  <div class="deletion-guard" contenteditable="true"></div>
</div>`;
  }

  function genTextCarouselSlide(parentId, index) {
    return `<div class="carousel-item${index === 0 ? ' active' : ''}" id="${parentId}-item-${index}" role="tabpanel"
     aria-roledescription="slide" aria-label="${index + 1} of ?">
  <div class="deletion-guard" contenteditable="true"></div>
  <div class="text-carousel-content">
    <div contenteditable="true"><h3>New Slide </h3><p>Content </p></div>
  </div>
  <div class="deletion-guard" contenteditable="true"></div>
</div>`;
  }

  function genRevealItem() {
    const id = uid('reveal');
    return `<div class="reveal-container mb-4">
  <button class="btn btn-secondary reveal-button" id="reveal-button-${id}" type="button"
          data-bs-toggle="collapse" data-bs-target="#reveal-${id}"
          aria-expanded="true" aria-controls="reveal-${id}" contenteditable="false">
    <span contenteditable="true">Reveal</span>
  </button>
  <div class="row wysiwyg-mode">
    <div class="reveal-item">
      <div class="collapse show" id="reveal-${id}" role="region" aria-labelledby="reveal-button-${id}">
        <div contenteditable="false"><div contenteditable="true"><p>Content </p></div></div>
      </div>
    </div>
  </div>
</div>`;
  }

  function genRevealTableRow() {
    const id = uid('tableReveal');
    return `<tr>
  <td contenteditable="false" class="flex-column">
    <div contenteditable="true">Content</div>
    <button class="btn btn-secondary mt-2 mx-auto" type="button" id="cell-button-${id}"
            data-bs-toggle="collapse" data-bs-target="#cell-${id}"
            aria-expanded="true" aria-controls="cell-${id}" contenteditable="false">
      <span contenteditable="true">Reveal</span>
    </button>
  </td>
  <td>
    <div class="collapse table-collapse show" id="cell-${id}" role="region" aria-labelledby="cell-button-${id}">
      <div contenteditable="false"><div contenteditable="true">Reveal Content </div></div>
    </div>
  </td>
</tr>`;
  }

  function genIconListItem() {
    return `<li contenteditable="true">
  <i class="bi bi-check-circle-fill" aria-hidden="true" contenteditable="false"></i>New Item 
</li>`;
  }

  // Standard non-decorative figcaption content: editable caption text, plus a
  // dedicated license line styled by CSS (.image-license) instead of ad hoc
  // inline font-size spans. Add this CSS rule to bootstrap.css:
  //   .image-license { display: block; font-size: 16px; }
  // (display:block puts it on its own line without a manual <br>.)
  function captionHTML(text) {
    return `<span contenteditable="true">${text}<span class="image-license">License / attribution </span></span>`;
  }

  // Image placeholder (to replace an icon context)
  function genImagePlaceholder() {
    return `<figure class="">
  <div class="image-container" style="position: relative;" contenteditable="false">
    <img src="https://placehold.co/1920x1080/EEE/31343C" alt="ALT TEXT NEEDED" class="img-fluid">
  </div>
  <figcaption contenteditable="false">${captionHTML('Caption ')}</figcaption>
</figure>`;
  }

  // ─── INSERT COMPONENT LIBRARY ───────────────────────────────────────────────
  // Each shell builder returns a COMPLETE new row (already passed through
  // TPL.wrapRow) ready to be placed as a sibling row. Markup is sourced from RCPI-BS-Block-Builder.html
  // / utils.js ground truth, reusing the existing per-item generators for the
  // first item of multi-item components.

  function shellColumns2() {
    return TPL.wrapRow(`<div class="columns-2" contenteditable="false">
  <div class="col-12 col-sm-6"><div contenteditable="true"><p>Content </p></div></div>
  <div class="col-12 col-sm-6"><div contenteditable="true"><p>Content </p></div></div>
</div>`);
  }

  function shellColumns2NoLine() {
    return TPL.wrapRow(`<div class="columns-2-no-line" contenteditable="false">
  <div class="col-12 col-sm-6"><div contenteditable="true"><p>Content </p></div></div>
  <div class="col-12 col-sm-6"><div contenteditable="true"><p>Content </p></div></div>
</div>`);
  }

  function shellColumns3() {
    return TPL.wrapRow(`<div class="columns-3" contenteditable="false">
  <div class="col-12 col-md-4"><div contenteditable="true"><p>Content </p></div></div>
  <div class="col-12 col-md-4"><div contenteditable="true"><p>Content </p></div></div>
  <div class="col-12 col-md-4"><div contenteditable="true"><p>Content </p></div></div>
</div>`);
  }

  function shellLargeNumberList() {
    return TPL.wrapRow(`<div contenteditable="false">
  <ol class="large-number" contenteditable="true">
    <li contenteditable="true">Item </li>
    <li contenteditable="true">Item </li>
  </ol>
</div>`);
  }

  function shellIconList() {
    return TPL.wrapRow(`<div class="col-12"><div contenteditable="false">
  <ul class="icon-list" contenteditable="true">${genIconListItem()}</ul>
</div></div>`);
  }

  function shellImagePlaceholder() {
    return TPL.wrapRow(`<div class="col-12"><div class="figure-wrapper">
  <figure class="wysiwyg-mode" contenteditable="false">
    <div class="image-container" contenteditable="true">
      <img src="https://placehold.co/1920x1080/EEE/31343C" alt="REQUIRED" class="img-fluid">
    </div>
    <figcaption contenteditable="false">${captionHTML('Caption ')}</figcaption>
  </figure>
</div></div>`);
  }

  function shellDecorativeImagePlaceholder() {
    return TPL.wrapRow(`<div class="col-12"><div class="figure-wrapper">
  <figure class="decorative" contenteditable="false">
    <div class="image-container" contenteditable="true">
      <img src="https://placehold.co/1920x1080/EEE/31343C" alt="" class="img-fluid">
    </div>
  </figure>
</div></div>`);
  }

  function shellImageTextLeft()  { return TPL.wrapRow(TPL.colImageText('Content ')); }
  function shellImageTextRight() { return TPL.wrapRow(TPL.colTextImage('Content ')); }
  function shellIconTextLeft()   { return TPL.wrapRow(TPL.colIconText('Content ')); }
  function shellIconTextRight()  { return TPL.wrapRow(TPL.colTextIcon('Content ')); }

  function shellCard(variant)  { return TPL.wrapRow(TPL.card(variant, 'Content ')); }
  function shellIconCard(variant) { return TPL.wrapRow(TPL.iconCard('Content ', variant)); }

  function shellAccordion() {
    const id = uid('accordion');
    return TPL.wrapRow(TPL.accordion(id, genAccordionItem(id, 1)));
  }

  // Same Open All wrapper the plain accordion template uses.
  function accordionOpenAllWrap(id, accordionHTML) {
    return `<div class="col-12"><div class="d-flex justify-content-end" contenteditable="false"><button class="btn btn-secondary mb-3 accordion-toggle-button" data-accordion-id="${id}">Open All</button></div>${accordionHTML}</div>`;
  }

  function shellNumberedAccordion() {
    const id = uid('numberedAccordion');
    return TPL.wrapRow(accordionOpenAllWrap(id, `<div class="accordion numbered-accordion" id="${id}">${genNumberedAccordionItem(id, 0)}</div>`));
  }

  function shellIconAccordion() {
    const id = uid('iconAccordion');
    return TPL.wrapRow(accordionOpenAllWrap(id, `<div class="accordion icon-accordion" id="${id}">${genIconAccordionItem(id, 0)}</div>`));
  }

  function shellHorizontalTabs() {
    const id = uid('tabs');
    const nav = TPL.hTabNav(id, 0, 'New Tab ', true);
    const pane = TPL.hTabPane(id, 0, '<h3>New Tab </h3><p>Content </p>', true);
    return TPL.wrapRow(TPL.horizontalTabs(id, nav, pane));
  }

  function shellVerticalTabs() {
    const wrapId = uid('vtabs');
    const t = genVerticalTabItem(wrapId, Date.now());
    const nav = t.nav.replace('class="nav-link"', 'class="nav-link active"')
                      .replace('aria-selected="false"', 'aria-selected="true"');
    const content = t.content.replace('class="tab-pane"', 'class="tab-pane active"');
    return TPL.wrapRow(`<div class="vertical-tabs-wrapper" contenteditable="false">
  <ul class="nav nav-tabs d-flex flex-row flex-md-column" id="${wrapId}-nav" role="tablist">${nav}</ul>
  <div class="tab-content">${content}</div>
</div>`);
  }

  function shellFlipCards() {
    const card = TPL.flipCard(0, 'Front Title ', 'Back Title ', 'Content ', flipColClass(1));
    return TPL.wrapRow(TPL.flipCards(card));
  }

  function shellTextCarousel() {
    const id = uid('textCarousel');
    const slide = genTextCarouselSlide(id, 0).replace('of ?', 'of 1');
    return TPL.wrapRow(`<div id="${id}" class="text-carousel carousel slide wysiwyg-mode col-12" aria-roledescription="carousel" aria-label="Text carousel">
  <div class="carousel-indicators text-carousel-indicators" role="tablist"><button type="button" data-bs-target="#${id}" data-bs-slide-to="0" role="tab" class="active" aria-selected="true" aria-current="true" aria-label="Slide 1"></button></div>
  <div class="text-carousel-container">
    <button class="text-carousel-control-prev btn btn-dark" type="button" data-bs-target="#${id}" data-bs-slide="prev" aria-label="Previous slide"><span class="carousel-control-prev-icon" aria-hidden="true"></span><span class="visually-hidden">Previous</span></button>
    <div class="carousel-inner">${slide}</div>
    <button class="text-carousel-control-next btn btn-dark" type="button" data-bs-target="#${id}" data-bs-slide="next" aria-label="Next slide"><span class="carousel-control-next-icon" aria-hidden="true"></span><span class="visually-hidden">Next</span></button>
  </div>
</div>`);
  }

  function shellImageCarousel() {
    const id = uid('carousel');
    const slide = genCarouselSlide(id, 0).replace('of ?', 'of 1');
    return TPL.wrapRow(`<div id="${id}" class="carousel image-carousel slide wysiwyg-mode col-12 col-md-10 offset-md-1" aria-roledescription="carousel" aria-label="Image carousel">
  <div class="carousel-inner">${slide}</div>
  <div class="d-flex"><button class="carousel-control-prev btn btn-dark w-1" type="button" data-bs-target="#${id}" data-bs-slide="prev"><span class="carousel-control-prev-icon" aria-hidden="true"></span><span class="visually-hidden">Previous</span></button> <button class="carousel-control-next btn btn-dark w-1" type="button" data-bs-target="#${id}" data-bs-slide="next"><span class="carousel-control-next-icon" aria-hidden="true"></span><span class="visually-hidden">Next</span></button></div>
</div>`);
  }

  function shellTable() {
    return TPL.wrapRow(`<div class="col-12"><div class="table-responsive"><table class="table"><caption>Header on Top</caption>
<thead><tr><th scope="col">Header</th><th scope="col">Header</th><th scope="col">Header</th></tr></thead>
<tbody><tr><td>Data</td><td>Data</td><td>Data</td></tr><tr><td>Data</td><td>Data</td><td>Data</td></tr></tbody>
</table></div></div>`);
  }

  function shellRevealTable() {
    return TPL.wrapRow(`<div class="col-12"><div class="table-responsive reveal-table"><table class="table"><caption>Caption</caption>
<thead><tr><th scope="row">Prompt</th><th scope="row">Reveal Content</th></tr></thead>
<tbody>${genRevealTableRow()}</tbody>
</table></div></div>`);
  }

  function shellTimeline() {
    return TPL.wrapRow(`<div class="timeline" contenteditable="false">
  <div class="timeline-item">
    <span class="timeline-marker" aria-hidden="true"></span>
    <div class="timeline-content">
    <div contenteditable="true">
      <p class="timeline-date">Date</p>
    </div>
      <h3 contenteditable="false"><span contenteditable="true">Title</span></h3>
    <div contenteditable="true">
      <p>Description.</p>
    </div></div>
  </div>
</div>`);
  }

  function shellClickAndReveal() {
    return TPL.wrapRow(genRevealItem());
  }

  function shellReflection() {
    return TPL.wrapRow(`<div class="col-12"><div class="card card-white" contenteditable="false"><div class="card-body"><div contenteditable="true"><div class="reflection">
<h2 class="reflection-title">Reflection</h2>
<p>Prompt</p>
<p><em>You may use the box below to write and export your thoughts.</em></p>
<p><em>Note: Your response will not be submitted, viewed, or graded.</em></p>
<textarea class="reflection-text" placeholder="Enter your text here..."></textarea> <button class="save-reflection">Save to Word Document</button></div></div></div></div></div>`);
  }

  function shellReflectionContentOnly() {
    return TPL.wrapRow(`<div class="col-12"><div contenteditable="true"><div class="reflection">
<p>Prompt</p>
<p><em>You may use the box below to write and export your thoughts.</em></p>
<p><em>Note: Your response will not be submitted, viewed, or graded.</em></p>
<textarea class="reflection-text" placeholder="Enter your text here..."></textarea> <button class="save-reflection">Save to Word Document</button>
<p>Content</p></div></div></div>`);
  }

  // ─── PANEL STATE, UNDO AND SELECTION ────────────────────────────────────────
  let placing = null;      // active placement (see startPlacement)
  let selected = null;     // { el, index, type } component shown on the Edit tab
  let lastUndo = null;     // { before, after, page, label }
  let nearPoint = null;    // editor point from "+ Add component" on the right-click menu
  let addSearch = '';
  let openTile = null;     // Add tab tile whose style chooser is showing
  let editSignature = '';

  const activeTab = () => document.querySelector('.bb-tab.active')?.dataset.tab;

  function showTab(name) {
    document.querySelectorAll('.bb-tab').forEach(b => {
      const on = b.dataset.tab === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll('.bb-tabpanel').forEach(p => p.classList.toggle('active', p.id === `bb-tk-${name}`));
    hideOutlines();
    if (placing && name !== (placing.kind === 'item' ? 'edit' : 'add')) cancelPlacement();
    syncTinyRefs();
    if (name === 'tools') refreshComponentList();
    if (name === 'add') refreshAddPanel();
    if (name === 'edit') { editSignature = ''; refreshEditPanel(); }
    if (name === 'audit') refreshAuditList();
    if (name === 'replacements') refreshRulesList();
  }

  // Run an existing edit action and remember how to reverse it.
  function track(label, action) {
    const ed = getTinyEditor();
    if (!ed) { toast('Editor not found', 'error'); return false; }
    const before = ed.getContent();
    action();
    const after = ed.getContent();
    if (after === before) return false;
    lastUndo = { before, after, page: currentPageKey(), label };
    afterChange();
    return true;
  }

  function afterChange() {
    hideOutlines();
    refreshUndoBar();
    scheduleAudit();
    refreshComponentList();
    editSignature = '';
    if (activeTab() === 'edit') refreshEditPanel();
  }

  function undoLast() {
    const ed = getTinyEditor();
    if (!ed || !lastUndo) return;
    if (lastUndo.page !== currentPageKey() || ed.getContent() !== lastUndo.after) {
      toast('The page has changed since then. Use Snapshots on the Tools tab', 'warn');
      lastUndo = null; refreshUndoBar(); return;
    }
    ed.setContent(lastUndo.before);
    ed.setDirty(true);
    ed.dispatch('input');
    toast(`Undone: ${lastUndo.label}`, 'success');
    lastUndo = null;
    syncTinyRefs();
    afterChange();
  }

  function refreshUndoBar() {
    const bar = document.getElementById('bb-tk-undo');
    if (!bar) return;
    bar.style.display = lastUndo ? 'flex' : 'none';
    if (lastUndo) bar.querySelector('span').textContent = lastUndo.label;
  }

  // Innermost detected component containing `node`.
  function componentAt(node) {
    let el = node && node.nodeType === 3 ? node.parentElement : node;
    if (!el) return null;
    const comps = detectComponents();
    for (; el && el !== tinyDoc.body; el = el.parentElement) {
      const hit = comps.find(c => c.el === el);
      if (hit) return hit;
      // a horizontal tab pane sits beside its <ul>, not inside it
      if (el.matches('.tab-content') && el.parentElement) {
        const owner = comps.find(c => c.detector.paneOutside && c.el.parentElement === el.parentElement);
        if (owner) return owner;
      }
    }
    return null;
  }

  function selectComponent(comp) {
    if (!comp) return;
    selected = { el: comp.el, type: comp.type, index: detectComponents().findIndex(c => c.el === comp.el) };
    editSignature = '';
    if (activeTab() === 'edit') refreshEditPanel();
  }

  // The selected component, re-found if the editor content was rebuilt.
  function selectedComponent() {
    if (!selected) return null;
    const comps = detectComponents();
    let comp = comps.find(c => c.el === selected.el);
    if (!comp) {
      const again = comps[selected.index];
      if (again && again.type === selected.type) { comp = again; selected.el = again.el; }
    }
    return comp || null;
  }

  function openEdit(comp) {
    setMinimized(false);
    selectComponent(comp);
    showTab('edit');
    try { comp.el.scrollIntoView({ block: 'nearest' }); } catch {}
  }

  function openAdd(point) {
    setMinimized(false);
    showTab('add');
    nearPoint = point || null;
    const search = document.getElementById('bb-tk-add-search');
    if (search) search.focus();
    if (point) toast('Choose a component. The nearest spot will be highlighted', 'success');
  }

  // Click and Escape handling inside the editor; safe to call repeatedly.
  const wiredDocs = new WeakSet();
  function attachEditorListeners() {
    syncTinyRefs();
    if (!tinyDoc || wiredDocs.has(tinyDoc)) return;
    wiredDocs.add(tinyDoc);
    tinyDoc.addEventListener('click', e => {
      if (placing || e.altKey) return;
      const comp = componentAt(e.target);
      if (comp) selectComponent(comp);
    }, true);
    tinyDoc.addEventListener('keydown', escPlacement, true);
  }

  // ─── ON-SCREEN GEOMETRY AND HOVER OUTLINES ──────────────────────────────────
  // Everything here is drawn in the toolkit's own document, over the editor, so
  // none of it can ever be saved into the page.
  function frameBox() {
    const f = tinyFrame.getBoundingClientRect();
    return { left: f.left, top: f.top, right: f.right, bottom: f.bottom };
  }
  function screenRect(el) {
    const r = el.getBoundingClientRect(), f = frameBox();
    return { left: r.left + f.left, top: r.top + f.top, right: r.right + f.left, bottom: r.bottom + f.top, width: r.width, height: r.height };
  }
  const isShown = el => el.getClientRects().length > 0 && el.getBoundingClientRect().height > 0;

  function overlayLayer(id) {
    let layer = document.getElementById(id);
    if (!layer) {
      layer = document.createElement('div');
      layer.id = id;
      document.body.appendChild(layer);
    }
    return layer;
  }

  function hideOutlines() {
    const layer = document.getElementById('bb-ol-layer');
    if (layer) layer.remove();
  }

  // els: elements to outline. text: label. danger: red instead of amber.
  function showOutlines(els, text, danger) {
    hideOutlines();
    syncTinyRefs();
    if (!tinyFrame) return;
    const list = (els || []).filter(el => el && el.isConnected && isShown(el));
    if (!list.length) return;
    const layer = overlayLayer('bb-ol-layer');
    const f = frameBox();
    list.forEach((el, i) => {
      const r = screenRect(el);
      const top = Math.max(r.top, f.top), bottom = Math.min(r.bottom, f.bottom);
      if (bottom <= top) return;
      const box = document.createElement('div');
      box.className = 'bb-ol' + (danger ? ' bb-ol-danger' : '');
      Object.assign(box.style, { left: r.left + 'px', top: top + 'px', width: r.width + 'px', height: (bottom - top) + 'px' });
      if (!i && text) {
        const tag = document.createElement('span');
        tag.textContent = text;
        box.appendChild(tag);
      }
      layer.appendChild(box);
    });
  }

  // A line along one edge of a box, used for table row/column previews.
  function showEdgeLine(box, edge, text) {
    hideOutlines();
    const layer = overlayLayer('bb-ol-layer');
    const line = document.createElement('div');
    line.className = 'bb-ol-line';
    const across = edge === 'top' || edge === 'bottom';
    Object.assign(line.style, across
      ? { left: box.left + 'px', width: (box.right - box.left) + 'px', top: (box[edge] - 3) + 'px', height: '6px' }
      : { top: box.top + 'px', height: (box.bottom - box.top) + 'px', left: (box[edge] - 3) + 'px', width: '6px' });
    const tag = document.createElement('span');
    tag.textContent = text;
    line.appendChild(tag);
    layer.appendChild(line);
  }

  function hoverPreview(btn, show) {
    const on = () => { try { show(); } catch (err) { dbg('hover preview failed', err); } };
    btn.addEventListener('mouseenter', on);
    btn.addEventListener('focus', on);
    btn.addEventListener('mouseleave', hideOutlines);
    btn.addEventListener('blur', hideOutlines);
  }

  // ─── PLACEMENT MARKERS ──────────────────────────────────────────────────────
  // One engine for new rows, library components, saved snippets, copied
  // components and new component items. Pick what to add, then click a marker.
  //   { kind: 'block', label, html, rowOnly }   html is a complete row
  //   { kind: 'item',  label, comp }            comp comes from detectComponents()
  function startPlacement(spec) {
    cancelPlacement();
    syncTinyRefs();
    if (!tinyDoc || !tinyFrame) { toast('Editor not found', 'error'); return; }
    placing = Object.assign({ page: currentPageKey(), near: nearPoint, hover: null, signature: '' }, spec);
    nearPoint = null;
    overlayLayer('bb-mk-layer');
    if (placing.kind === 'block') {
      const ghost = overlayLayer('bb-mk-ghost');
      ghost.innerHTML = '<b></b><iframe sandbox="allow-same-origin" title="Preview of what will be inserted" tabindex="-1"></iframe>';
      ghost.querySelector('b').textContent = `${placing.label} goes here`;
      const tmp = tinyDoc.createElement('div');
      tmp.innerHTML = placing.html.trim();
      ghost.querySelector('iframe').srcdoc = previewFrameDoc([tmp.firstElementChild]);
      ghost.style.display = 'none';
    }
    placing.timer = setInterval(drawMarkers, 200);
    placing.win = tinyWin;
    placing.win.addEventListener('scroll', drawMarkers, true);
    window.addEventListener('scroll', drawMarkers, true);
    window.addEventListener('resize', drawMarkers);
    document.addEventListener('keydown', escPlacement, true);
    refreshPlacingBox();
    drawMarkers();
  }

  function cancelPlacement() {
    if (!placing) return;
    clearInterval(placing.timer);
    try { placing.win.removeEventListener('scroll', drawMarkers, true); } catch {}
    window.removeEventListener('scroll', drawMarkers, true);
    window.removeEventListener('resize', drawMarkers);
    document.removeEventListener('keydown', escPlacement, true);
    ['bb-mk-layer', 'bb-mk-ghost'].forEach(id => document.getElementById(id)?.remove());
    placing = null;
    refreshPlacingBox();
  }

  function escPlacement(e) { if (e.key === 'Escape' && placing) { e.preventDefault(); cancelPlacement(); } }

  function refreshPlacingBox() {
    document.querySelectorAll('.bb-placing').forEach(box => {
      const mine = placing && box.dataset.kind === placing.kind;
      box.style.display = mine ? 'block' : 'none';
      if (mine) box.querySelector('span').textContent = `Adding: ${placing.label}. Point at a + marker on the page, then click it.`;
    });
    document.querySelectorAll('.bb-add-pick, .bb-add-style').forEach(b => b.classList.toggle('is-picked', !!placing && (b.dataset.names || '').split('|').includes(placing.label)));
  }

  function contentChildren(el) {
    return Array.from(el.children).filter(c => !c.matches('.deletion-guard, [data-mce-bogus], br') && isShown(c));
  }

  // Gaps before, between and after the visible children of `parent`.
  function gapsIn(parent, mode) {
    const kids = contentChildren(parent);
    const box = screenRect(parent);
    if (!kids.length) {
      return [{ mode, parent, ref: null, x: box.left, w: box.width, y: box.top + box.height / 2 }];
    }
    const rects = kids.map(screenRect);
    return rects.concat([null]).map((r, i) => {
      const prev = rects[i - 1];
      const y = !prev ? r.top : !r ? prev.bottom : (prev.bottom + r.top) / 2;
      return { mode, parent, ref: kids[i] || null, x: box.left, w: box.width, y };
    });
  }

  function itemsOf(comp) {
    const { itemSel, items, owner } = comp.detector;
    if (!items) return [];
    // Leave out items that belong to a component nested inside this one.
    return items.find(comp.el, itemSel).filter(i => !owner || i.closest(owner) === comp.el);
  }

  function placementTargets() {
    const body = tinyDoc.body;
    if (placing.kind === 'item') {
      const items = itemsOf(placing.comp);
      const shown = items.filter(isShown);
      if (!shown.length) return [];
      const rects = items.map(i => isShown(i) ? screenRect(i) : null);
      const sideBySide = shown.length > 1
        ? Math.abs(screenRect(shown[0]).top - screenRect(shown[1]).top) < 8
        : placing.comp.detector.items.sideBySide;
      const out = [];
      for (let i = 0; i <= items.length; i++) {
        const next = rects[i], prev = rects[i - 1];
        const r = next || prev;
        if (!r) continue;
        const target = { mode: 'item', index: i, ref: items[i] || null };
        if (sideBySide) out.push(Object.assign(target, { vertical: true, x: next ? next.left : prev.right, y: r.top, h: r.height }));
        else out.push(Object.assign(target, { x: r.left, w: r.width, y: !prev ? next.top : !next ? prev.bottom : (prev.bottom + next.top) / 2 }));
      }
      return out;
    }
    const container = body.querySelector('.container') || body;
    const out = gapsIn(container, 'row');
    if (!placing.rowOnly) {
      body.querySelectorAll('.editable-row-content, ' + CONTENT_SLOT_SEL).forEach(slot => {
        if (slot.matches('.deletion-guard') || slot.closest('button') || !isShown(slot)) return;
        gapsIn(slot, 'inside').forEach(g => {
          if (!out.some(o => o.mode === 'inside' && Math.abs(o.y - g.y) < 14 && Math.abs(o.x - g.x) < 60)) out.push(g);
        });
      });
    }
    return out;
  }

  function drawMarkers() {
    if (!placing) return;
    if (placing.page !== currentPageKey() || !syncTinyRefs() || !tinyFrame || (placing.comp && !placing.comp.el.isConnected)) { cancelPlacement(); return; }
    const layer = overlayLayer('bb-mk-layer');
    const targets = placementTargets();
    const f = frameBox();
    const visible = targets.filter(t => {
      const bottom = t.vertical ? t.y + t.h : t.y;
      return bottom >= Math.max(0, f.top) - 2 && t.y <= Math.min(window.innerHeight, f.bottom) + 2;
    });
    placing.targets = visible;
    // "+ Add component" from the right-click menu: highlight the closest spot.
    if (placing.near && visible.length) {
      const px = placing.near.x + f.left, py = placing.near.y + f.top;
      let best = 0, bestD = Infinity;
      visible.forEach((t, i) => {
        const d = Math.abs(t.y - py) + (t.mode === 'row' ? 1 : 0) + (px < t.x || px > t.x + (t.w || 0) ? 200 : 0);
        if (d < bestD) { bestD = d; best = i; }
      });
      placing.hover = best;
      placing.near = null;
    }
    const signature = JSON.stringify(visible.map(t => [t.mode, Math.round(t.x), Math.round(t.y), Math.round(t.w || t.h)]));
    if (signature !== placing.signature) {
      placing.signature = signature;
      layer.innerHTML = '';
      if (placing.hover >= visible.length) placing.hover = null;
      visible.forEach((t, i) => {
        const m = document.createElement('div');
        m.className = `bb-mk bb-mk-${t.mode}${t.vertical ? ' bb-mk-v' : ''}`;
        Object.assign(m.style, t.vertical
          ? { left: (t.x - 12) + 'px', top: t.y + 'px', height: t.h + 'px' }
          : { left: t.x + 'px', top: (t.y - 12) + 'px', width: t.w + 'px' });
        const btn = document.createElement('button');
        btn.type = 'button';
        if (t.mode === 'inside') btn.className = 'bb-mk-inside-btn';
        const text = t.mode === 'row' ? 'New row here' : t.mode === 'inside' ? 'Inside' : 'Item here';
        // Inside positions show as a plain line; the label appears on hover or focus.
        const caption = document.createElement('span');
        caption.textContent = t.vertical ? '+' : '+ ' + text;
        btn.appendChild(caption);
        btn.setAttribute('aria-label', `${text}: ${placing.label}, position ${i + 1}`);
        const hover = () => { placing.hover = i; paintHover(); };
        btn.addEventListener('mouseenter', hover);
        btn.addEventListener('focus', hover);
        btn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); placeAt(placing.targets[i]); });
        m.appendChild(btn);
        layer.appendChild(m);
      });
    }
    paintHover();
  }

  function paintHover() {
    const layer = document.getElementById('bb-mk-layer');
    if (!layer || !placing) return;
    Array.from(layer.children).forEach((m, i) => m.classList.toggle('is-on', i === placing.hover));
    const ghost = document.getElementById('bb-mk-ghost');
    if (!ghost) return;
    const t = placing.hover == null ? null : placing.targets[placing.hover];
    ghost.style.display = t ? 'block' : 'none';
    if (!t) return;
    const width = 340, height = 200;
    ghost.style.left = Math.max(8, Math.min(t.x + (t.w || 0) - width, window.innerWidth - width - 8)) + 'px';
    ghost.style.top = (t.y + 18 + height > window.innerHeight ? Math.max(8, t.y - height - 18) : t.y + 18) + 'px';
  }

  function placeAt(t) {
    if (!placing || !t) return;
    const spec = placing;
    if (t.parent && (!t.parent.isConnected || (t.ref && t.ref.parentNode !== t.parent))) { placing.signature = ''; drawMarkers(); return; }
    let added = null;
    cancelPlacement();
    const done = track(`Added ${spec.label}`, () => {
      const ed = getTinyEditor();
      const original = ed.getContent();
      const ok = tinyWrite(() => {
        if (spec.kind === 'item') { added = insertItem(spec.comp, t.index); return; }
        const tmp = tinyDoc.createElement('div');
        tmp.innerHTML = spec.html.trim();
        added = t.mode === 'row' ? tmp.firstElementChild : extractShellComponent(spec.html);
        t.parent.insertBefore(added, t.ref);
        if (t.mode === 'inside') spaceBelow(added);
      }, 'place ' + spec.label, { ungated: true });
      if (!ok) { ed.setContent(original); added = null; }
    });
    if (!done || !added) { toast(`Could not add ${spec.label}`, 'error'); return; }
    toast(`✓ ${spec.label} added`, 'success');
    try { added.scrollIntoView({ block: 'nearest' }); } catch {}
    showOutlines([added], 'Just added');
    setTimeout(hideOutlines, 2000);
  }

  // Components often lose their bottom margin when nested (they become a
  // :last-child inside their own wrapper). If content follows and touches the
  // new element, give it Bootstrap's mb-4 so no manual line breaks are needed.
  function spaceBelow(el) {
    let next = el.nextSibling;
    while (next && !(next.nodeType === 1 ? isShown(next) && !next.matches('.deletion-guard, [data-mce-bogus], br') : next.nodeType === 3 && next.textContent.trim())) next = next.nextSibling;
    if (!next) return;
    const range = tinyDoc.createRange();
    range.selectNode(next);
    if (range.getBoundingClientRect().top - el.getBoundingClientRect().bottom < 8) el.classList.add('mb-4');
  }

  // Append one item with appendOneItem(), then move it to `index`.
  function insertItem(comp, index) {
    const before = itemsOf(comp);
    if (!appendOneItem(comp.el, comp.type, comp.detector.itemSel)) throw new Error('could not append item');
    const added = itemsOf(comp).find(i => !before.includes(i));
    if (!added) throw new Error('new item not found in this component');
    const ref = before[index];
    if (!ref) return added;
    ref.parentNode.insertBefore(added, ref);
    comp.detector.items.placed(comp.el, added, ref);
    return added;
  }

  // Turn copied or saved HTML into a placement. Whole rows can only go between
  // rows; single components can also go inside a content area.
  function placementFromHtml(label, html) {
    const tmp = document.createElement('div');
    tmp.innerHTML = String(html).trim();
    let root = tmp.firstElementChild;
    if (!root) { toast('Nothing to insert', 'warn'); return; }
    if (root.matches('div[contenteditable="false"]:not([class])') && root.children.length === 1) root = root.firstElementChild;
    if (root.matches('.row')) { startPlacement({ kind: 'block', label, html: root.outerHTML, rowOnly: true }); return; }
    startPlacement({ kind: 'block', label, html: TPL.wrapRow(tmp.firstElementChild.outerHTML), rowOnly: false });
  }

  // ─── MAIN PANEL UI ─────────────────────────────────────────────────────────
  function buildPanel() {
    if (document.getElementById('bb-toolkit-panel')) return;

    const panel = document.createElement('div');
    panel.id = 'bb-toolkit-panel';
    const placingBox = kind => `<div class="bb-placing" data-kind="${kind}" style="display:none;"><span></span><button class="bb-btn bb-btn-goto">Cancel (Esc)</button></div>`;
    panel.innerHTML = `
      <div id="bb-tk-header">
        <span id="bb-tk-title">🧱 Edit Toolkit</span>
        <span id="bb-tk-badges"></span>
        <button id="bb-tk-settings" title="Toolkit settings">⚙</button>
        <button id="bb-tk-min" title="Minimise to a bar">⟨</button>
      </div>
      <div id="bb-tk-body">
        <div id="bb-tk-tabs" role="tablist">
          <button class="bb-tab active" role="tab" aria-selected="true" data-tab="tools">Tools</button>
          <button class="bb-tab" role="tab" aria-selected="false" data-tab="add">Add</button>
          <button class="bb-tab" role="tab" aria-selected="false" data-tab="edit">Edit</button>
          <button class="bb-tab" role="tab" aria-selected="false" data-tab="audit">Audit</button>
          <button class="bb-tab" role="tab" aria-selected="false" data-tab="replacements">Replaces</button>
          <button class="bb-tab" role="tab" aria-selected="false" data-tab="comments" title="Comments" aria-label="Comments">💬</button>
        </div>
        <div id="bb-tk-undo" style="display:none;"><span></span><button class="bb-btn bb-btn-goto">Undo</button></div>
        <div id="bb-tk-panels">
          <div id="bb-tk-tools" class="bb-tabpanel active">
            <button id="bb-tk-add" class="bb-btn bb-btn-plus bb-btn-wide">+ Add component</button>
            <button id="bb-tk-fix" class="bb-btn bb-btn-fix bb-btn-wide">🔧 Check &amp; fix page issues</button>
            <div class="bb-grid">
              <button id="bb-tk-outline" class="bb-btn bb-btn-goto">🗂 Heading outline</button>
              <button id="bb-tk-comp-rule-run" class="bb-btn bb-btn-goto" title="Run every ticked rule from the Replaces tab (preview first)">▶ Run replaces</button>
              <button id="bb-tk-citations" class="bb-btn bb-btn-goto">📎 Link DOI / PMID</button>
              <button id="bb-tk-audit-launch" class="bb-btn bb-btn-goto" title="Open the Content Audit in view mode">🔍 Content audit</button>
              <button id="bb-tk-snapshot" class="bb-btn bb-btn-goto" title="Save a manual snapshot of the current editor content">📸 Snapshot now</button>
              <button id="bb-tk-snapshots" class="bb-btn bb-btn-goto" title="Preview and restore snapshots of this page">🗂 Snapshots</button>
            </div>
            <button id="bb-tk-save-next" class="bb-btn bb-btn-goto bb-btn-wide" title="Save this page and jump straight to the next item in the course TOC">➡️ Save &amp; Next</button>
            <div id="bb-tk-audit-banner" style="display:none;"></div>
            <div id="bb-tk-wordcount" class="bb-wordcount" title="Words / reading time in the editor content">—</div>
            <div class="bb-snip-divider">On this page</div>
            <div id="bb-tk-comp-list"></div>
            <p class="bb-hint">Alt+right-click in the editor for more actions. A plain right-click opens the normal editor menu.</p>
          </div>
          <div id="bb-tk-add" class="bb-tabpanel">
            <input type="search" id="bb-tk-add-search" class="bb-fr-input" placeholder="Search components, e.g. tabs, table" aria-label="Search components">
            ${placingBox('block')}
            <div id="bb-tk-add-list"></div>
            <div class="bb-snip-divider">Recently copied</div>
            <div id="bb-tk-hist-list"></div>
            <div class="bb-snip-divider">⭐ Saved snippets</div>
            <div id="bb-tk-snip-list"></div>
          </div>
          <div id="bb-tk-edit" class="bb-tabpanel">
            ${placingBox('item')}
            <div id="bb-tk-edit-body"></div>
          </div>
          <div id="bb-tk-audit" class="bb-tabpanel">
            <p class="bb-hint">Content quality checks. Click an item to highlight it in the editor.</p>
            <div id="bb-tk-audit-list"></div>
          </div>
          <div id="bb-tk-comments" class="bb-tabpanel"></div>
          <div id="bb-tk-replacements" class="bb-tabpanel">
            <p class="bb-hint">Saved find/replace rules. Ticked rules run from here and also appear in <b>Check &amp; fix page issues</b>. The number is the match count on this page. Rules run top to bottom.</p>
            <div class="bb-tk-toolrow">
              <button id="bb-tk-rule-add" class="bb-btn bb-btn-plus">+ Add rule</button>
              <button id="bb-tk-rule-run" class="bb-btn bb-btn-fix" title="Run every ticked rule on this page (preview first)">▶ Run ticked</button>
            </div>
            <div class="bb-tk-toolrow">
              <button id="bb-tk-rule-export" class="bb-btn bb-btn-goto">Export</button>
              <button id="bb-tk-rule-import" class="bb-btn bb-btn-goto">Import</button>
            </div>
            <div id="bb-tk-rules-list"></div>
          </div>
        </div>
        <div id="bb-tk-footer">
          <div class="bb-shortcut-hint" title="Press Alt+B, release, then the action key">⌨ Alt+B then: R empty row · F fix · M min</div>
        </div>
      </div>
    `;
    // The "+ Add component" button and the Add panel need different ids.
    panel.querySelector('button#bb-tk-add').id = 'bb-tk-add-btn';

    // Resize handle (right edge of the docked pane).
    const handle = document.createElement('div');
    handle.id = 'bb-tk-resize';
    panel.appendChild(handle);

    document.body.appendChild(panel);

    // Apply saved width.
    const savedW = parseInt(GM_getValue('bb-tk-width', ''), 10);
    if (savedW && savedW >= 280) panel.style.width = savedW + 'px';

    // Minimized bar (thin clickable strip on the left). Hidden until minimised.
    let minBar = document.getElementById('bb-tk-minbar');
    if (!minBar) {
      minBar = document.createElement('div');
      minBar.id = 'bb-tk-minbar';
      minBar.title = 'Open Edit Toolkit';
      minBar.innerHTML = '<span>🧱 BB&nbsp;Toolkit</span>';
      minBar.style.display = 'none';
      minBar.addEventListener('click', () => setMinimized(false));
      document.body.appendChild(minBar);
    }

    injectPanelStyles();

    // Every button that needs the editor goes through this.
    const on = (sel, fn) => panel.querySelector(sel).addEventListener('click', () => {
      syncTinyRefs();
      if (!tinyDoc) { toast('Editor not found', 'error'); return; }
      fn();
    });
    on('#bb-tk-add-btn', () => openAdd());
    on('#bb-tk-fix', runFixPage);
    on('#bb-tk-outline', openOutlinePanel);
    on('#bb-tk-citations', openCitationsPanel);
    on('#bb-tk-snapshot', () => takeSnapshot('manual'));
    on('#bb-tk-snapshots', showSnapshots);
    on('#bb-tk-comp-rule-run', () => runRulesNow(loadRules().filter(r => r.enabled)));

    const saveNextBtn = panel.querySelector('#bb-tk-save-next');
    saveNextBtn.addEventListener('click', () => SaveNext.saveAndNext(saveNextBtn));

    // The Audit Toolkit is now view-mode-only (it never mounts on an /edit/
    // URL), so there's nothing to call in-place any more — open this
    // topic/unit's view URL in a new tab, where Audit auto-mounts its own
    // right-docked bar and runs a fresh scan. Quizzes/discussions/etc. are
    // out of scope and return null here — this file/unit-only restriction
    // is deliberate, not a bug.
    panel.querySelector('#bb-tk-audit-launch').addEventListener('click', () => {
      const viewUrl = S ? S.editUrlToViewUrl(location.pathname) : null;
      if (!viewUrl) { toast('Could not identify this topic (only file topics and unit pages are audited)', 'warn'); return; }
      window.open(viewUrl, '_blank');
    });

    panel.querySelectorAll('.bb-tab').forEach(btn => btn.addEventListener('click', () => showTab(btn.dataset.tab)));
    panel.querySelectorAll('.bb-placing button').forEach(btn => btn.addEventListener('click', cancelPlacement));
    panel.querySelector('#bb-tk-undo button').addEventListener('click', undoLast);
    panel.querySelector('#bb-tk-add-search').addEventListener('input', e => { addSearch = e.target.value; refreshAddList(); });

    // Replaces tab buttons
    panel.querySelector('#bb-tk-rule-add').addEventListener('click', () => { syncTinyRefs(); openRuleEditor(null); });
    panel.querySelector('#bb-tk-rule-run').addEventListener('click', () => runRulesNow(loadRules().filter(r => r.enabled)));
    panel.querySelector('#bb-tk-rule-export').addEventListener('click', openRulesExport);
    panel.querySelector('#bb-tk-rule-import').addEventListener('click', openRulesImport);

    // Minimise to / restore from the thin left bar.
    panel.querySelector('#bb-tk-min').addEventListener('click', () => { cancelPlacement(); setMinimized(true); });
    panel.querySelector('#bb-tk-settings').addEventListener('click', openSettingsModal);

    // Edge-drag to resize the docked pane width (persisted).
    const resizeHandle = panel.querySelector('#bb-tk-resize');
    let resizing = false;
    resizeHandle.addEventListener('mousedown', (e) => {
      resizing = true;
      e.preventDefault();
      document.body.style.userSelect = 'none';
    });
    document.addEventListener('mousemove', (e) => {
      if (!resizing) return;
      // Pane is docked on the LEFT, so width = cursor X (clamped).
      const w = Math.max(280, Math.min(e.clientX, Math.floor(window.innerWidth * 0.9)));
      panel.style.width = w + 'px';
    });
    document.addEventListener('mouseup', () => {
      if (!resizing) return;
      resizing = false;
      document.body.style.userSelect = '';
      try { GM_setValue('bb-tk-width', String(parseInt(panel.style.width, 10) || 360)); } catch {}
    });

    // Initial render
    refreshComponentList();
    scheduleAudit();

    // Restore minimized state from last session.
    try { if (GM_getValue('bb-tk-minimized', '0') === '1') setMinimized(true); } catch {}
  }

  // Show/hide the pane vs the thin minimized bar.
  function setMinimized(min) {
    const panel = document.getElementById('bb-toolkit-panel');
    const bar = document.getElementById('bb-tk-minbar');
    if (!panel || !bar) return;
    panel.style.display = min ? 'none' : 'flex';
    bar.style.display = min ? 'flex' : 'none';
    try { GM_setValue('bb-tk-minimized', min ? '1' : '0'); } catch {}
  }

  function panelButton(label, cls, fn) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'bb-btn ' + cls;
    b.textContent = label;
    b.addEventListener('click', fn);
    return b;
  }
  function panelBlock(parent, cls, text) {
    const d = document.createElement('div');
    d.className = cls;
    if (text) d.textContent = text;
    parent.appendChild(d);
    return d;
  }

  // ── Tools tab: "On this page" ──
  function refreshComponentList() {
    const list = document.getElementById('bb-tk-comp-list');
    if (!list) return;
    list.innerHTML = '';
    if (!tinyDoc) { panelBlock(list, 'bb-hint', 'TinyMCE not found. Open the page editor.'); return; }
    const components = detectComponents();
    if (!components.length) { panelBlock(list, 'bb-hint', 'No components detected yet.'); return; }
    components.forEach(comp => {
      const row = panelBlock(list, 'bb-comp-row');
      const name = panelButton(comp.count !== null ? `${comp.type} (${comp.count})` : comp.type, 'bb-comp-name', () => {
        try { comp.el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}
      });
      name.title = 'Scroll to it in the editor';
      hoverPreview(name, () => showOutlines([comp.el], comp.type));
      const edit = panelButton('Edit', 'bb-btn-goto', () => openEdit(comp));
      hoverPreview(edit, () => showOutlines([comp.el], comp.type));
      row.append(name, edit);
    });
  }

  // ── Add tab ──
  function refreshAddPanel() {
    refreshAddList();
    refreshHistoryList();
    refreshSnippetList();
    refreshPlacingBox();
  }

  // Empty rows are offered as one more tile, with a style per row colour.
  function rowTile() {
    return {
      group: 'Other', tile: 'Empty row',
      art: '<rect x="4" y="9" width="40" height="14" rx="2" stroke-dasharray="3 3"/>' + artPath('M24 12v8', 'M20 16h8'),
      styles: ROW_COLOURS.map(c => ({ style: c.cls ? c.label : 'Plain', name: c.cls ? `${c.label} row` : 'Empty row', rowOnly: true, build: () => TPL.wrapRow('<p><br></p>', c.cls) })),
    };
  }

  function placeStyle(style) {
    syncTinyRefs();
    if (!tinyDoc) { toast('Editor not found', 'error'); return; }
    startPlacement({ kind: 'block', label: style.name, html: style.build(), rowOnly: !!style.rowOnly });
  }

  // One tile per registry entry. Tiles with several styles open a chooser under
  // their row of tiles; the others start placing straight away.
  function refreshAddList() {
    const list = document.getElementById('bb-tk-add-list');
    if (!list) return;
    list.innerHTML = '';
    const words = addSearch.trim().toLowerCase();
    const tiles = COMPONENTS.concat(rowTile()).filter(c => !words ||
      [c.group, c.tile].concat(c.styles.map(s => s.name)).join(' ').toLowerCase().includes(words));
    if (!tiles.length) { panelBlock(list, 'bb-hint', 'No component matches that search.'); return; }
    const groups = [...new Set(tiles.map(t => t.group))];
    groups.forEach(group => {
      panelBlock(list, 'bb-add-cat', group);
      const members = tiles.filter(t => t.group === group);
      for (let i = 0; i < members.length; i += 3) {
        const row = members.slice(i, i + 3);
        const grid = panelBlock(list, 'bb-tiles');
        row.forEach(c => grid.appendChild(tileButton(c)));
        const open = row.find(c => c.tile === openTile);
        if (open) list.appendChild(styleChooser(open));
      }
    });
    refreshPlacingBox();
  }

  function tileButton(c) {
    const many = c.styles.length > 1;
    const btn = panelButton('', 'bb-add-pick', () => {
      if (!many) { openTile = null; refreshAddList(); placeStyle(c.styles[0]); return; }
      cancelPlacement();
      openTile = openTile === c.tile ? null : c.tile;
      refreshAddList();
      document.querySelector(`.bb-add-pick[data-tile="${c.tile}"]`)?.focus();
    });
    btn.dataset.tile = c.tile;
    btn.dataset.names = c.styles.map(s => s.name).join('|');
    btn.innerHTML = `<svg viewBox="0 0 48 32" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">${c.art}</svg><span></span>`;
    btn.querySelector('span').textContent = c.tile;
    if (many) {
      btn.classList.add('bb-has-styles');
      btn.setAttribute('aria-expanded', openTile === c.tile ? 'true' : 'false');
    }
    return btn;
  }

  function styleChooser(c) {
    const box = document.createElement('div');
    box.className = 'bb-styles';
    panelBlock(box, 'bb-styles-title', `${c.tile}: choose a style`);
    c.styles.forEach(style => {
      const chip = panelButton(style.style, 'bb-add-style', () => placeStyle(style));
      chip.dataset.names = style.name;
      box.appendChild(chip);
    });
    return box;
  }

  function refreshHistoryList() {
    const list = document.getElementById('bb-tk-hist-list');
    if (!list) return;
    list.innerHTML = '';
    loadHistory();
    if (!clipHistory.length) { panelBlock(list, 'bb-hint', 'Nothing copied yet from the Block Builder.'); return; }
    clipHistory.forEach((item, i) => {
      const label = item.label || `Component ${i + 1}`;
      const row = panelBlock(list, 'bb-comp-row');
      const name = document.createElement('span');
      name.className = 'bb-comp-label';
      name.textContent = label;
      row.append(name,
        panelButton('Place', 'bb-btn-plus', () => placementFromHtml(label, item.html)),
        panelButton('Copy', 'bb-btn-goto', () => { copyToClipboard(item.html); toast(`✓ Copied: ${label}`, 'success'); }));
    });
  }

  // ── Edit tab ──
  function componentRow(el) { return el.closest('.row.wysiwyg-mode') || el.closest('.row'); }

  // True when the row holds this component and nothing else.
  function ownsRow(comp) {
    const row = componentRow(comp.el);
    if (!row) return false;
    const outer = comp.el.parentElement.closest(CONTAINER_SEL);
    if (outer && row.contains(outer)) return false;
    const parts = componentParts(comp);
    const onlyParts = node => [...node.childNodes].every(c => {
      if (c.nodeType !== 1) return c.nodeType !== 3 || !c.textContent.trim();
      if (parts.includes(c) || c.matches('.deletion-guard, [data-mce-bogus], br')) return true;
      if (parts.some(part => c.contains(part))) return onlyParts(c);
      return c.matches('p') && !c.textContent.trim() && !c.querySelector('img, iframe, video, table');
    });
    return onlyParts(row);
  }

  // Elements that disappear when the component (not its row) is removed.
  function componentParts(comp) {
    const parts = [comp.el];
    if (comp.el.id) {
      const btn = tinyDoc.querySelector(`.accordion-toggle-button[data-accordion-id="${cssEsc(comp.el.id)}"]`);
      if (btn) parts.push(btn.closest('.d-flex.justify-content-end') || btn);
    }
    if (comp.detector.paneOutside) { const c = findTabContent(comp.el); if (c) parts.push(c); }
    return parts;
  }

  function itemTitle(item, i) {
    const h = item.querySelector('.accordion-button, .nav-link, h1, h2, h3, h4, h5, h6, td, th');
    const text = ((h || item).textContent || '').replace(/\s+/g, ' ').trim();
    return text ? text.slice(0, 40) : `Item ${i + 1}`;
  }

  function refreshEditPanel() {
    const body = document.getElementById('bb-tk-edit-body');
    if (!body) return;
    const comp = tinyDoc ? selectedComponent() : null;
    if (!comp) {
      editSignature = '';
      body.innerHTML = '';
      panelBlock(body, 'bb-hint', 'Click a component on the page to edit it, or choose one from the list on the Tools tab.');
      return;
    }
    const items = itemsOf(comp);
    const row = componentRow(comp.el);
    const solo = ownsRow(comp);
    const signature = JSON.stringify([comp.type, items.map(itemTitle), solo, row && row.className, row && rowHasSibling(row, -1), row && rowHasSibling(row, 1)]);
    if (signature === editSignature && body.__comp === comp.el) return; // avoid redrawing under the pointer
    editSignature = signature;
    body.__comp = comp.el;
    body.innerHTML = '';
    refreshPlacingBox();

    panelBlock(body, 'bb-edit-title', `Editing: ${comp.type}`);
    const show = panelButton('Show on page', 'bb-btn-goto bb-btn-wide', () => { try { comp.el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {} });
    hoverPreview(show, () => showOutlines([comp.el], comp.type));
    body.appendChild(show);

    // Each action re-checks the element is still on the page.
    const act = (label, fn) => () => {
      syncTinyRefs();
      if (!comp.el.isConnected) { editSignature = ''; refreshEditPanel(); return; }
      cancelPlacement();
      track(label, fn);
    };
    const button = (parent, label, cls, fn, preview) => {
      const b = panelButton(label, cls, fn);
      if (preview) hoverPreview(b, preview);
      parent.appendChild(b);
      return b;
    };

    if (items.length) {
      panelBlock(body, 'bb-add-cat', 'Items');
      items.forEach((item, i) => {
        const line = panelBlock(body, 'bb-item-row');
        const name = panelBlock(line, 'bb-item-name', itemTitle(item, i));
        name.addEventListener('mouseenter', () => showOutlines([item], 'This item'));
        name.addEventListener('mouseleave', hideOutlines);
        const up = button(line, '↑', 'bb-btn-goto', act('Moved item', () => moveItem(comp.el, item, comp.type, -1)), () => showOutlines([item], 'Moves up'));
        up.setAttribute('aria-label', 'Move item up'); up.disabled = i === 0;
        const down = button(line, '↓', 'bb-btn-goto', act('Moved item', () => moveItem(comp.el, item, comp.type, 1)), () => showOutlines([item], 'Moves down'));
        down.setAttribute('aria-label', 'Move item down'); down.disabled = i === items.length - 1;
        button(line, 'Copy', 'bb-btn-goto', act('Duplicated item', () => duplicateItem(comp.el, item, comp.type)), () => showOutlines([item], 'Copy goes after this'))
          .setAttribute('aria-label', 'Duplicate item');
        const del = button(line, '✕', 'bb-btn-goto bb-btn-del', act('Deleted item', () => deleteItem(comp.el, item, comp.type)), () => showOutlines([item], 'Will be deleted', true));
        del.setAttribute('aria-label', 'Delete item'); del.disabled = items.length < 2;
      });
      const grid = panelBlock(body, 'bb-grid');
      button(grid, '+ Add item (choose where)', 'bb-btn-plus', () => startPlacement({ kind: 'item', label: `new ${comp.type} item`, comp }));
      button(grid, '+ Add at end', 'bb-btn-goto', act('Added item', () => {
        tinyWrite(() => insertItem(comp, itemsOf(comp).length), 'add item at end', { ungated: true });
      }), () => showOutlines([items[items.length - 1]], 'New item goes after this'));
    }

    // Change type
    const kind = componentKind(comp.el);
    const changes = [];
    if (kind && !comp.el.classList.contains('transcript') && ACCORDION_VARIANTS.some(v => v.kind === kind)) {
      ACCORDION_VARIANTS.filter(v => v.kind !== kind).forEach(v => changes.push({ label: 'Swap to ' + v.label.toLowerCase(), els: () => componentParts(comp), run: () => swapAccordionVariant(comp.el, kind, v.kind) }));
    }
    const convertible = !!comp.detector.pairs;
    if (convertible && solo) {
      CONVERT_TARGETS.filter(t => t.kind !== comp.detector.family).forEach(t => changes.push({
        label: 'Convert to ' + t.label.toLowerCase(), els: () => [row],
        run: () => {
          const pairs = comp.detector.pairs(comp.el);
          if (!pairs.length) { toast('Nothing to convert', 'warn'); return; }
          doConvert(comp.el, pairs, t.kind);
        }
      }));
    }
    if (changes.length) {
      panelBlock(body, 'bb-add-cat', 'Change type');
      const grid = panelBlock(body, 'bb-grid');
      changes.forEach(c => button(grid, c.label, 'bb-btn-goto', act(c.label, c.run), () => showOutlines(c.els(), 'Will be rebuilt')));
    }
    if (convertible && !solo) panelBlock(body, 'bb-hint', 'Convert is only offered when the component is alone in its row, because converting replaces the whole row.');

    if (row) {
      panelBlock(body, 'bb-add-cat', solo ? 'Row' : 'Row (also holds other content)');
      const grid = panelBlock(body, 'bb-grid');
      const up = button(grid, '↑ Move row up', 'bb-btn-goto', act('Moved row', () => moveRow(row, -1)), () => showOutlines([row], 'This row moves up'));
      up.disabled = !rowHasSibling(row, -1);
      const down = button(grid, '↓ Move row down', 'bb-btn-goto', act('Moved row', () => moveRow(row, 1)), () => showOutlines([row], 'This row moves down'));
      down.disabled = !rowHasSibling(row, 1);
      const current = ALL_ROW_COLOUR_CLASSES.find(c => row.classList.contains(c)) || '';
      const select = document.createElement('select');
      select.className = 'bb-fr-input';
      select.setAttribute('aria-label', 'Row colour');
      ROW_COLOURS.forEach(c => select.add(new Option('Row colour: ' + c.label, c.cls, false, c.cls === current)));
      hoverPreview(select, () => showOutlines([row], 'Colour applies to this row'));
      select.addEventListener('change', act('Changed row colour', () => applyRowColour(row, select.value)));
      body.appendChild(select);
      button(body, '⭐ Save row as snippet', 'bb-btn-goto bb-btn-wide', () => saveRowAsSnippet(row), () => showOutlines([row], 'Saved as a snippet'));
    }

    panelBlock(body, 'bb-add-cat', 'Component');
    button(body, 'Duplicate component', 'bb-btn-goto bb-btn-wide', act('Duplicated component', () => duplicateComponent(comp.el)), () => showOutlines([comp.el], 'Copy goes after this'));
    button(body, solo ? 'Delete component and its row' : 'Delete component', 'bb-btn-goto bb-btn-wide bb-btn-del', act(`Deleted ${comp.type}`, () => {
      tinyWrite(() => { if (solo) row.remove(); else componentParts(comp).forEach(p => p.remove()); }, 'delete component', { ungated: true });
    }), () => showOutlines(solo ? [row] : componentParts(comp), 'Will be deleted', true));
    panelBlock(body, 'bb-hint', 'Images, links, icons, cards and table cells have more options on Alt+right-click.');
  }

  // ── Right-click menu: short layout and hover previews ──
  // Every menu opened by a right-click is trimmed here: shared actions first,
  // then the few items that matter for what was clicked, then "More" with
  // everything else the opener built.
  const KEEP_ALL_MENUS = ['bb-table-menu', 'bb-link-menu', 'bb-reveal-menu', 'bb-iframe-menu',
    'bb-youtube-menu', 'bb-pdf-embed-menu', 'bb-animated-icon-menu'];
  const KEEP_IN_MENU = {
    'bb-image-menu': /wrap in figure|decorative|content image|add caption|transcript accordion|set alt|replace image url/i,
    'bb-card-menu': /change icon|icon header|animated icon/i,
    'bb-component-menu': /swap to|convert to/i,
    'bb-row-menu': /split row/i,
  };

  // New row and Component, side by side at the top of a menu.
  function addPair(onRow, onComponent) {
    const wrap = document.createElement('div');
    wrap.className = 'bb-top-pair';
    wrap.style.cssText = 'display:flex;gap:6px;padding:18px 6px 6px;';   // top space keeps the close button clear
    const mk = (label, icon, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.bbTidy = '1';
      b.style.cssText = 'flex:1 1 0;width:auto;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;border:1px solid #d5dae1;border-radius:8px;padding:8px 10px;white-space:nowrap;text-align:center;';
      const text = document.createElement('span');
      text.textContent = label;
      b.append(icoSpan(icon), text);
      b.addEventListener('click', () => { closeAnyMenu(); fn(); });
      wrap.appendChild(b);
      return b;
    };
    return { wrap, row: mk('New row', 'row', onRow), component: mk('Component', 'plus', onComponent) };
  }

  function shortenMenu(menu, ctx) {
    const make = (label, fn, opts) => {
      const o = opts || {};
      const b = document.createElement('button');
      b.textContent = label;
      if (o.danger) b.classList.add('bb-danger');
      if (o.target) b.__bbTarget = o.target;
      b.addEventListener('click', e => { if (o.keepOpen) e.stopPropagation(); else closeAnyMenu(); fn(); });
      return b;
    };
    const head = (text, cls) => {
      const d = document.createElement('div');
      d.className = cls || 'bb-ctx-head';
      d.textContent = text;
      return d;
    };
    const point = { x: ctx.x, y: ctx.y };
    const id = menu.id;
    const comp = componentAt(ctx.n);
    const own = Array.from(menu.children).filter(c => !c.classList.contains('bb-ctx-title'));

    // The thing Duplicate / Delete / spacing act on.
    let el = ctx.n;
    if (id === 'bb-component-menu' && comp) el = comp.el;
    else if (id === 'bb-card-menu') el = ctx.n.closest('.card') || ctx.n;
    else if (id === 'bb-image-menu') el = ctx.n.closest('.figure-wrapper') || ctx.n.closest('figure') || ctx.n;
    else if (id === 'bb-table-menu') el = ctx.n.closest('table') || ctx.n;

    // Sort the opener's own nodes into kept and "More".
    let keep = [], more = [];
    if (KEEP_ALL_MENUS.includes(id)) {
      let inUtility = false;
      own.forEach(n => {
        const text = n.textContent.trim();
        if (n.matches('.bb-ctx-sub') && text === 'Insert') inUtility = true;
        (inUtility || /^add paragraph after|^(copy|cut) /i.test(text) ? more : keep).push(n);
      });
    } else {
      const re = KEEP_IN_MENU[id];
      own.forEach(n => {
        const text = n.textContent.trim();
        if (id === 'bb-card-menu' && (n.matches('.bb-chip-row') || text === 'Card style')) keep.push(n);
        else if (id === 'bb-row-menu' && (n.matches('.bb-chip-row') || text === 'Row colour')) keep.push(n);
        else if (n.matches('button') && re && re.test(text)) keep.push(n);
        else more.push(n);
      });
    }

    own.forEach(n => n.remove());   // detach first: the pop-outs below re-use these nodes

    // Drop entries the shared actions below replace.
    more = more.filter(n => !(n.matches('button') &&
      /^(.{0,2})?(add paragraph (after|before)|add line break|duplicate (component|item)|delete item|delete this row|insert row (above|below))/i.test(n.textContent.trim())));
    // Remove headings left with nothing under them (repeat: one removal can empty another).
    for (let before = -1; before !== more.length;) {
      before = more.length;
      more = more.filter((n, i) => {
        if (!n.matches('.bb-ctx-sub, .bb-ctx-head')) return true;
        const next = more[i + 1];
        return !!next && !next.matches('.bb-ctx-sub') && !(n.matches('.bb-ctx-head') && next.matches('.bb-ctx-head'));
      });
    }
    // The old "Insert" and "Next to this…" headings no longer describe what is left.
    more = more.filter(n => !(n.matches('.bb-ctx-sub, .bb-ctx-head') && /^(insert$|this item$|component$|next to this|around this)/i.test(n.textContent.trim())));

    if (id === 'bb-component-menu' && keep.length) keep = [makeFlyEntry('Change version', keep)];
    if (id === 'bb-image-menu') keep.forEach(b => { if (/transcript accordion/i.test(b.textContent)) b.textContent = 'Description accordion below'; });

    // Shared actions.
    const pair = addPair(
      () => startPlacement({ kind: 'block', label: 'Empty row', html: TPL.wrapRow('<p><br></p>'), rowOnly: true, near: point }),
      () => openAdd(point));
    const change = comp ? [make('Edit component', () => openEdit(comp))] : [];
    const adds = [];
    const type = comp ? componentItemInfo(comp.el).type : null;
    const item = type ? findClickedItem(comp.el, ctx.tgt, type) : null;
    if (comp && comp.detector.items) {
      adds.push(make(item ? 'Add item below this one' : 'Add item at end', () => {
        const items = itemsOf(comp);
        const at = item ? items.indexOf(item) + 1 : 0;
        const ok = tinyWrite(() => insertItem(comp, at > 0 ? at : items.length), 'add item', { ungated: true });
        if (ok) { toast('✓ Item added', 'success'); scheduleAudit(); refreshComponentList(); }
      }, { target: item || comp.el }));
    }

    // Paragraph or line break above / below.
    const space = [];
    const spaceFor = (target, noun) => {
      space.push(head(noun));
      [['Paragraph above', () => addParagraphAfterElement(target, 'before')],
       ['Paragraph below', () => addParagraphAfterElement(target, 'after')],
       ['Line break above', () => insertBrAdjacent(target, 'before')],
       ['Line break below', () => insertBrAdjacent(target, 'after')]]
        .forEach(([label, fn]) => space.push(make(label, fn, { target })));
    };
    const block = ctx.viaParent ? null : blockAtPoint(ctx.tgt);
    if (block && block !== el) spaceFor(block, 'This ' + (block.tagName === 'P' ? 'paragraph' : block.tagName.toLowerCase()));
    if (id !== 'bb-row-menu' && id !== 'bb-link-menu') spaceFor(el, 'This ' + (id === 'bb-component-menu' ? 'component' : id === 'bb-card-menu' ? 'card' : id === 'bb-image-menu' ? 'image' : id === 'bb-table-menu' ? 'table' : 'element'));
    const spaceEntry = space.length ? [makeFlyEntry('Paragraph / line break', space)] : [];

    // Duplicate and delete.
    const dup = [], del = [];
    const removeEls = (els, label) => {
      if (tinyWrite(() => els.forEach(n => n.remove()), label, { ungated: true })) { toast('✓ Deleted', 'success'); scheduleAudit(); refreshComponentList(); }
    };
    if (item) {
      dup.push(make('Duplicate item', () => duplicateItem(comp.el, item, type), { target: item }));
      if (itemsOf(comp).length > 1) del.push(make('Delete item', () => deleteItem(comp.el, item, type), { target: item, danger: true }));
    }
    if (id === 'bb-component-menu' && comp) {
      const solo = ownsRow(comp), row = componentRow(comp.el);
      dup.push(make('Duplicate component', () => duplicateComponent(comp.el), { target: comp.el }));
      del.push(make('Delete component', () => removeEls(solo ? [row] : componentParts(comp), 'delete component'), { target: solo ? row : comp.el, danger: true }));
    } else if (id === 'bb-card-menu') {
      dup.push(make('Duplicate card', () => duplicateComponent(el), { target: el }));
      del.push(make('Delete card', () => removeEls([el], 'delete card'), { target: el, danger: true }));
    } else if (id === 'bb-image-menu') {
      dup.push(make('Duplicate image', () => {
        const ok = tinyWrite(() => {
          const clone = el.cloneNode(true);
          reidSubtree(clone, itemToken());
          el.parentNode.insertBefore(clone, el.nextSibling);
        }, 'duplicate image', { ungated: true });
        if (ok) { toast('✓ Image duplicated', 'success'); scheduleAudit(); }
      }, { target: el }));
      del.push(make('Delete image', () => removeEls([el], 'delete image'), { target: el, danger: true }));
    } else if (id === 'bb-row-menu') {
      dup.push(make('Duplicate row', () => duplicateComponent(el), { target: el }));
      del.push(make('Delete row', () => removeEls([el], 'delete row'), { target: el, danger: true }));
    }

    // "Edit parent" opens the menu of the next structural level up.
    const parent = [];
    for (let a = (id === 'bb-image-menu' || id === 'bb-row-menu') ? null : ctx.n.parentElement; a && a !== tinyDoc.body; a = a.parentElement) {
      const lv = parentLevelOf(a);
      if (!lv || lv.el === el || lv.el.contains(el) === false) continue;
      parent.push(make(`Edit parent (${lv.label.toLowerCase()})`, () => {
        _pendingCtx = { n: lv.el, tgt: ctx.tgt, x: ctx.x, y: ctx.y, label: lv.label, viaParent: true };
        try { lv.open(ctx.x, ctx.y, ctx.tgt); } finally { _pendingCtx = null; }
      }, { target: lv.el, keepOpen: true }));
      break;
    }

    if (id !== 'bb-component-menu' && spaceEntry.length) { more.push(...space); spaceEntry.length = 0; }
    const moreEntry = more.some(n => n.matches('button, .bb-chip-row') || n.querySelector('button')) ? [makeFlyEntry('More', more)] : [];
    menu.appendChild(pair.wrap);
    // Groups run from the clicked thing outward; delete goes to the red group.
    [['Change this', [...change, ...keep]], ['More', moreEntry], ['Add', [...adds, ...spaceEntry]], ['Copy', dup], ['Elsewhere', parent]]
      .filter(([, nodes]) => nodes.length)
      .forEach(([title, nodes]) => {
        const line = document.createElement('div');
        line.className = 'bb-ctx-div';
        menu.append(line, ...nodes);
      });
    del.forEach(n => menu.appendChild(n));
  }

  function attachMenuPreviews(menu, ctx) {
    menu.addEventListener('mouseover', e => {
      const btn = e.target.closest('button');
      if (!btn || !menu.contains(btn) || btn.matches('.bb-level-toggle, .bb-fly-head, .bb-crumb, .bb-ctx-close')) { hideOutlines(); return; }
      const level = btn.closest('.bb-ctx-level');
      const base = level ? level.__bbEl : ctx.n;
      const text = btn.textContent.trim();
      const cell = !level && ctx.n.closest('td, th');
      if (btn.__bbEdge) { showEdgeLine(screenRect(btn.__bbEdge.el), btn.__bbEdge.edge, 'New row here'); return; }
      if (cell && /(row (above|below)|column (left|right))/i.test(text)) {
        const table = screenRect(cell.closest('table')), c = screenRect(cell);
        if (/row above/i.test(text)) showEdgeLine({ left: table.left, right: table.right, top: c.top }, 'top', 'New row here');
        else if (/row below/i.test(text)) showEdgeLine({ left: table.left, right: table.right, bottom: c.bottom }, 'bottom', 'New row here');
        else {
          const edge = /left/i.test(text) ? 'left' : 'right';
          showEdgeLine({ top: table.top, bottom: table.bottom, [edge]: c[edge] }, edge, 'New column here');
        }
        return;
      }
      if (cell && /delete row/i.test(text)) { showOutlines([cell.parentElement], 'Will be deleted', true); return; }
      if (cell && /delete column/i.test(text)) {
        showOutlines([...cell.closest('table').rows].map(r => r.cells[cell.cellIndex]), 'Will be deleted', true); return;
      }
      if (/line break/i.test(text)) { hideOutlines(); return; }
      const danger = btn.classList.contains('bb-danger');
      if (danger || /^(convert|swap|duplicate|move|wrap)/i.test(text)) {
        // What the button acts on: its item, the row, the component, or the clicked element.
        let target = btn.__bbTarget;
        if (!target && /\brow\b/i.test(text)) target = componentRow(base);
        if (!target && /card/i.test(text)) target = base.closest('.card');
        if (!target && /component|convert|swap|accordion|tabs|carousel|timeline|flip/i.test(text)) target = componentAt(base)?.el;
        target = target || base;
        showOutlines([target], danger ? (/cut/i.test(text) ? 'Will be cut' : 'Will be removed') : 'Affected', danger);
      } else hideOutlines();
    });
    menu.addEventListener('mouseleave', hideOutlines);
  }

  let auditOutlineTimer = null;

  // Scroll to an element and outline it. Drawn over the editor, so nothing is
  // written into the page content.
  function showAuditIssue(el, label, isError) {
    if (!el || !el.isConnected) { toast('Not found in the editor', 'warn'); return; }
    // Empty or collapsed elements take up no space, so outline what holds them.
    let target = el;
    while (target.parentElement && target !== tinyDoc.body) {
      const r = target.getBoundingClientRect();
      if (isShown(target) && r.width && r.height) break;
      target = target.parentElement;
    }
    target.scrollIntoView({ block: 'center' });
    showOutlines([target], target === el ? label : `${label} (inside this area)`, isError);
    clearTimeout(auditOutlineTimer);
    auditOutlineTimer = setTimeout(hideOutlines, 3000);
  }

  function auditRow(type, title, notes, onClick) {
    const row = document.createElement('div');
    row.className = `bb-audit-row bb-audit-${type}`;
    const icon = document.createElement('span');
    icon.className = 'bb-audit-icon';
    icon.textContent = type === 'error' ? '✕' : type === 'warn' ? '⚠' : 'i';
    const msg = document.createElement('span');
    msg.className = 'bb-audit-msg';
    msg.textContent = title;
    notes.filter(Boolean).forEach(text => {
      const note = document.createElement('small');
      note.className = 'bb-audit-note';
      note.textContent = text;
      msg.appendChild(note);
    });
    row.append(icon, msg);
    if (onClick) {
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.title = 'Click to show it in the editor';
      row.addEventListener('click', onClick);
      row.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick(); } });
    }
    return row;
  }

  function refreshAuditList() {
    const list = document.getElementById('bb-tk-audit-list');
    if (!list) return;
    list.innerHTML = '';

    if (!tinyDoc) {
      list.innerHTML = '<p class="bb-hint" style="color:#dc3545">TinyMCE not found.</p>';
      return;
    }

    const { issues, errors, warnings } = runAudit();
    updateBadges(errors, warnings);

    if (!issues.length) {
      list.innerHTML = '<p class="bb-hint" style="color:#198754">✓ No issues found by the editor checks.</p>';
    }

    [...issues].sort((a, b) => (a.type === 'error' ? 0 : 1) - (b.type === 'error' ? 0 : 1)).forEach(issue => {
      list.appendChild(auditRow(issue.type, issue.msg, [],
        issue.el && (() => showAuditIssue(issue.el, issue.msg, issue.type === 'error'))));
    });

    appendViewAudit(list);
  }

  // ─── RESULTS FROM THE VIEW MODE AUDIT ───────────────────────────────────────
  // What the Audit Toolkit saved for this topic, or null.
  function readAuditHandoff() {
    if (!S) return null;
    const viewUrl = S.editUrlToViewUrl(location.pathname);
    const tid = viewUrl ? S.topicKeyFromViewUrl(viewUrl) : null;
    if (!tid) return null;
    try { return JSON.parse(localStorage.getItem('rcpi-audit:' + tid) || 'null'); } catch { return null; }
  }

  function agoText(time) {
    const min = Math.round((Date.now() - time) / 60000);
    if (min < 1) return 'less than a minute ago';
    if (min < 60) return `${min} min ago`;
    if (min < 1440) return `${Math.round(min / 60)} h ago`;
    return `${Math.round(min / 1440)} day(s) ago`;
  }

  // Keep in step with locatorKey() in audit-toolkit.user.js.
  function auditLocatorKey(el) {
    const url = el.getAttribute('src') || el.getAttribute('href') || '';
    return {
      file: url.split(/[?#]/)[0].split('/').filter(Boolean).pop() || '',
      text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
    };
  }

  // Find the editor element matching an audit description: same address and
  // text first, then address only, then text only.
  function findAuditElement(loc) {
    if (!loc || !tinyDoc?.body) return null;
    const all = [...tinyDoc.body.getElementsByTagName(loc.tag)].map(el => ({ el, ...auditLocatorKey(el) }));
    let same = all.filter(c => c.file === loc.file && c.text === loc.text);
    if (!same.length && loc.file) same = all.filter(c => c.file === loc.file);
    if (!same.length && loc.text) same = all.filter(c => c.text === loc.text);
    return (same[loc.n] || same[0])?.el || null;
  }

  function appendViewAudit(list) {
    const data = readAuditHandoff();
    if (!data) return;
    [['a11y', 'View mode accessibility check'], ['links', 'View mode link check']].forEach(([key, name]) => {
      const section = data[key];
      if (!section?.items) return;
      const head = document.createElement('div');
      head.className = 'bb-snip-divider';
      head.textContent = `${name}, ${agoText(section.at)}`;
      list.appendChild(head);
      if (!section.items.length) {
        const none = document.createElement('p');
        none.className = 'bb-hint';
        none.textContent = 'Nothing to fix.';
        list.appendChild(none);
      }
      section.items.forEach(item => {
        const found = findAuditElement(item.loc);
        list.appendChild(auditRow(item.sev, item.title, [
          item.how && `How to fix: ${item.how}`,
          item.how && item.detail,
          item.loc ? (!found && 'Not found in the editor') : 'Applies to the whole page',
        ], found && (() => { syncTinyRefs(); showAuditIssue(findAuditElement(item.loc), item.title, item.sev === 'error'); })));
      });
      if (section.total > section.items.length) {
        const more = document.createElement('p');
        more.className = 'bb-hint';
        more.textContent = `${section.total - section.items.length} more in the view mode audit.`;
        list.appendChild(more);
      }
    });
  }

  function updateBadges(errors, warnings) {
    const badges = document.getElementById('bb-tk-badges');
    if (!badges) return;
    badges.innerHTML = '';
    if (errors) {
      const b = document.createElement('span');
      b.className = 'bb-badge bb-badge-error';
      b.textContent = errors;
      b.title = `${errors} error(s)`;
      badges.appendChild(b);
    }
    if (warnings) {
      const b = document.createElement('span');
      b.className = 'bb-badge bb-badge-warn';
      b.textContent = warnings;
      b.title = `${warnings} warning(s)`;
      badges.appendChild(b);
    }
  }

  function scheduleAudit() {
    clearTimeout(auditTimer);
    auditTimer = setTimeout(() => {
      const { errors, warnings } = runAudit();
      updateBadges(errors, warnings);
      updateWordCount();
      // Refresh audit list if that tab is active
      if (activeTab() === 'audit') {
        refreshAuditList();
      }
    }, AUDIT_DEBOUNCE_MS);
  }

  // ─── WORD COUNT / READING TIME ──────────────────────────────────────────────
  function updateWordCount() {
    const el = document.getElementById('bb-tk-wordcount');
    if (!el) return;
    const ed = getTinyEditor();
    if (!ed) { el.textContent = '—'; return; }
    const text = (ed.getBody().textContent || '').replace(/\u00a0/g, ' ').trim();
    const words = text ? text.split(/\s+/).length : 0;
    const chars = text.length;
    // average adult reading ~200 wpm
    const mins = words / 200;
    const readTime = words === 0 ? '0 min'
      : mins < 1 ? '<1 min'
      : Math.round(mins) + ' min';
    el.textContent = `${words.toLocaleString()} words · ${chars.toLocaleString()} chars · ~${readTime} read`;
  }

  // ─── SNAPSHOTS ──────────────────────────────────────────────────────────────
  // Stored via GM as a JSON array of { kind, page, html, ts }. Each page keeps its
  // own slots: 'auto' (page opens), 'manual', and 'change' (taken before a rule
  // run or restore). Only the newest SNAP_PAGES pages are kept.
  // Entries saved before 10.3.3 have no page, so they are never listed.
  const SNAP_KEY = 'bb-snapshots';
  const SNAP_MAX = { auto: 3, manual: 5, change: 5 };
  const SNAP_PAGES = 15;
  const SNAP_LABEL = { auto: '🕒 Page opened', manual: '📸 Saved by you', change: '🛟 Before a change' };

  function currentPageKey() {
    const path = location.pathname;
    const ou = path.match(/\/(?:lessons|content)\/(\d+)\//);
    const topic = path.match(/\/loadActivity\/[a-z]+\/(\d+)/i);
    const unit = path.match(/\/loadUnit\/(\d+)/i);
    if (ou && topic) return `${ou[1]}:t${topic[1]}`;
    if (ou && unit) return `${ou[1]}:u${unit[1]}`;
    return 'path:' + path;
  }

  function loadSnapshots() {
    try { return JSON.parse(GM_getValue(SNAP_KEY, '[]')) || []; }
    catch { return []; }
  }
  function saveSnapshots(list) {
    try { GM_setValue(SNAP_KEY, JSON.stringify(list)); return true; }
    catch (err) { dbg('snap save failed', err); return false; }
  }
  function pruneSnapshots(list) {
    const counts = {};
    const pages = [];
    const keep = [];
    for (let i = list.length - 1; i >= 0; i--) { // newest first
      const s = list[i];
      if (!s.page) { keep.push(s); continue; } // legacy entry: leave untouched
      if (!pages.includes(s.page)) pages.push(s.page);
      if (pages.indexOf(s.page) >= SNAP_PAGES) continue;
      const k = s.page + '|' + s.kind;
      counts[k] = (counts[k] || 0) + 1;
      if (counts[k] <= (SNAP_MAX[s.kind] || 1)) keep.push(s);
    }
    return keep.reverse();
  }
  function takeSnapshot(kind) {
    const ed = getTinyEditor();
    if (!ed) { if (kind === 'manual') toast('Editor not found', 'error'); return false; }
    let html;
    try { html = ed.getContent(); } catch { html = ed.getBody().innerHTML; }
    if (!html) return false;
    const page = currentPageKey();
    const list = loadSnapshots();
    // de-dupe: skip if identical to this page's most recent snapshot
    const last = list.filter(s => s.page === page).pop();
    if (last && last.html === html) {
      if (kind === 'manual') toast('No changes since the last snapshot', 'warn');
      return true;
    }
    list.push({ kind, page, html, ts: Date.now() });
    const ok = saveSnapshots(pruneSnapshots(list));
    if (kind === 'manual') toast(ok ? '📸 Snapshot saved' : 'Snapshot could not be saved', ok ? 'success' : 'error');
    dbg('snapshot taken:', kind, page);
    return ok;
  }

  function showSnapshots() {
    const page = currentPageKey();
    const list = loadSnapshots().filter(s => s.page === page).reverse(); // newest first
    if (!list.length) { toast('No snapshots for this page yet', 'warn'); return; }
    let html = '<div style="font-size:13px;">Snapshots for this page only. Preview one to compare it with the page now.</div>';
    list.forEach((s, i) => {
      const when = new Date(s.ts).toLocaleString();
      const sizeKb = Math.round(s.html.length / 1024);
      html += `<div class="bb-snap-row">
        <div><b>${SNAP_LABEL[s.kind] || 'Snapshot'}</b> · ${escapeHtml(when)} · ~${sizeKb} KB</div>
        <button class="bb-btn bb-btn-goto bb-snap-restore" data-i="${i}">Preview</button>
      </div>`;
    });
    showModal('Snapshots', html);
    const modal = document.getElementById('bb-modal');
    if (!modal) return;
    modal.querySelectorAll('.bb-snap-restore').forEach(btn => {
      btn.addEventListener('click', () => {
        const snap = list[parseInt(btn.getAttribute('data-i'), 10)];
        const ed = getTinyEditor();
        if (!snap || !ed) { toast('Editor not found', 'error'); return; }
        const parse = h => new DOMParser().parseFromString(h, 'text/html').body;
        showChangePreview({
          title: 'Preview: restore snapshot',
          before: parse(ed.getContent()), after: parse(snap.html),
          notes: ['Restoring replaces all editor content with the "After" version. A snapshot of the page as it is now is saved first.'],
          confirmLabel: 'Restore this snapshot',
          onConfirm: () => {
            if (snap.page !== currentPageKey()) { toast('This snapshot belongs to another page', 'error'); return; }
            const live = getTinyEditor();
            if (!live) { toast('Editor not found', 'error'); return; }
            // take a safety snapshot of the current state before overwriting
            if (!takeSnapshot('change')) { toast('Could not save a safety snapshot, nothing restored', 'error'); return; }
            try {
              live.setContent(snap.html);
              live.setDirty(true);
              live.dispatch('input');
              toast('✓ Snapshot restored', 'success');
              scheduleAudit();
              refreshComponentList();
            } catch (err) {
              dbg('restore failed', err);
              toast('Could not restore snapshot', 'error');
            }
            modal.remove();
          }
        });
      });
    });
  }

  // ─── CHANGE PREVIEW ─────────────────────────────────────────────────────────
  // Shows the blocks that differ between two <body> elements, before and after.
  // Nothing is written unless the confirm button is pressed.
  const PREVIEW_MAX = 20;

  // Exact copy of the page body inside an inert document.
  function copyBody(body) {
    const doc = body.ownerDocument.implementation.createHTMLDocument('');
    for (const a of Array.from(body.ownerDocument.documentElement.attributes)) doc.documentElement.setAttribute(a.name, a.value);
    const copy = doc.importNode(body, true);
    doc.documentElement.replaceChild(copy, doc.body);
    return copy;
  }

  function previewNodes(el) {
    return Array.from(el.childNodes).filter(n =>
      n.nodeType === 1 ? !n.hasAttribute('data-mce-bogus') : (n.nodeType === 3 && n.nodeValue.trim() !== ''));
  }
  const previewKey = n => n.nodeType === 1 ? n.outerHTML : n.nodeValue;

  // Longest-common-subsequence diff. Returns runs of { same } or { del, add }.
  function diffRuns(a, b, key) {
    const A = a.map(key), B = b.map(key);
    let start = 0;
    while (start < A.length && start < B.length && A[start] === B[start]) start++;
    let endA = A.length, endB = B.length;
    while (endA > start && endB > start && A[endA - 1] === B[endB - 1]) { endA--; endB--; }
    const n = endA - start, m = endB - start;
    const runs = [];
    let run = null;
    const push = (side, item) => { if (!run) { run = { del: [], add: [] }; runs.push(run); } run[side].push(item); };
    if (n * m > 4e6) { // too large to compare item by item
      a.slice(start, endA).forEach(x => push('del', x));
      b.slice(start, endB).forEach(x => push('add', x));
      return runs;
    }
    const L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        L[i][j] = A[start + i] === B[start + j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && A[start + i] === B[start + j]) { run = null; i++; j++; }
      else if (i < n && (j >= m || L[i + 1][j] >= L[i][j + 1])) push('del', a[start + i++]);
      else push('add', b[start + j++]);
    }
    return runs;
  }

  // Changed blocks. Descends into unchanged wrappers so a change is shown at row level.
  function changedBlocks(before, after) {
    const out = [];
    const attrs = el => Array.from(el.attributes).map(a => a.name + '=' + a.value).sort().join('|');
    diffRuns(previewNodes(before), previewNodes(after), previewKey).forEach(run => {
      const alike = (x, y) => !!y && x.nodeName === y.nodeName && x.className === y.className;
      const paired = run.del.length === run.add.length ||
        run.del.slice(0, run.add.length).every((x, k) => alike(x, run.add[k]));
      if (paired) {
        if (run.add.length > run.del.length) out.push({ del: [], add: run.add.slice(run.del.length) });
        run.del.forEach((x, k) => {
          const y = run.add[k];
          if (!y) { out.push({ del: [x], add: [] }); return; }
          const wrapper = x.nodeType === 1 && y.nodeType === 1 && x.tagName === y.tagName &&
            !x.classList.contains('row') && attrs(x) === attrs(y) &&
            previewNodes(x).length > 1 && previewNodes(x).every(c => c.nodeType === 1 && c.tagName === 'DIV');
          if (wrapper) out.push(...changedBlocks(x, y));
          else out.push({ del: [x], add: [y] });
        });
      } else out.push(run);
    });
    return out;
  }

  function codeLines(nodes) {
    return nodes.map(previewKey).join('\n').replace(/>\s*</g, '>\n<').split('\n').filter(l => l.trim());
  }

  function codeDiffHtml(del, add) {
    return diffRuns(codeLines(del), codeLines(add), l => l).map(r =>
      r.del.map(l => `<div class="bb-pv-del">Removed: ${escapeHtml(l)}</div>`).join('') +
      r.add.map(l => `<div class="bb-pv-add">Added: ${escapeHtml(l)}</div>`).join('')).join('<hr>');
  }

  function previewFrameDoc(nodes) {
    const styles = tinyDoc ? Array.from(tinyDoc.querySelectorAll('link[rel="stylesheet"], style')).map(n => n.outerHTML).join('') : '';
    const base = tinyDoc ? `<base href="${escapeHtml(tinyDoc.baseURI)}">` : '';
    const inner = nodes.map(n => n.nodeType === 1 ? n.outerHTML : escapeHtml(n.nodeValue)).join('');
    // Hidden panels are forced open so changes inside them can be seen.
    return `<!doctype html><html><head><meta charset="utf-8">${base}${styles}<style>body{margin:8px!important}.collapse,.tab-pane,.carousel-item{display:block!important;opacity:1!important;visibility:visible!important}</style></head><body>${inner || '<p><em>Nothing here</em></p>'}</body></html>`;
  }

  function showChangePreview({ title, before, after, notes, confirmLabel, onConfirm }) {
    const old = document.getElementById('bb-preview');
    if (old) old.remove();
    syncTinyRefs();
    const ed = getTinyEditor();
    const page = currentPageKey();
    const openedWith = ed ? ed.getContent() : '';
    const blocks = changedBlocks(before, after);
    const shown = blocks.slice(0, PREVIEW_MAX);

    const overlay = document.createElement('div');
    overlay.id = 'bb-preview';
    overlay.innerHTML = `
      <div class="bb-pv-card" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
        <div class="bb-pv-head">${escapeHtml(title)}</div>
        <div class="bb-pv-body">
          ${(notes || []).map(n => `<div class="bb-pv-note">${escapeHtml(n)}</div>`).join('')}
          <p><b>${blocks.length ? `${blocks.length} block(s) will change.` : 'No change to the page content.'}</b>${blocks.length > shown.length ? ` Showing the first ${shown.length}.` : ''}</p>
          ${shown.map((b, i) => `
            <div class="bb-pv-block">
              <div class="bb-pv-title">Change ${i + 1}</div>
              <div class="bb-pv-cols">
                <div><div class="bb-pv-label">Before</div><iframe sandbox="allow-same-origin" title="Change ${i + 1} before" data-i="${i}" data-side="del"></iframe></div>
                <div><div class="bb-pv-label">After</div><iframe sandbox="allow-same-origin" title="Change ${i + 1} after" data-i="${i}" data-side="add"></iframe></div>
              </div>
              <details><summary>Show code changes</summary><div class="bb-pv-code">${codeDiffHtml(b.del, b.add)}</div></details>
            </div>`).join('')}
        </div>
        <div class="bb-pv-actions"><button class="bb-btn bb-btn-img bb-pv-ok">${escapeHtml(confirmLabel)}</button> <button class="bb-btn bb-btn-goto bb-pv-cancel">Cancel</button></div>
      </div>`;
    overlay.querySelectorAll('iframe').forEach(f => {
      f.srcdoc = previewFrameDoc(shown[+f.getAttribute('data-i')][f.getAttribute('data-side')]);
    });
    overlay.querySelector('.bb-pv-cancel').addEventListener('click', () => overlay.remove());
    overlay.querySelector('.bb-pv-ok').addEventListener('click', () => {
      overlay.remove();
      const live = getTinyEditor();
      if (!live || page !== currentPageKey() || live.getContent() !== openedWith) {
        toast('The page changed after this preview. Nothing applied, preview again', 'warn');
        return;
      }
      onConfirm();
    });
    document.body.appendChild(overlay);
  }

  // ─── COMPONENT SNIPPETS ─────────────────────────────────────────────────────
  // Save a configured row/component to a named slot (GM-stored) and re-insert it
  // later. Stored as a JSON array of { name, html, ts }.
  const SNIP_KEY = 'bb-snippets';
  const SNIP_MAX = 30;

  function loadSnippets() {
    try { return JSON.parse(GM_getValue(SNIP_KEY, '[]')) || []; }
    catch { return []; }
  }
  function saveSnippets(list) {
    try { GM_setValue(SNIP_KEY, JSON.stringify(list.slice(0, SNIP_MAX))); } catch (err) { dbg('snip save failed', err); }
  }

  // Save a row element as a snippet (prompts for a name).
  function saveRowAsSnippet(rowEl) {
    if (!rowEl) return;
    const name = window.prompt('Name this snippet:', '');
    if (name == null) return;
    const nm = name.trim();
    if (!nm) { toast('No name given', 'warn'); return; }
    const html = rowEl.outerHTML;
    const list = loadSnippets();
    // replace if the same name already exists, else add to the top
    const existing = list.findIndex(s => s.name.toLowerCase() === nm.toLowerCase());
    const entry = { name: nm, html, ts: Date.now() };
    if (existing >= 0) list[existing] = entry; else list.unshift(entry);
    saveSnippets(list);
    toast(`✓ Snippet "${nm}" saved`, 'success');
    if (activeTab() === 'add') refreshSnippetList();
  }


  function deleteSnippet(name) {
    const list = loadSnippets().filter(s => s.name !== name);
    saveSnippets(list);
    refreshSnippetList();
  }

  // Render the snippet library (lives on the Add tab).
  function refreshSnippetList() {
    const wrap = document.getElementById('bb-tk-snip-list');
    if (!wrap) return;
    const list = loadSnippets();
    if (!list.length) {
      wrap.innerHTML = '<p class="bb-hint">No saved snippets yet. Alt+right-click a row, then Save row as snippet.</p>';
      return;
    }
    wrap.innerHTML = '';
    list.forEach(s => {
      const row = document.createElement('div');
      row.className = 'bb-comp-row';
      const label = document.createElement('span');
      label.className = 'bb-comp-label';
      label.textContent = s.name;
      label.title = new Date(s.ts).toLocaleString();
      const actions = document.createElement('span');
      actions.className = 'bb-comp-actions';
      const ins = document.createElement('button');
      ins.className = 'bb-btn bb-btn-plus';
      ins.textContent = 'Place';
      ins.addEventListener('click', () => placementFromHtml(s.name, s.html));
      const del = document.createElement('button');
      del.className = 'bb-btn bb-btn-goto';
      del.textContent = '🗑';
      del.title = 'Delete snippet';
      del.addEventListener('click', () => deleteSnippet(s.name));
      actions.appendChild(ins);
      actions.appendChild(del);
      row.appendChild(label);
      row.appendChild(actions);
      wrap.appendChild(row);
    });
  }


  // ─── TWO-COLUMN TEMPLATES ───────────────────────────────────────────────────
  // Convert a selected paragraph into a 2-column layout. Templates mirror the
  // block builder's image-column / icon-card output exactly. The paragraph text
  // is injected into the text column; the other column gets a placeholder.

  // (Old standalone two-column templates removed — the paragraph→columns menu
  // now uses the ground-truth TPL.col* templates which match the live output.)


  // ─── REPLACE-WHOLE-COMPONENT ────────────────────────────────────────────────
  // Approach: clone the WHOLE enclosing row (so the "Open All" button, col-12,
  // and deletion-guards travel with it), then append one more item by cloning an
  // EXISTING item from the live component and clearing it. Cloning a live item
  // guarantees the new item's structure exactly matches the others — no
  // hand-written template that can drift out of sync. Fresh IDs prevent
  // collisions. Output is wrapped/prefixed so TinyMCE pastes the full row intact.

  // Replace every id in a subtree with a fresh suffixed id, fixing the matching
  // aria/data references so the accordion/tab wiring stays internally consistent.
  function reidSubtree(root, token) {
    root.querySelectorAll('[id]').forEach(node => {
      const oldId = node.id;
      const newId = oldId + '-' + token;
      node.id = newId;
      root.querySelectorAll(`[data-bs-target="#${cssEsc(oldId)}"]`)
        .forEach(r => r.setAttribute('data-bs-target', '#' + newId));
      root.querySelectorAll(`[aria-controls="${cssEsc(oldId)}"]`)
        .forEach(r => r.setAttribute('aria-controls', newId));
      root.querySelectorAll(`[aria-labelledby="${cssEsc(oldId)}"]`)
        .forEach(r => r.setAttribute('aria-labelledby', newId));
    });
  }

  // Empty out the editable text in a cloned item so the user starts fresh,
  // while keeping the structure intact.
  function blankEditableText(item) {
    // Heading: the editable span inside the toggle button / nav link / card front
    item.querySelectorAll('.accordion-button span[contenteditable="true"], ' +
                          '.nav-link span[contenteditable="true"], ' +
                          '.flip-card-front-content [contenteditable="true"] h3')
        .forEach(s => { s.textContent = 'New item'; });
    // Body: editable content areas -> single empty paragraph
    item.querySelectorAll('.accordion-body [contenteditable="true"], ' +
                          '.tab-pane [contenteditable="true"], ' +
                          '.flip-card-back-body [contenteditable="true"]')
        .forEach(b => { b.innerHTML = '<p>New content</p>'; });
    // Timeline entry: date, title, description
    item.querySelectorAll('.timeline-date').forEach(p => { p.textContent = 'Date'; });
    item.querySelectorAll('.timeline-content :is(h1,h2,h3,h4,h5,h6) span[contenteditable="true"]').forEach(sp => { sp.textContent = 'Title'; });
    item.querySelectorAll('.timeline-content > div[contenteditable="true"]').forEach(d => { if (!d.querySelector('.timeline-date')) d.innerHTML = '<p>Description.</p>'; });
  }

  function appendCarouselSlide(compEl, itemSel, token) {
    // The carousel id lives on the .carousel element. compEl may be that
    // element or contain it.
    const carousel = compEl.classList.contains('carousel') ? compEl : compEl.querySelector('.carousel');
    const carId = (carousel && carousel.id) || (compEl.id || '');
    const inner = compEl.querySelector('.carousel-inner');
    const slides = inner ? inner.querySelectorAll('.carousel-item') : compEl.querySelectorAll('.carousel-item');
    if (!slides.length || !inner) return false;

    const newIndex = slides.length;            // 0-based index of the new slide
    const newTotal = slides.length + 1;        // total after adding
    const newSlideId = carId ? `${carId}-item-${newIndex}` : `carousel-item-${token}`;

    // --- clone the last slide ---
    const clone = slides[slides.length - 1].cloneNode(true);
    clone.classList.remove('active');
    clone.id = newSlideId;
    clone.setAttribute('aria-label', `${newTotal} of ${newTotal}`);
    // freshen any inner ids (reveal buttons etc.) but keep the slide id we set
    const slideIdBackup = clone.id;
    reidSubtree(clone, token);
    clone.id = slideIdBackup;
    inner.appendChild(clone);

    // --- update every slide's "N of M" aria-label to the new total ---
    inner.querySelectorAll('.carousel-item').forEach((s, i) => {
      s.setAttribute('aria-label', `${i + 1} of ${newTotal}`);
    });

    // --- add a matching indicator button ---
    const indicators = compEl.querySelector('.carousel-indicators');
    if (indicators) {
      const btns = indicators.querySelectorAll('button');
      const lastBtn = btns[btns.length - 1];
      const newBtn = lastBtn
        ? lastBtn.cloneNode(true)
        : tinyDoc.createElement('button');
      newBtn.setAttribute('type', 'button');
      if (carId) newBtn.setAttribute('data-bs-target', '#' + carId);
      newBtn.setAttribute('data-bs-slide-to', String(newIndex));
      newBtn.setAttribute('role', 'tab');
      newBtn.setAttribute('aria-controls', newSlideId);
      newBtn.setAttribute('aria-label', `Slide ${newTotal}`);
      newBtn.classList.remove('active');
      newBtn.removeAttribute('aria-current');
      newBtn.setAttribute('aria-selected', 'false');
      // strip any trailing <br> bogus node the clone might carry
      indicators.appendChild(newBtn);
    }
    return true;
  }

  // Tabs: clone the last nav item and its pane.
  function appendTab(compEl, itemSel, token) {
    const navLinks = compEl.querySelectorAll('.nav-link');
    if (!navLinks.length) return false;
    const lastLink = navLinks[navLinks.length - 1];
    const lastLi = lastLink.closest('.nav-item') || lastLink;

    // Locate the .tab-content (sibling for horizontal, descendant for
    // vertical) via the shared helper so all tab ops agree.
    const tabContent = findTabContent(compEl);

    const oldTarget = lastLink.getAttribute('data-bs-target'); // "#...-content-N"
    const oldPaneId = oldTarget ? oldTarget.slice(1) : null;
    const oldTabId  = lastLink.id;                              // "...-tab-N"
    const newPaneId = (oldPaneId || 'pane') + '-' + token;
    const newTabId  = (oldTabId  || 'tab')  + '-' + token;

    // --- Clone the nav <li> ---
    const navClone = lastLi.cloneNode(true);
    const navCloneLink = navClone.matches('.nav-link') ? navClone : navClone.querySelector('.nav-link');
    if (navCloneLink) {
      navCloneLink.id = newTabId;
      navCloneLink.setAttribute('data-bs-target', '#' + newPaneId);
      navCloneLink.setAttribute('aria-controls', newPaneId);
      navCloneLink.setAttribute('aria-selected', 'false');
      navCloneLink.classList.remove('active');
      // The editable LABEL span is the one WITHOUT the deletion-guard class.
      const labelSpan = [...navCloneLink.querySelectorAll('span[contenteditable="true"]')]
        .find(s => !s.classList.contains('deletion-guard'));
      if (labelSpan) labelSpan.textContent = 'New tab';
    }
    lastLi.parentNode.appendChild(navClone);

    // --- Clone the matching pane ---
    if (oldPaneId && tabContent) {
      const pane = tabContent.querySelector('#' + cssEsc(oldPaneId))
                || [...tabContent.children].find(c => c.id === oldPaneId);
      if (pane) {
        const paneClone = pane.cloneNode(true);
        paneClone.id = newPaneId;
        paneClone.classList.remove('active', 'show');
        paneClone.setAttribute('aria-labelledby', newTabId);
        const body = paneClone.querySelector('[contenteditable="true"]');
        if (body) body.innerHTML = '<h3>New tab</h3><p>New content</p>';
        tabContent.appendChild(paneClone);
      } else {
        dbg('tab pane not found for id', oldPaneId, '- nav added without pane');
      }
    } else {
      dbg('tab-content not located; pane not created. tabContent=', !!tabContent, 'oldPaneId=', oldPaneId);
    }
    return true;
  }

  // A click on a nav item, or on a pane (mapped back to its nav item).
  function clickedTab(compEl, tgt) {
    const li = tgt.closest('.nav-item');
    if (li) return li;
    const pane = tgt.closest('.tab-pane');
    if (!pane || !pane.id) return null;
    const find = root => root && root.querySelector(`.nav-link[data-bs-target="#${cssEsc(pane.id)}"]`);
    const link = find(compEl) || find(compEl.parentElement);
    return link ? (link.closest('.nav-item') || link) : null;
  }

  function duplicateTab(compEl, item, token) {
    // reuse appendOneItem's pairing logic by cloning this specific item
    const clone = item.cloneNode(true);
    const link = clone.querySelector('.nav-link') || clone;
    const origLink = item.querySelector('.nav-link') || item;
    const oldTarget = origLink.getAttribute('data-bs-target');
    const oldPaneId = oldTarget ? oldTarget.slice(1) : null;
    const newPaneId = (oldPaneId || 'pane') + '-' + token;
    const newTabId = (origLink.id || 'tab') + '-' + token;
    link.id = newTabId;
    link.setAttribute('data-bs-target', '#' + newPaneId);
    link.setAttribute('aria-controls', newPaneId);
    link.setAttribute('aria-selected', 'false');
    link.classList.remove('active');
    item.parentNode.insertBefore(clone, item.nextSibling);
    // clone the pane
    const tabContent = findTabContent(compEl);
    if (oldPaneId && tabContent) {
      const pane = tabContent.querySelector('#' + cssEsc(oldPaneId));
      if (pane) {
        const pc = pane.cloneNode(true);
        pc.id = newPaneId; pc.classList.remove('active', 'show');
        pc.setAttribute('aria-labelledby', newTabId);
        pane.parentNode.insertBefore(pc, pane.nextSibling);
      }
    }
  }

  // Remove a tab and its pane; keep one tab active.
  function removeTab(compEl, item) {
    const link = item.querySelector('.nav-link') || item;
    const target = link.getAttribute('data-bs-target');
    const tabContent = findTabContent(compEl);
    if (target && tabContent) { const p = tabContent.querySelector(target); if (p) p.remove(); }
    const wasActive = link.classList.contains('active');
    item.remove();
    // if we removed the active tab, activate the first remaining
    if (wasActive) {
      const firstLink = compEl.querySelector('.nav-link');
      const firstPane = tabContent && tabContent.querySelector('.tab-pane');
      if (firstLink) { firstLink.classList.add('active'); firstLink.setAttribute('aria-selected', 'true'); }
      if (firstPane) firstPane.classList.add('active', 'show');
    }
  }

  // Append one new item to a component. Returns true on success.
  function appendOneItem(compEl, type, itemSel) {
    const items = itemsBehaviour(type);
    return !!items && items.append(compEl, itemSel, itemToken());
  }

  // ─── COMPONENT CONVERSION ───────────────────────────────────────────────────
  // Every "header + revealed content" component reduces to a list of
  // { heading, bodyHTML } pairs. We extract those from the source component,
  // then re-emit them as a different component type. This powers
  // accordion <-> tabs <-> flipcards conversion.

  // Convertible "kind" of an element ('accordion', 'flipcards'...), else null.
  function componentKind(el) {
    const def = COMPONENT_DETECTORS.find(d => d.kind && el.matches(d.sel) && (!d.match || d.match(el)));
    return def ? def.kind : null;
  }

  // Pull { heading, bodyHTML } pairs out of any supported component.
  function extractPairs(el, kind) {
    const pairs = [];
    if (kind === 'accordion' || kind === 'numbered-accordion' || kind === 'icon-accordion') {
      el.querySelectorAll('.accordion-item').forEach(item => {
        const btn = item.querySelector('.accordion-button');
        // heading = the editable span inside the button (skip the icon <i> and
        // the trailing ms-auto span on icon accordions)
        const span = btn && (btn.querySelector('span[contenteditable="true"]') || btn.querySelector('span:not(.ms-auto)'));
        const heading = (span ? span.textContent : (btn ? btn.textContent : '')).trim();
        const body = item.querySelector('.accordion-body [contenteditable="true"]')
                  || item.querySelector('.accordion-body');
        const ico = btn && btn.querySelector('i.bi, i.icon');
        pairs.push({ heading, bodyHTML: body ? body.innerHTML.trim() : '', iconClass: ico ? ico.className : '' });
      });
    } else if (kind === 'horizontal-tabs' || kind === 'vertical-tabs') {
      // Locate .tab-content (descendant for vertical, sibling for horizontal).
      const tabContent = findTabContent(el);
      el.querySelectorAll('.nav-link').forEach(link => {
        // Editable label span = the one without the deletion-guard class.
        const labelSpan = [...link.querySelectorAll('span[contenteditable="true"]')]
          .find(s => !s.classList.contains('deletion-guard')) || link;
        const heading = labelSpan.textContent.trim();
        const targetSel = link.getAttribute('data-bs-target');
        let bodyHTML = '';
        if (targetSel && tabContent) {
          const pane = tabContent.querySelector(targetSel)
                    || [...tabContent.children].find(c => '#' + c.id === targetSel);
          const inner = pane && ([...pane.querySelectorAll('[contenteditable="true"]')].find(e => !e.classList.contains('deletion-guard')) || pane);
          bodyHTML = inner ? inner.innerHTML.trim() : '';
        }
        pairs.push({ heading, bodyHTML });
      });
    } else if (kind === 'flipcards') {
      // Cards live in col-12 col-sm-6 > flip-card-container (no .flip-card-wrapper)
      el.querySelectorAll('.flip-card-container').forEach(card => {
        const front = card.querySelector('.flip-card-front-content [contenteditable="true"]')
                   || card.querySelector('.flip-card-front-content');
        const backHead = card.querySelector('.flip-card-header-primary [contenteditable="true"]');
        const backBody = card.querySelector('.flip-card-back-body [contenteditable="true"]')
                  || card.querySelector('.flip-card-back-body');
        // Use the front title as the heading; keep back-heading + back-body
        const heading = front ? front.textContent.trim() : '';
        const backHeading = backHead ? backHead.textContent.trim() : heading;
        pairs.push({
          heading,
          backHeading,
          bodyHTML: backBody ? backBody.innerHTML.trim() : '',
        });
      });
    }
    return pairs;
  }

  // Build a fresh component of `targetKind` from extracted pairs, using the
  // ground-truth templates so the output matches the live block-builder exactly.
  // Build the inner markup (Open All wrapper + accordion) for a numbered or
  // icon accordion from { heading, bodyHTML, iconClass } pairs.
  function accordionVariantHTML(pairs, targetKind) {
    const numbered = targetKind === 'numbered-accordion';
    const id = uid(numbered ? 'numberedAccordion' : 'iconAccordion');
    const items = pairs.map((p, i) => {
      const tmp = document.createElement('div');
      tmp.innerHTML = numbered ? genNumberedAccordionItem(id, i) : genIconAccordionItem(id, i);
      const span = tmp.querySelector('.accordion-button span[contenteditable="true"]');
      if (span) span.textContent = (p.heading || 'Heading') + ' ';
      const bodyEd = tmp.querySelector('.accordion-body [contenteditable="true"]');
      if (bodyEd) bodyEd.innerHTML = p.bodyHTML || '<p>Content </p>';
      if (!numbered && p.iconClass) { const ico = tmp.querySelector('.accordion-button i'); if (ico) ico.className = p.iconClass; }
      return tmp.innerHTML;
    }).join('');
    return accordionOpenAllWrap(id, `<div class="accordion ${numbered ? 'numbered-accordion' : 'icon-accordion'}" id="${id}">${items}</div>`);
  }

  function buildFromPairs(pairs, targetKind) {
    if (targetKind === 'numbered-accordion' || targetKind === 'icon-accordion') {
      return TPL.wrapRow(accordionVariantHTML(pairs, targetKind));
    }
    if (targetKind === 'accordion') {
      const id = uid('accordion');
      const items = pairs.map((p, i) =>
        TPL.accordionItem(id, i, escapeHtml(p.heading || 'Heading'), p.bodyHTML || '<p>Content</p>')
      ).join('');
      return TPL.wrapRow(TPL.accordion(id, items));
    }
    if (targetKind === 'horizontal-tabs') {
      const id = uid('tabs');
      const navs  = pairs.map((p, i) => TPL.hTabNav(id, i, escapeHtml(p.heading || 'Tab'), i === 0)).join('');
      const panes = pairs.map((p, i) => TPL.hTabPane(id, i, p.bodyHTML || '<p>Content</p>', i === 0)).join('');
      return TPL.wrapRow(TPL.horizontalTabs(id, navs, panes));
    }
    if (targetKind === 'flipcards') {
      const colClass = flipColClass(pairs.length);
      const cards = pairs.map((p, i) => TPL.flipCard(
        i,
        escapeHtml(p.heading || 'Front Title'),
        escapeHtml(p.backHeading || p.heading || 'Back Title'),
        // flip-card-back-body is a <p>; strip wrapping tags from bodyHTML if it
        // was a single paragraph, else use text
        (p.bodyHTML && p.bodyHTML.replace(/<[^>]+>/g, '').trim()) || 'Content',
        colClass
      )).join('');
      return TPL.wrapRow(TPL.flipCards(cards));
    }
    return null;
  }

  // ─── CONVERT MENU ───────────────────────────────────────────────────────────
  // ─── COMPONENT MENU (item-ops + convert + duplicate) ────────────────────────
  // Identify the "kind" of component and the specific repeatable ITEM the user
  // clicked, so we can offer delete / move up / move down on that item, plus
  // duplicate-item, convert, and duplicate-whole-component.

  // For a component element, return { type, itemSel, items, kind } describing how
  // to find its repeatable items.
  // Canonical .tab-content locator, used by every tab operation so they all
  // agree on where the panes live. Horizontal tabs: compEl is the <ul>, content
  // is a SIBLING inside the shared .col-12. Vertical tabs: compEl is the
  // .vertical-tabs-wrapper and content is a DESCENDANT. We try, in order:
  // descendant, parent's subtree (covers the horizontal sibling case), and the
  // immediate next sibling, so a single call works for both layouts.
  function findTabContent(compEl) {
    if (!compEl) return null;
    let tc = compEl.querySelector('.tab-content');
    if (tc) return tc;
    if (compEl.parentElement) {
      tc = compEl.parentElement.querySelector('.tab-content');
      if (tc) return tc;
    }
    if (compEl.nextElementSibling && compEl.nextElementSibling.classList.contains('tab-content')) {
      return compEl.nextElementSibling;
    }
    return null;
  }

  function componentItemInfo(compEl) {
    // Map the component element to a detector type.
    const comps = detectComponents();
    const match = comps.find(c => c.el === compEl)
      || comps.find(c => compEl.contains(c.el) || c.el.contains(compEl));
    const type = match ? match.type : null;
    let itemSel = match ? match.detector.itemSel : null;

    // Carousels/reveal handled specially below; for tabs the item is .nav-item.
    return { type, itemSel };
  }

  // Given the click target and component, find the specific item element.
  function findClickedItem(compEl, tgt, type) {
    const def = TYPE_DEF[type];
    return def?.items ? def.items.clicked(compEl, tgt, def.itemSel) : null;
  }

  // ─── COMPONENT UTILITY OPS ──────────────────────────────────────────────────
  // Shared across card/component/image/iframe menus. `el` is always the
  // component's own element (never the row), so these work correctly on
  // components nested inside other components (e.g. a card inside a card).
  // ─── CONTENT SLOTS ─────────────────────────────────────────────────────────
  // Editable regions inside components; placement markers appear in these.
  // Child of `kids` whose vertical extent is closest to clientY.
  function nearestChildByY(kids, y) {
    let best = null, bestD = Infinity;
    kids.forEach(k => {
      const r = k.getBoundingClientRect();
      const d = y < r.top ? r.top - y : (y > r.bottom ? y - r.bottom : 0);
      if (d < bestD) { bestD = d; best = k; }
    });
    return best;
  }

  // The editable region a click belongs to. Clicks on blank space inside a
  // typing area resolve to that area; clicks on component chrome (card padding,
  // card-body, accordion item edge...) resolve to the nearest content slot
  // inside the clicked component instead of climbing out of it.
  function slotAtPoint(el) {
    const root = tinyDoc && tinyDoc.body;
    if (el.isContentEditable) {
      const r = el.closest('[contenteditable="true"]');
      if (r && r !== root && !r.matches('.deletion-guard') && !r.closest('button, .accordion-header, .nav-link, .reveal-button')) return r;
    }
    for (let a = el; a && a !== root; a = a.parentElement) {
      if (a.matches && a.matches('.row.wysiwyg-mode')) break;
      const s = a.querySelector(CONTENT_SLOT_SEL);
      if (s) return s;
    }
    return null;
  }

  // The block under the click, for "insert next to the clicked block". Takes the
  // innermost paragraph / heading / list / table / figure etc. containing the
  // click (list items resolve to their list), then climbs until the block's
  // PARENT is editable, so the insert always lands somewhere you can type. This
  // is click-based, not component-based, so it works at any nesting depth
  // (e.g. a paragraph inside a reflection inside a card).
  function blockAtPoint(tgt) {
    const el = tgt && tgt.nodeType === 3 ? tgt.parentElement : tgt;
    if (!el || !el.closest) return null;
    let blk = el.closest('p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, figure, table, ul, ol, textarea, hr');
    if (!blk) {
      // No block under the click: blank space in a typing area, or component
      // chrome (card padding etc). Anchor to the nearest child of the content
      // slot instead of climbing out and landing after the whole component.
      const bareEditable = el.isContentEditable && !el.matches('[contenteditable="true"]');
      const slot = bareEditable ? null : slotAtPoint(el);
      if (slot) {
        const kids = Array.from(slot.children).filter(c => !c.classList.contains('deletion-guard'));
        const pick = (el !== slot && directChildOf(slot, el)) || (kids.length ? nearestChildByY(kids, _ctxY) : null);
        if (pick) { dbg('blockAtPoint: blank-space click resolved inside slot ->', pick.tagName); return pick; }
      }
      blk = el;
    }
    if (blk.tagName === 'LI') blk = blk.closest('ul, ol') || blk;
    const root = tinyDoc && tinyDoc.body;
    while (blk && blk !== root && !(blk.parentElement && blk.parentElement.isContentEditable)) blk = blk.parentElement;
    if (!blk || blk === root || !blk.parentElement) return null;
    if (blk.matches('.deletion-guard, .editable-row-content, .row, [class*="col-"]')) return null;
    return blk;
  }

  // True when text placed directly inside `node` could not be edited.
  function isLockedBox(node) {
    if (!node || node === tinyDoc.body) return false;
    return node.closest('[contenteditable]')?.getAttribute('contenteditable') === 'false';
  }

  // The element to insert beside, so that new text next to `el` can be typed in:
  // climbs out of locked component wrappers and keeps two-part components whole.
  function insertAnchor(el, before) {
    let node = el;
    if (!before && node.matches('.horizontal-tabs') && node.nextElementSibling?.matches('.tab-content')) node = node.nextElementSibling;
    if (before && node.matches('.tab-content') && node.previousElementSibling?.matches('.horizontal-tabs')) node = node.previousElementSibling;
    if (before && node.matches('.accordion') && node.previousElementSibling?.querySelector('.accordion-toggle-button')) node = node.previousElementSibling;
    while (node.parentElement && isLockedBox(node.parentElement)) node = node.parentElement;
    return node;
  }

  function addParagraphAfterElement(el, pos) {
    const before = pos === 'before';
    const didWrite = tinyWrite((ed) => {
      const p = tinyDoc.createElement('p');
      p.innerHTML = '<br>';
      const anchor = insertAnchor(el, before);
      anchor.parentNode.insertBefore(p, before ? anchor : anchor.nextSibling);
      ed.focus();
      const rng = tinyDoc.createRange();
      rng.setStart(p, 0); rng.collapse(true);
      const s = tinyWin.getSelection();
      s.removeAllRanges(); s.addRange(rng);
    }, 'add paragraph after element', { ungated: true });
    if (didWrite) { toast('✓ Paragraph added — start typing', 'success'); scheduleAudit(); }
    else toast('Editor API unavailable', 'warn');
  }

  function insertBrAdjacent(el, pos) {
    const didWrite = tinyWrite(() => {
      const br = tinyDoc.createElement('br');
      const anchor = insertAnchor(el, pos === 'before');
      anchor.parentNode.insertBefore(br, pos === 'before' ? anchor : anchor.nextSibling);
    }, 'insert br ' + pos, { ungated: true });
    if (didWrite) { toast('✓ <br> inserted', 'success'); scheduleAudit(); }
    else toast('Editor API unavailable', 'warn');
  }

  function copyElementClean(el) {
    copyToClipboard(el.outerHTML);
    toast('✓ Component copied — paste with Ctrl+V', 'success');
  }

  function cutElementClean(el) {
    copyToClipboard(el.outerHTML);
    const didWrite = tinyWrite(() => { el.remove(); }, 'cut element', { ungated: true });
    if (didWrite) { toast('✓ Component cut — paste with Ctrl+V', 'success'); scheduleAudit(); refreshComponentList(); }
    else toast('Copied, but could not remove — editor API unavailable', 'warn');
  }

  // ── Shared item groups, in the order people use them ──────────────────────
  // quick actions first, then Insert, then (menu-specific groups), then Copy;
  // destructive buttons carry .bb-danger and are moved to the red group
  // at the bottom by decorateMenu.
  function utilBtn(menu, label, fn, title) {
    const btn = document.createElement('button');
    btn.textContent = label;
    if (title) btn.title = title;
    btn.addEventListener('click', () => { fn(); closeAnyMenu(); });
    menu.appendChild(btn);
    return btn;
  }
  // For buttons that open another menu: that opener closes the old one itself.
  function utilOpen(menu, label, fn, title) {
    const btn = document.createElement('button');
    btn.textContent = label;
    if (title) btn.title = title;
    btn.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
    menu.appendChild(btn);
    return btn;
  }
  function utilHead(menu, text, cls) {
    const d = document.createElement('div');
    d.className = cls || 'bb-ctx-head';
    d.textContent = text;
    menu.appendChild(d);
  }

  function appendQuickItems(menu, el) {
    const clickedBlock = blockAtPoint(_ctxTgt);
    if (clickedBlock) {
      const tag = clickedBlock.tagName.toLowerCase();
      const btn = utilBtn(menu, 'Add paragraph after', () => addParagraphAfterElement(clickedBlock, 'after'),
        `Adds an empty paragraph after the <${tag}> under the pointer, inside its own editable area`);
      const hint = document.createElement('span');
      hint.className = 'bb-hint-r';
      hint.textContent = 'this ' + (tag === 'p' ? 'paragraph' : tag);
      btn.appendChild(hint);
    }
  }

  function appendInsertGroup(menu, el, x, y) {
    const noun = nounFor(el);
    utilHead(menu, 'Insert', 'bb-ctx-sub');
    utilHead(menu, `Around this ${noun}`);
    utilBtn(menu, `Add paragraph after ${noun}`, () => addParagraphAfterElement(el), 'Inserts an empty paragraph directly after this whole component, even when nested');
    utilBtn(menu, `Add line break above ${noun}`, () => insertBrAdjacent(el, 'before'));
    utilBtn(menu, `Add line break below ${noun}`, () => insertBrAdjacent(el, 'after'));
    utilOpen(menu, `Wrap ${noun} in…`, () => openWrapInMenu(el, x, y),
      'Moves this component into the content area of a chosen library shell (card, accordion, etc.)');
    const clickedBlock = blockAtPoint(_ctxTgt);
    if (clickedBlock) {
      const tag = clickedBlock.tagName.toLowerCase();
      const hint = `Relative to the <${tag}> under the pointer, inside its own editable area`;
      utilHead(menu, `Next to this ${tag === 'p' ? 'paragraph' : tag}`);
      utilBtn(menu, 'Add paragraph before', () => addParagraphAfterElement(clickedBlock, 'before'), hint);
      utilBtn(menu, 'Add paragraph after', () => addParagraphAfterElement(clickedBlock, 'after'), hint);
      utilBtn(menu, 'Add line break above', () => insertBrAdjacent(clickedBlock, 'before'), hint);
      utilBtn(menu, 'Add line break below', () => insertBrAdjacent(clickedBlock, 'after'), hint);
    }
  }

  function appendCopyGroup(menu, el) {
    const noun = nounFor(el);
    utilBtn(menu, `Copy ${noun}`, () => copyElementClean(el), 'Copies just this component, no row wrapper or guard divs');
    utilBtn(menu, `Cut ${noun}`, () => cutElementClean(el)).classList.add('bb-danger');
  }

  // Standard set for menus that do not need their own groups in between
  // (image, iframe...): quick actions, Insert, Copy.
  function appendComponentUtilityItems(menu, el, x, y) {
    appendQuickItems(menu, el);
    appendInsertGroup(menu, el, x, y);
    appendCopyGroup(menu, el);
  }

  function openComponentMenu(compEl, tgt, x, y) {
    closeAnyMenu();
    const { type } = componentItemInfo(compEl);
    dbg('openComponentMenu type=', type);
    const item = type ? findClickedItem(compEl, tgt, type) : null;

    const menu = document.createElement('div');
    menu.id = 'bb-component-menu';
    menu.className = 'bb-ctx-menu';
    menu.innerHTML = `<div class="bb-ctx-title">${type || 'Component'}</div>`;
    appendQuickItems(menu, compEl);

    const add = (label, fn, danger) => {
      const btn = document.createElement('button');
      btn.textContent = label;
      if (danger) btn.classList.add('bb-danger');
      btn.addEventListener('click', () => { fn(); closeAnyMenu(); });
      menu.appendChild(btn);
      return btn;
    };

    // Item-level operations (only if we identified the clicked item)
    if (item) {
      const sub = document.createElement('div');
      sub.className = 'bb-ctx-sub';
      sub.textContent = 'This item';
      menu.appendChild(sub);
      add('↑ Move up', () => moveItem(compEl, item, type, -1)).__bbTarget = item;
      add('↓ Move down', () => moveItem(compEl, item, type, +1)).__bbTarget = item;
      add('⧉ Duplicate item', () => duplicateItem(compEl, item, type)).__bbTarget = item;
      add('✕ Delete item', () => deleteItem(compEl, item, type), true).__bbTarget = item;
    }

    // Component-level operations
    const sub2 = document.createElement('div');
    sub2.className = 'bb-ctx-sub';
    sub2.textContent = 'Component';
    menu.appendChild(sub2);
    add('⧉ Duplicate component', () => duplicateComponent(compEl));

    // Swap accordion variant (normal / numbered / icon). Transcript accordions excluded.
    const accKind = componentKind(compEl);
    if (accKind && ACCORDION_VARIANTS.some(v => v.kind === accKind) && !compEl.classList.contains('transcript')) {
      ACCORDION_VARIANTS.forEach(v => {
        if (v.kind === accKind) return;
        add('⇄ Swap to ' + v.label, () => swapAccordionVariant(compEl, accKind, v.kind));
      });
    }

    // Convert (only for header + content types)
    const def = TYPE_DEF[type];
    if (def?.pairs) {
      CONVERT_TARGETS.filter(t => t.kind !== def.family).forEach(t => {
        add('→ Convert to ' + t.label, () => {
          const pairs = def.pairs(compEl);
          if (!pairs.length) { toast('Nothing to convert', 'warn'); return; }
          doConvert(compEl, pairs, t.kind);
        });
      });
    }

    appendInsertGroup(menu, compEl, x, y);
    appendCopyGroup(menu, compEl);
    positionMenu(menu, x, y);
  }


  // Move an item up/-1 or down/+1 among its siblings, keeping paired panes
  // (tabs) and rebalancing (flipcards/carousels) in sync.
  function moveItem(compEl, item, type, dir) {
    const didWrite = tinyWrite(() => {
      const parent = item.parentNode;
      const sibs = [...parent.children].filter(c => c.matches(item.tagName + (item.className ? '.' + [...item.classList].join('.') : '')));
      const idx = sibs.indexOf(item);
      const swapWith = sibs[idx + dir];
      if (!swapWith) return;

      if (dir < 0) parent.insertBefore(item, swapWith);
      else parent.insertBefore(swapWith, item);

      itemsBehaviour(type)?.moved(compEl, item, dir);
    }, 'moveItem ' + dir, { ungated: true });
    if (didWrite) { toast(dir < 0 ? '✓ Moved up' : '✓ Moved down', 'success'); scheduleAudit(); refreshComponentList(); }
  }

  function moveTabPane(compEl, navItem, dir) {
    const link = navItem.querySelector('.nav-link') || navItem;
    const target = link.getAttribute('data-bs-target');
    if (!target) return;
    const tabContent = findTabContent(compEl);
    if (!tabContent) return;
    const pane = tabContent.querySelector(target);
    if (!pane) return;
    const panes = [...tabContent.children];
    const pidx = panes.indexOf(pane);
    const swap = panes[pidx + dir];
    if (!swap) return;
    if (dir < 0) tabContent.insertBefore(pane, swap);
    else tabContent.insertBefore(swap, pane);
  }

  // Re-number carousel slide ids, "N of M" labels, and indicator slide-to.
  function resequenceCarousel(compEl) {
    const carousel = compEl.classList.contains('carousel') ? compEl : compEl.querySelector('.carousel');
    const carId = carousel && carousel.id;
    const inner = compEl.querySelector('.carousel-inner');
    const slides = inner ? [...inner.querySelectorAll('.carousel-item')] : [];
    const total = slides.length;
    slides.forEach((s, i) => {
      if (carId) s.id = `${carId}-item-${i}`;
      s.setAttribute('aria-label', `${i + 1} of ${total}`);
    });
    // Bootstrap shows nothing without one .active slide: repair if none.
    if (slides.length && !slides.some(s => s.classList.contains('active'))) slides[0].classList.add('active');
    const indicators = compEl.querySelector('.carousel-indicators');
    if (indicators) {
      const activeIdx = Math.max(0, slides.findIndex(s => s.classList.contains('active')));
      [...indicators.querySelectorAll('button')].forEach((b, i) => {
        if (!indicators.querySelector('button.active')) {
          const on = i === activeIdx;
          b.classList.toggle('active', on);
          b.setAttribute('aria-selected', on ? 'true' : 'false');
          if (on) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current');
        }
        b.setAttribute('data-bs-slide-to', String(i));
        if (carId) b.setAttribute('aria-controls', `${carId}-item-${i}`);
        b.setAttribute('aria-label', `Slide ${i + 1}`);
      });
    }
  }

  function deleteItem(compEl, item, type) {
    const didWrite = tinyWrite(() => {
      itemsBehaviour(type)?.remove(compEl, item);
    }, 'deleteItem', { ungated: true });
    if (didWrite) { toast('✓ Item deleted', 'success'); scheduleAudit(); refreshComponentList(); }
  }

  function duplicateItem(compEl, item, type) {
    const didWrite = tinyWrite(() => {
      itemsBehaviour(type)?.duplicate(compEl, item, itemToken());
    }, 'duplicateItem', { ungated: true });
    if (didWrite) { toast('✓ Item duplicated', 'success'); scheduleAudit(); refreshComponentList(); }
  }

  function duplicateComponent(compEl) {
    const didWrite = tinyWrite(() => {
      const token = Date.now().toString(36).slice(-4) + Math.floor(Math.random() * 99);
      const row = compEl.closest('.row.wysiwyg-mode');
      // Nested inside another component (card, accordion, tab pane...): copy just
      // this component. Otherwise copy the whole row it sits in.
      const outer = compEl.parentElement && compEl.parentElement.closest(CONTAINER_SEL);
      const nested = !!(outer && row && row.contains(outer));
      const source = nested ? compEl : (row || compEl);
      const clone = source.cloneNode(true);
      reidSubtree(clone, token);
      // After re-id, point each accordion's "Open All" button at its accordion id.
      clone.querySelectorAll('.accordion[id]').forEach(acc => {
        const btn = acc.parentElement && acc.parentElement.querySelector('.accordion-toggle-button[data-accordion-id]');
        if (btn) btn.setAttribute('data-accordion-id', acc.id);
      });
      source.parentNode.insertBefore(clone, source.nextSibling);
    }, 'duplicateComponent', { ungated: true });
    if (didWrite) { toast('✓ Component duplicated', 'success'); scheduleAudit(); refreshComponentList(); }
  }

  // Extract { heading, bodyHTML } pairs from reveal tables and carousels so they
  // can be converted to accordion/tabs/flipcards.
  function extractPairsGeneric(compEl, type) {
    const pairs = [];
    if (type === 'Reveal Table') {
      compEl.querySelectorAll('tbody tr').forEach(tr => {
        const cells = tr.querySelectorAll('td, th');
        // prompt cell (first) = heading; reveal cell (second) = body
        const promptCell = cells[0];
        const revealCell = cells[1];
        const heading = promptCell ? (promptCell.querySelector('[contenteditable="true"]')?.textContent || promptCell.textContent).trim() : '';
        const body = revealCell ? (revealCell.querySelector('[contenteditable="true"]')?.innerHTML || revealCell.innerHTML) : '';
        pairs.push({ heading: heading.replace(/Reveal\s*$/, '').trim(), bodyHTML: body });
      });
    } else if (type === 'Text Carousel' || type === 'Image Carousel') {
      compEl.querySelectorAll('.carousel-item').forEach(slide => {
        const inner = slide.querySelector('[contenteditable="true"]');
        const h = inner ? inner.querySelector('h1,h2,h3,h4') : null;
        const heading = h ? h.textContent.trim() : '';
        let body = '';
        if (inner) { const clone = inner.cloneNode(true); const hh = clone.querySelector('h1,h2,h3,h4'); if (hh) hh.remove(); body = clone.innerHTML.trim(); }
        pairs.push({ heading: heading || 'Slide', bodyHTML: body });
      });
    }
    return pairs;
  }

  const CONVERT_TARGETS = [
    { kind: 'accordion',       label: 'Accordion' },
    { kind: 'horizontal-tabs', label: 'Horizontal tabs' },
    { kind: 'flipcards',       label: 'Flip cards' },
  ];


  const ACCORDION_VARIANTS = [
    { kind: 'accordion',          label: 'Normal accordion' },
    { kind: 'numbered-accordion', label: 'Numbered accordion' },
    { kind: 'icon-accordion',     label: 'Icon accordion' },
  ];

  // Swap an accordion between normal / numbered / icon in place. Replaces only
  // the accordion (and its Open All button), never the enclosing row.
  function swapAccordionVariant(compEl, kind, targetKind) {
    const pairs = extractPairs(compEl, kind);
    if (!pairs.length) { toast('Nothing to swap', 'warn'); return; }
    let html;
    if (targetKind === 'accordion') {
      const id = uid('accordion');
      html = TPL.accordion(id, pairs.map((p, i) => TPL.accordionItem(id, i, escapeHtml(p.heading || 'Heading'), p.bodyHTML || '<p>Content </p>')).join(''));
    } else {
      html = accordionVariantHTML(pairs, targetKind);
    }
    const didWrite = tinyWrite(() => {
      const tmp = tinyDoc.createElement('div');
      tmp.innerHTML = html.trim();
      const col = tmp.firstElementChild;           // col-12 > [Open All wrapper, accordion]
      const oldBtn = compEl.parentElement && compEl.parentElement.querySelector(`.accordion-toggle-button[data-accordion-id="${cssEsc(compEl.id)}"]`);
      const oldWrap = oldBtn && (oldBtn.closest('.d-flex.justify-content-end') || oldBtn);
      const par = compEl.parentElement;
      if (par && (par.classList.contains('editable-row-content') || par.classList.contains('row'))) {
        // Direct child of the row: keep the col-12 wrapper.
        if (oldWrap) oldWrap.remove();
        compEl.replaceWith(col);
      } else {
        // Already inside a col wrapper: swap in just the button + accordion.
        const frag = tinyDoc.createDocumentFragment();
        while (col.firstChild) frag.appendChild(col.firstChild);
        if (oldWrap) oldWrap.remove();
        compEl.replaceWith(frag);
      }
    }, 'swap accordion -> ' + targetKind, { ungated: true });
    if (didWrite) {
      toast('✓ Swapped to ' + targetKind.replace('-', ' '), 'success');
      scheduleAudit();
      refreshComponentList();
    } else {
      copyToClipboard(html);
      toast('✓ Swapped accordion copied as HTML — replace the original manually', 'warn');
    }
  }

  function doConvert(sourceEl, pairs, targetKind) {
    const row = buildFromPairs(pairs, targetKind); // already row-wrapped via TPL
    if (!row) { toast('Cannot build that target type', 'error'); return; }

    const didWrite = tinyWrite(() => {
      // Replace the source component's enclosing row (if it sits in one) or the
      // component element itself, in place.
      const targetToReplace = sourceEl.closest('.row.wysiwyg-mode') || sourceEl.closest('.row') || sourceEl;
      const tmp = tinyDoc.createElement('div');
      tmp.innerHTML = row.trim();
      targetToReplace.replaceWith(tmp.firstElementChild);
    }, 'convert -> ' + targetKind, { ungated: true });

    if (didWrite) {
      toast(`✓ Converted to ${targetKind}`, 'success');
      scheduleAudit();
      refreshComponentList();
    } else {
      copyToClipboard(row);
      toast(`✓ Converted ${targetKind} copied as a row — paste it, then delete the original`, 'warn');
    }
  }

  // ─── TABLE CELL MENU ────────────────────────────────────────────────────────
  // Select one or more cells, Alt+right-click, and apply background / font
  // colour or run structural actions. Colours apply to the WHOLE current cell
  // selection at once via mceTableApplyCellStyle (background) and a font-colour
  // span wrap. Structural actions use native execCommand and therefore work
  // regardless of the direct-write toggle — they go through TinyMCE's own engine.

  // Theme palette pulled from bootstrap.css brand colours.
  const TABLE_COLOURS = [
    { hex: '',        label: 'None' },
    { hex: '#002d72', label: 'Navy' },
    { hex: '#c9a227', label: 'Gold' },
    { hex: '#6f42c1', label: 'Purple' },
    { hex: '#b9a7e0', label: 'Lavender' },
    { hex: '#198754', label: 'Green' },
    { hex: '#1b4332', label: 'Forest' },
    { hex: '#9ec5fe', label: 'Light blue' },
    { hex: '#dc3545', label: 'Red' },
    { hex: '#ffc107', label: 'Yellow' },
    { hex: '#ffffff', label: 'White' },
    { hex: '#f1f3f5', label: 'Light grey' },
  ];

  function tableCmd(cmd, value) {
    const ed = getTinyEditor();
    if (!ed) { toast('Editor not available', 'error'); return false; }
    try {
      ed.execCommand(cmd, false, value);
      ed.setDirty(true);
      ed.dispatch('input');
      dbg('tableCmd ran:', cmd, value !== undefined ? value : '');
      return true;
    } catch (err) {
      dbg('tableCmd failed:', cmd, err);
      toast('Command failed: ' + cmd, 'error');
      return false;
    }
  }

  // Apply a background colour to the whole current cell selection at once.
  // The site CSS sets a white cell background with !important, so a normal inline
  // style loses to it. We therefore set the inline style WITH !important directly
  // on each selected cell (TinyMCE's style API strips !important, so we can't go
  // through mceTableApplyCellStyle for this).
  function applyCellBackground(hex) {
    const ed = getTinyEditor();
    if (!ed) { toast('Editor not available', 'error'); return; }
    try {
      const cells = ed.getBody().querySelectorAll('td[data-mce-selected], th[data-mce-selected]');
      const targets = cells.length ? Array.from(cells) : (() => {
        const n = ed.selection.getNode();
        const cell = n && (n.closest ? n.closest('td, th') : null);
        return cell ? [cell] : [];
      })();
      if (!targets.length) { toast('No table cell selected', 'warn'); return; }
      targets.forEach(cell => {
        if (hex) cell.style.setProperty('background-color', hex, 'important');
        else cell.style.removeProperty('background-color');
        // keep TinyMCE's mirror attribute in sync so it doesn't re-render over us
        if (cell.getAttribute('data-mce-style')) {
          cell.removeAttribute('data-mce-style');
        }
      });
      ed.setDirty(true);
      ed.dispatch('input');
      toast(hex ? '✓ Cell background set' : '✓ Cell background cleared', 'success');
    } catch (err) {
      dbg('applyCellBackground failed', err);
      toast('Could not set cell background — see console', 'error');
    }
  }

  // Font colour: TinyMCE's forecolor applies to the selection. When whole cells
  // are selected (not just text), we set the colour on each selected cell's
  // content so the whole cell text recolours.
  function applyCellFontColour(hex) {
    const ed = getTinyEditor();
    if (!ed) { toast('Editor not available', 'error'); return; }
    try {
      // Selected cells carry the data-mce-selected attribute when multi-selected
      const selectedCells = ed.getBody().querySelectorAll('td[data-mce-selected], th[data-mce-selected]');
      if (selectedCells.length) {
        selectedCells.forEach(cell => {
          if (hex) cell.style.color = hex;
          else cell.style.removeProperty('color');
        });
      } else {
        // Single cell / text selection -> use forecolor on the selection
        if (hex) ed.execCommand('ForeColor', false, hex);
        else ed.execCommand('mceRemoveTextcolor', false, 'forecolor');
      }
      ed.setDirty(true);
      ed.dispatch('input');
      toast(hex ? '✓ Font colour set' : '✓ Font colour cleared', 'success');
    } catch (err) {
      dbg('applyCellFontColour failed', err);
      toast('Font colour failed', 'error');
    }
  }

  function buildSwatchRow(onPick) {
    const wrap = document.createElement('div');
    wrap.className = 'bb-swatch-grid';
    TABLE_COLOURS.forEach(c => {
      const sw = document.createElement('button');
      sw.className = 'bb-swatch-btn';
      sw.title = c.label;
      if (!c.hex) {
        sw.classList.add('bb-swatch-clear');
        sw.textContent = '⌀';
      } else {
        sw.style.background = c.hex;
      }
      sw.addEventListener('click', (e) => { e.stopPropagation(); onPick(c.hex); closeAnyMenu(); });
      wrap.appendChild(sw);
    });
    return wrap;
  }

  function openTableMenu(cellEl, x, y) {
    closeAnyMenu();
    const ed = getTinyEditor();
    const selCount = ed ? ed.getBody().querySelectorAll('td[data-mce-selected], th[data-mce-selected]').length : 0;
    dbg('openTableMenu. selected cells=', selCount || '(current cell only)');

    const menu = document.createElement('div');
    menu.id = 'bb-table-menu';
    menu.className = 'bb-ctx-menu bb-table-menu';

    const scopeLabel = selCount > 1 ? `${selCount} cells selected` : 'current cell';
    menu.innerHTML = `<div class="bb-ctx-title">Table — ${scopeLabel}</div>`;

    // ── Background colour ──
    const bgLabel = document.createElement('div');
    bgLabel.className = 'bb-ctx-sub';
    bgLabel.textContent = 'Background colour';
    menu.appendChild(bgLabel);
    menu.appendChild(buildSwatchRow(applyCellBackground));

    // custom hex for background
    const bgHex = document.createElement('div');
    bgHex.className = 'bb-hex-row';
    bgHex.innerHTML = `<span>Custom:</span><input type="color" class="bb-hex" value="#002d72">
                       <button class="bb-hex-apply">Apply bg</button>`;
    bgHex.querySelector('.bb-hex-apply').addEventListener('click', (e) => {
      e.stopPropagation();
      applyCellBackground(bgHex.querySelector('.bb-hex').value);
      closeAnyMenu();
    });
    menu.appendChild(bgHex);

    // ── Font colour ──
    const fgLabel = document.createElement('div');
    fgLabel.className = 'bb-ctx-sub';
    fgLabel.textContent = 'Font colour';
    menu.appendChild(fgLabel);
    menu.appendChild(buildSwatchRow(applyCellFontColour));

    const fgHex = document.createElement('div');
    fgHex.className = 'bb-hex-row';
    fgHex.innerHTML = `<span>Custom:</span><input type="color" class="bb-hex" value="#ffffff">
                       <button class="bb-hex-apply">Apply text</button>`;
    fgHex.querySelector('.bb-hex-apply').addEventListener('click', (e) => {
      e.stopPropagation();
      applyCellFontColour(fgHex.querySelector('.bb-hex').value);
      closeAnyMenu();
    });
    menu.appendChild(fgHex);

    // ── Structural actions ──
    const actLabel = document.createElement('div');
    actLabel.className = 'bb-ctx-sub';
    actLabel.textContent = 'Structure';
    menu.appendChild(actLabel);

    const actions = [
      { cmd: 'mceTableInsertRowBefore', label: '↑ Insert row above' },
      { cmd: 'mceTableInsertRowAfter',  label: '↓ Insert row below' },
      { cmd: 'mceTableInsertColBefore', label: '← Insert column left' },
      { cmd: 'mceTableInsertColAfter',  label: '→ Insert column right' },
      { cmd: 'mceTableDeleteRow',       label: '✕ Delete row', danger: true },
      { cmd: 'mceTableDeleteCol',       label: '✕ Delete column', danger: true },
      { cmd: 'mceTableMergeCells',      label: '⊞ Merge selected cells' },
      { cmd: 'mceTableSplitCells',      label: '⊟ Split cell' },
      { cmd: 'mceTableRowType',         label: '⊤ Toggle header row', value: { type: 'header' }, special: 'rowHeader' },
      { cmd: 'mceTableColType',         label: '⊢ Toggle header column', value: { type: 'th' }, special: 'colHeader' },
    ];

    actions.forEach(a => {
      const btn = document.createElement('button');
      btn.textContent = a.label;
      if (a.danger) btn.classList.add('bb-danger');
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        runTableAction(a, cellEl);
        closeAnyMenu();
      });
      menu.appendChild(btn);
    });

    positionMenu(menu, x, y);
  }

  // Header toggles use queryCommandValue to detect current state, per TinyMCE's
  // own table-toolbar demo, then flip. More reliable than inspecting the DOM.
  function runTableAction(a, cellEl) {
    const ed = getTinyEditor();
    if (!ed) { toast('Editor not available', 'error'); return; }

    if (a.special === 'rowHeader') {
      let isHeader = false;
      try { isHeader = ed.queryCommandValue('mceTableRowType') !== 'body'; }
      catch { isHeader = !!(cellEl.closest('thead') || [...cellEl.closest('tr').children].every(c => c.tagName === 'TH')); }
      tableCmd('mceTableRowType', { type: isHeader ? 'body' : 'header' });
      toast(isHeader ? '✓ Row set to body' : '✓ Row set to header', 'success');
      return;
    }
    if (a.special === 'colHeader') {
      let isTh = false;
      try { isTh = ed.queryCommandValue('mceTableColType') === 'th'; }
      catch { isTh = cellEl.tagName === 'TH'; }
      tableCmd('mceTableColType', { type: isTh ? 'td' : 'th' });
      toast(isTh ? '✓ Column set to body' : '✓ Column set to header', 'success');
      return;
    }

    const ran = tableCmd(a.cmd, a.value);
    if (ran) {
      const nice = a.label.replace(/^[^ ]+ /, '');
      toast(`✓ ${nice}`, 'success');
      scheduleAudit();
    }
  }

  // ─── DELETE / DUPLICATE A SINGLE ITEM (direct-write) ────────────────────────
  // These mutate the live component in place via the TinyMCE API. For tabs they
  // keep nav + pane in sync. They operate on the LAST item to keep the UI simple
  // (a future version could let you pick which item).

  // ─── ICON SWAP MODAL ────────────────────────────────────────────────────────
  function buildIconSwapModal() {
    if (document.getElementById('bb-icon-modal')) return;

    const modal = document.createElement('div');
    modal.id = 'bb-icon-modal';
    modal.innerHTML = `
      <div id="bb-icon-modal-inner">
        <div id="bb-icon-modal-header">
          <strong>Swap Icon</strong>
          <button id="bb-icon-modal-close">✕</button>
        </div>
        <div id="bb-icon-modal-actions">
          <button class="bb-btn bb-btn-img" id="bb-icon-to-img">↪ Replace with Image Placeholder</button>
          <label style="display:flex;align-items:center;gap:5px;font-size:13px;margin-top:6px;cursor:pointer;">
            <input type="checkbox" id="bb-icon-all"> Replace ALL matching icons on the page
          </label>
        </div>
        <input id="bb-icon-search" type="text" placeholder="Filter icons…">
        <div id="bb-icon-count"></div>
        <div id="bb-icon-grid"></div>
      </div>
    `;
    document.body.appendChild(modal);

    modal.querySelector('#bb-icon-modal-close').addEventListener('click', closeIconModal);
    modal.addEventListener('click', e => { if (e.target === modal) closeIconModal(); });

    modal.querySelector('#bb-icon-modal-actions button').addEventListener('click', () => {
      if (!iconPickTarget) return;
      replaceIconWithImage(iconPickTarget);
    });

    const grid = modal.querySelector('#bb-icon-grid');
    const countEl = modal.querySelector('#bb-icon-count');
    const updateCount = () => {
      const shown = [...grid.children].filter(b => b.style.display !== 'none').length;
      countEl.textContent = shown + ' of ' + ALL_ICONS.length + ' icons';
    };

    modal.querySelector('#bb-icon-search').addEventListener('input', function () {
      const terms = this.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
      grid.querySelectorAll('.bb-icon-opt').forEach(btn => {
        btn.style.display = terms.every(t => btn.dataset.name.includes(t)) ? '' : 'none';
      });
      updateCount();
    });

    // One delegated click handler instead of ~2000 listeners.
    grid.addEventListener('click', e => {
      const btn = e.target.closest('.bb-icon-opt');
      if (btn) applyIconSwap(btn.dataset.name);
    });

    // Build the buttons in chunks so opening the picker never freezes the page.
    let idx = 0;
    const CHUNK = 250;
    (function renderChunk() {
      const frag = document.createDocumentFragment();
      for (const end = Math.min(idx + CHUNK, ALL_ICONS.length); idx < end; idx++) {
        const name = ALL_ICONS[idx];
        const btn = document.createElement('button');
        btn.className = 'bb-icon-opt';
        btn.dataset.name = name;
        btn.title = name;
        btn.innerHTML = `<i class="bi bi-${name}"></i>`;
        frag.appendChild(btn);
      }
      grid.appendChild(frag);
      // Apply any filter typed while chunks were still rendering.
      const q = modal.querySelector('#bb-icon-search').value;
      if (q) modal.querySelector('#bb-icon-search').dispatchEvent(new Event('input'));
      else updateCount();
      if (idx < ALL_ICONS.length) setTimeout(renderChunk, 0);
    })();

    injectIconModalStyles();
  }

  function openIconModal(iEl) {
    iconPickTarget = iEl;
    buildIconSwapModal();
    document.getElementById('bb-icon-modal').style.display = 'flex';
    document.getElementById('bb-icon-search').value = '';
    document.querySelectorAll('.bb-icon-opt').forEach(b => b.style.display = '');
    document.getElementById('bb-icon-search').dispatchEvent(new Event('input'));
    // "Replace with Image Placeholder" doesn't apply to icon-list items —
    // those are swapped via the small inline <i>, not promoted to a figure.
    const imgBtn = document.getElementById('bb-icon-to-img');
    if (imgBtn) imgBtn.style.display = iEl.closest('.icon-list') ? 'none' : '';
  }

  function closeIconModal() {
    const m = document.getElementById('bb-icon-modal');
    if (m) m.style.display = 'none';
    iconPickTarget = null;
  }

  function applyIconSwap(iconName) {
    if (!iconPickTarget) return;
    const iEl = iconPickTarget;
    const replaceAll = !!document.getElementById('bb-icon-all')?.checked;

    // Identify the original bi-* class so "replace all" knows what to match.
    const origBi = [...iEl.classList].find(c => c.startsWith('bi-'));

    const swapOne = (el) => {
      const keep = [...el.classList].filter(c => c !== 'bi' && !c.startsWith('bi-'));
      el.className = ['bi', 'bi-' + iconName, ...keep].join(' ');
    };

    let count = 0;
    const didWrite = tinyWrite((ed) => {
      if (replaceAll && origBi) {
        ed.getBody().querySelectorAll('i.' + cssEsc(origBi)).forEach(el => { swapOne(el); count++; });
      } else {
        swapOne(iEl); count = 1;
      }
    }, 'icon swap -> bi-' + iconName + (replaceAll ? ' (all)' : ''), { ungated: true });

    if (didWrite) {
      toast(replaceAll ? `✓ Replaced ${count} icon(s) with bi-${iconName}` : `✓ Icon changed to bi-${iconName}`, 'success');
      try { iEl.style.outline = '3px solid #0d6efd'; setTimeout(() => { iEl.style.outline = ''; }, 1500); } catch {}
      scheduleAudit();
    } else {
      copyToClipboard(`<i class="bi bi-${iconName}" aria-hidden="true"></i>`);
      toast(`Icon bi-${iconName} copied — editor API unavailable, paste manually`, 'warn');
    }
    closeIconModal();
  }

  // Replace the clicked icon <i> with an image-placeholder figure, in place,
  // writing directly into the editor (no clipboard/paste). Falls back to copy
  // only if the editor API is unreachable.
  function replaceIconWithImage(iEl) {
    const phHTML = genImagePlaceholder();
    const didWrite = tinyWrite(() => {
      const tmp = tinyDoc.createElement('div');
      tmp.innerHTML = phHTML.trim();
      const fig = tmp.firstElementChild;
      if (!fig) return;
      // Replace the icon element itself. If the icon sits alone in a small
      // wrapper that exists only to hold it (e.g. an icon-column or icon
      // container), the bare <i> swap still produces valid markup; we keep it
      // simple and predictable by swapping just the <i>.
      if (iEl.parentNode) {
        iEl.parentNode.replaceChild(fig, iEl);
      }
    }, 'replace icon with image placeholder', { ungated: true });

    if (didWrite) {
      toast('✓ Icon replaced with image placeholder', 'success');
      scheduleAudit();
    } else {
      copyToClipboard(`<div contenteditable="false">${phHTML}</div>`);
      toast('Image placeholder copied — editor API unavailable, paste manually', 'warn');
    }
    closeIconModal();
  }

  // Attach right-click listener inside TinyMCE iframe.
  // CAPTURE PHASE + stopImmediatePropagation so we run BEFORE TinyMCE's own
  // bubble-phase contextmenu handler and prevent its native menu appearing.
  // This mirrors the save-intercept pattern (capturing listener) that was
  // confirmed to work against D2L web components in earlier work.
  let _ctxAttached = false;
  function attachIconSwapListener() {
    syncTinyRefs();
    if (!tinyDoc) return;

    // Guard against double-attach when the editor is re-synced
    if (tinyDoc.__bbCtxAttached) {
      dbg('contextmenu already attached to this doc');
      return;
    }
    tinyDoc.__bbCtxAttached = true;
    _ctxAttached = true;

    tinyDoc.addEventListener('contextmenu', onContextMenu, true); // <-- capture
    dbg('contextmenu listener attached (capture phase) to tinyDoc');

    // Clean-paste interceptor: when pasting Word/rich HTML, strip the junk
    // (mso-* styles, <o:p>, span soup, inline font/colour) while keeping semantic
    // formatting, then insert the cleaned HTML. Plain text and already-clean
    // content are left alone. Ctrl+Shift+V (TinyMCE plain-text paste) is not
    // affected because it doesn't carry text/html the same way.
    tinyDoc.addEventListener('paste', onCleanPaste, true);

    // Alt-hint overlay: hold Alt to reveal what's actionable where. Listen on
    // both the iframe doc and the top document (focus may be in either).
    const onAltDown = (e) => { if (e.key === 'Alt' && !e.repeat) showAltHints(); };
    const onAltUp   = (e) => { if (e.key === 'Alt') hideAltHints(); };
    tinyDoc.addEventListener('keydown', onAltDown, true);
    tinyDoc.addEventListener('keyup', onAltUp, true);
    document.addEventListener('keydown', onAltDown, true);
    document.addEventListener('keyup', onAltUp, true);
    // Safety: if the window loses focus while Alt is down, clear the overlay.
    window.addEventListener('blur', hideAltHints);
    if (tinyWin) tinyWin.addEventListener('blur', hideAltHints);

    // ── LEADER-KEY SHORTCUTS ────────────────────────────────────────────────
    // Single keys and Ctrl/Cmd combos are mostly claimed by the browser or
    // TinyMCE, so we use a two-key "leader" sequence that nothing else uses:
    // press the leader (default Alt+B), release, then within ~1.2s press an
    // action key. The combination only means something inside that short armed
    // window, so it can't collide with native shortcuts.
    //   Alt+B then R  → place an empty row (pick the spot)
    //   Alt+B then F  → run fix/repair
    //   Alt+B then M  → minimise / restore the panel
    const onLeaderKey = (e) => {
      // Arm on Alt+B (the leader). We use code 'KeyB' so it's layout-stable.
      if (e.altKey && (e.code === 'KeyB' || e.key === 'b' || e.key === 'B')) {
        e.preventDefault();
        armLeader();
        return;
      }
      if (!_leaderArmed) return;
      // An action key while armed.
      const k = (e.key || '').toLowerCase();
      let handled = true;
      if (k === 'r') {
        // Choose where an empty row goes.
        syncTinyRefs();
        if (tinyDoc) {
          setMinimized(false);
          showTab('add');
          startPlacement({ kind: 'block', label: 'Empty row', html: TPL.wrapRow('<p><br></p>'), rowOnly: true });
        }
      } else if (k === 'f') {
        syncTinyRefs(); runFixPage();
      } else if (k === 'm') {
        const minimised = document.getElementById('bb-tk-minbar')?.style.display === 'flex';
        setMinimized(!minimised);
      } else {
        handled = false;
      }
      if (handled) e.preventDefault();
      disarmLeader();
    };
    document.addEventListener('keydown', onLeaderKey, true);
    if (tinyDoc) tinyDoc.addEventListener('keydown', onLeaderKey, true);
  }

  // Leader-key armed state + brief on-screen hint.
  let _leaderArmed = false;
  let _leaderTimer = null;
  let _leaderHintEl = null;
  function armLeader() {
    _leaderArmed = true;
    clearTimeout(_leaderTimer);
    _leaderTimer = setTimeout(disarmLeader, 1200);
    if (!_leaderHintEl) {
      _leaderHintEl = document.createElement('div');
      _leaderHintEl.id = 'bb-leader-hint';
      _leaderHintEl.innerHTML = 'BB: <b>R</b> empty row · <b>F</b> fix · <b>M</b> min · <b>D</b> direct-write';
      document.body.appendChild(_leaderHintEl);
    }
    _leaderHintEl.style.display = 'block';
  }
  function disarmLeader() {
    _leaderArmed = false;
    clearTimeout(_leaderTimer);
    if (_leaderHintEl) _leaderHintEl.style.display = 'none';
  }

  // ─── ALT-HINT OVERLAY ───────────────────────────────────────────────────────
  // While Alt is held, draw subtle coloured outlines + one label per category
  // over the actionable zones in the editor, so it's clear what Alt+right-click
  // does where. Categories: image, icon, table cell, component, row. Plus a
  // top banner that reflects whether text is selected (wrap/columns vs not).
  let _altHintEl = null;
  const ALT_CATEGORIES = [
    { key: 'image', sel: 'img', color: '#6f42c1', label: 'Image: figure / decorative / transcript / search' },
    { key: 'icon',  sel: 'i[class*="bi-"]', color: '#0d6efd', label: 'Icon: swap (one or all)' },
    { key: 'cell',  sel: 'td, th', color: '#198754', label: 'Table cell: colour / rows / cols' },
    { key: 'component', sel: COMPONENT_SEL, color: '#fd7e14', label: 'Component: move / delete / duplicate / convert' },
    { key: 'youtube', sel: 'iframe[src*="youtube.com/embed/"], iframe[src*="youtube-nocookie.com/embed/"]', color: '#dc3545', label: 'YouTube: privacy-mode toggle' },
    { key: 'row',   sel: '.row.wysiwyg-mode', color: '#d63384', label: 'Row: colour / add / PDF / align / strip / delete' },
  ];

  function showAltHints() {
    syncTinyRefs();
    if (!tinyDoc || !tinyFrame) return;
    hideAltHints();

    const overlay = document.createElement('div');
    overlay.id = 'bb-alt-overlay';
    const frameRect = tinyFrame.getBoundingClientRect();

    // Is there a live text selection? Changes the headline action.
    let hasSelection = false;
    try {
      const s = tinyWin.getSelection();
      hasSelection = s && !s.isCollapsed && s.toString().trim().length > 0;
    } catch {}

    // Headline banner.
    const banner = document.createElement('div');
    banner.className = 'bb-alt-banner';
    banner.textContent = hasSelection
      ? 'ALT + right-click your selection → wrap in card/accordion, make 2 columns, or image-search'
      : 'ALT + right-click — outlines show what each area does. Select text first for wrap / columns.';
    overlay.appendChild(banner);

    // Outline each category. To avoid clutter: only outline elements currently
    // in the viewport, and for the "row" category skip rows that contain a
    // flagged component (the component's own outline represents that area).
    const vw = window.innerWidth, vh = window.innerHeight;
    ALT_CATEGORIES.forEach(cat => {
      let labelled = false;
      let els;
      try { els = tinyDoc.querySelectorAll(cat.sel); } catch { els = []; }
      els.forEach(el => {
        // For rows: if the row contains a component we outline separately, skip
        // it to avoid a big overlapping box.
        if (cat.key === 'row' && el.querySelector(COMPONENT_SEL + ', table')) {
          return;
        }
        const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) return;
        // Cull elements outside the visible iframe viewport (cuts box count on
        // long pages and keeps things legible).
        if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) return;

        const box = document.createElement('div');
        box.className = 'bb-alt-box';
        box.style.left = (frameRect.left + r.left) + 'px';
        box.style.top = (frameRect.top + r.top) + 'px';
        box.style.width = r.width + 'px';
        box.style.height = r.height + 'px';
        box.style.outline = '2px solid ' + cat.color;
        box.style.background = hexToRgba(cat.color, 0.06);
        overlay.appendChild(box);

        if (!labelled) {
          const tag = document.createElement('div');
          tag.className = 'bb-alt-tag';
          tag.textContent = cat.label;
          tag.style.background = cat.color;
          tag.style.left = (frameRect.left + r.left) + 'px';
          tag.style.top = Math.max(frameRect.top, frameRect.top + r.top - 18) + 'px';
          overlay.appendChild(tag);
          labelled = true;
        }
      });
    });

    document.body.appendChild(overlay);
    _altHintEl = overlay;
  }

  function hideAltHints() {
    if (_altHintEl) { _altHintEl.remove(); _altHintEl = null; }
    const stray = document.getElementById('bb-alt-overlay');
    if (stray) stray.remove();
  }

  function hexToRgba(hex, a) {
    const m = hex.replace('#', '');
    const r = parseInt(m.slice(0, 2), 16), g = parseInt(m.slice(2, 4), 16), b = parseInt(m.slice(4, 6), 16);
    return `rgba(${r},${g},${b},${a})`;
  }

  function onContextMenu(e) {
    const tgt = e.target;
    _ctxTgt = tgt; _ctxX = e.clientX; _ctxY = e.clientY;

    // ── ALT GATE ──────────────────────────────────────────────────────────────
    // Plain right-click is left ENTIRELY to TinyMCE (links, images, paste,
    // spellcheck, its own table menu). The BB menu appears on ALT + right-click.
    // Alt was chosen over Shift because Shift+click NATIVELY extends the text
    // selection — that created a phantom selection on every click and made the
    // wrap menu fire constantly. Alt has no native selection behaviour, so the
    // selection stays exactly as the user left it. (Verified via diagnostics.)
    if (!e.altKey) {
      dbg('plain/non-Alt right-click — passing through to TinyMCE native menu');
      return;
    }

    dbg('ALT+contextmenu fired. target=', tgt && tgt.tagName, tgt && tgt.className);

    const claim = (what) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      dbg('BB menu CLAIMED as:', what);
    };

    // Routing: the DEEPEST thing under the cursor gets the menu. We walk up
    // from the click target and the first ancestor that matches a handler
    // wins, so a link in a card opens the link menu, a reveal in a card opens
    // the reveal menu, a card in an accordion opens the card menu, and so on.
    // A deliberate text selection is the one exception: it is not an element,
    // so it is checked first (except inside a table cell, where the table menu
    // has always taken multi-cell selections).
    const startEl = tgt && (tgt.nodeType === 1 ? tgt : tgt.parentElement);
    const inCell = !!(startEl && startEl.closest('td, th'));

    const sel = tinyWin && tinyWin.getSelection ? tinyWin.getSelection() : null;
    const selText = sel && !sel.isCollapsed ? sel.toString().trim() : '';
    let clickInSelection = false;
    if (selText && sel.rangeCount) {
      try {
        const rng = sel.getRangeAt(0);
        clickInSelection = rng.intersectsNode ? rng.intersectsNode(tgt) : true;
      } catch { clickInSelection = true; }
    }
    if (selText && clickInSelection && !inCell) {
      dbg('deliberate selection, length=', selText.length);
      claim('wrap-selection');
      openWrapMenu(sel, selText, e.clientX, e.clientY);
      return;
    }
    const hasSelection = !!(selText && selText.trim().length > 0);

    const x = e.clientX, y = e.clientY;
    const YT_SEL = 'iframe[src*="youtube.com/embed/"], iframe[src*="youtube-nocookie.com/embed/"]';

    // Returns [label, opener] for a node, or null. Checked deepest-first.
    function routeFor(n) {
      // Animated-icon heading (the <animated-icons> element itself is not
      // clickable in edit mode, so the heading beside it stands in for it).
      if (n.matches('.icon-heading')) return ['animated-icon-header-menu', () => openAnimatedIconHeaderMenu(n, x, y)];
      // Icon in a card's icon-column belongs to the card menu (it has "Change icon…").
      if (n.matches('.icon-column') && n.closest('.card')) return ['card-menu (icon column)', () => openCardMenu(n.closest('.card'), x, y)];
      if (n.matches('i[class*="bi-"]')) {
        const col = n.closest('.icon-column');
        if (col && col.closest('.card')) return ['card-menu (icon column)', () => openCardMenu(col.closest('.card'), x, y)];
        return ['icon-swap', () => openIconModal(n)];
      }
      if (n.matches('td, th')) return ['table-cell', () => openTableMenu(n, x, y)];
      if (n.matches('img')) return ['image-options', () => openImageMenu(n, x, y)];
      if (n.matches('iframe')) {
        if (n.matches(YT_SEL)) return ['youtube-menu', () => openYouTubeMenu(n, x, y)];
        const pdf = n.closest('.pdf-container');
        if (pdf) return ['pdf-embed-menu', () => openPdfEmbedMenu(pdf, x, y)];
        return ['iframe-menu', () => openIframeMenu(n, x, y)];
      }
      if (n.matches('a[href]') && !hasSelection) return ['link-menu', () => openLinkMenu(n, x, y)];
      if (n.matches('.pdf-container')) return ['pdf-embed-menu', () => openPdfEmbedMenu(n, x, y)];
      if (n.matches('.reveal-container')) return ['reveal-menu', () => openRevealMenu(n, tgt, x, y)];
      if (n.matches('.card')) return ['card-menu', () => openCardMenu(n, x, y, tgt)];
      if (n.matches(COMPONENT_SEL)) return ['component-menu', () => openComponentMenu(n, tgt, x, y)];
      // A horizontal tab's content pane is a sibling of its <ul>, so map it
      // back to the owning tab component.
      if (n.matches('.tab-content')) {
        const wrapper = n.closest('.vertical-tabs-wrapper');
        const owner = wrapper || (n.parentElement && n.parentElement.querySelector('.horizontal-tabs'));
        if (owner) return ['component-menu (tab pane)', () => openComponentMenu(owner, tgt, x, y)];
      }
      // Rows. The row inside a reveal item is part of the reveal, not a page row.
      if (n.matches('.row.wysiwyg-mode') && !(n.parentElement && n.parentElement.matches('.reveal-container'))) {
        return ['row-menu', () => openRowMenu(n, x, y, tgt)];
      }
      return null;
    }

    const stop = tinyDoc && tinyDoc.body;
    for (let n = startEl; n && n !== stop; n = n.parentElement) {
      const hit = routeFor(n);
      if (hit) {
        claim(hit[0]);
        _pendingCtx = { n, tgt, x, y, label: hit[0] };
        try { hit[1](); } finally { _pendingCtx = null; }
        return;
      }
    }

    // Nothing under the cursor (e.g. the gap between rows) -> offer Add component.
    claim('add-here (no row under cursor)');
    closeAnyMenu();
    const gapMenu = document.createElement('div');
    gapMenu.id = 'bb-insertrow-menu';
    gapMenu.className = 'bb-ctx-menu';
    // "+ New row": goes into the page-level gap nearest the click height.
    const pageRows = Array.from(tinyDoc.body.querySelectorAll('.row.wysiwyg-mode'))
      .filter(r => !r.parentElement.closest('.row') && r.getClientRects().length);
    const below = pageRows.find(r => { const b = r.getBoundingClientRect(); return y < b.top + b.height / 2; });
    const anchor = below || pageRows[pageRows.length - 1] || null;
    const pos = below ? 'before' : 'after';
    const pair = addPair(() => insertRow(anchor, pos), () => openAdd({ x, y }));
    const rowBtn = pair.row;
    if (anchor) {
      rowBtn.addEventListener('mouseenter', () => showEdgeLine(screenRect(anchor), pos === 'before' ? 'top' : 'bottom', 'New row here'));
      rowBtn.addEventListener('mouseleave', hideOutlines);
    }
    gapMenu.appendChild(pair.wrap);
    positionMenu(gapMenu, x, y);
  }

  // (Paragraph→columns menu removed — these conversions now live in the
  // wrap-selection menu. Select the text and Alt+right-click to access them.)

  // ─── ROW COLOUR PALETTE ─────────────────────────────────────────────────────
  const ROW_COLOURS = [
    { cls: '',          label: 'None (plain)' },
    { cls: 'primary',   label: 'Primary' },
    { cls: 'secondary', label: 'Secondary' },
    { cls: 'tertiary',  label: 'Tertiary' },
    { cls: 'navy',      label: 'Navy' },
    { cls: 'gold',      label: 'Gold' },
    { cls: 'green',     label: 'Green' },
    { cls: 'forest',    label: 'Forest' },
    { cls: 'purple',    label: 'Purple' },
    { cls: 'lavender',  label: 'Lavender' },
    { cls: 'lightblue', label: 'Light blue' },
    { cls: 'red',       label: 'Red' },
    { cls: 'yellow',    label: 'Yellow' },
  ];
  const ALL_ROW_COLOUR_CLASSES = ROW_COLOURS.map(c => c.cls).filter(Boolean);

  // ─── ROW MENU (colour, split, PDF, delete) ────────────────────────────────────
  // Insert a single-item "Video References" icon accordion as the next
  // sibling of the video iframe itself, regardless of what wraps it (card,
  // column, etc). Matches the markup shape addIconAccordionItem/
  // generateIconAccordionCode produce in utils.js (single item -> no "Open
  // All" button, h3.accordion-header directly wrapping the button, deletion-
  // guard placeholders kept as in real generator output).
  function addImageSourcesRow(rowEl, mpIframe) {
    const accId = 'icon-accordion-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
    const headerId = `${accId}-header-0`;
    const collapseId = `${accId}-collapse-0`;
    const html = `<div class="col-12">
  <div class="accordion no-instructions" id="${accId}">
    <div class="accordion-item">
      <div class="deletion-guard" contenteditable="true"></div>
      <h3 class="accordion-header" role="heading" aria-level="3" id="${headerId}">
        <button class="accordion-button collapsed d-flex align-items-center gap-2 icon-header" type="button" data-bs-toggle="collapse" data-bs-target="#${collapseId}" aria-expanded="true" aria-controls="${collapseId}" contenteditable="false"><i class="material-icons">ondemand_video</i> <span contenteditable="true">Video References</span></button>
      </h3>
      <div id="${collapseId}" class="accordion-collapse collapse show" aria-labelledby="${headerId}">
        <div class="deletion-guard" contenteditable="true"></div>
        <div class="accordion-body">
          <div contenteditable="false"><div contenteditable="true">
            <p contenteditable="true">Paragraph</p>
          </div></div>
        </div>
      </div>
    </div>
  </div>
</div>`;

    const didWrite = tinyWrite(() => {
      const tmp = tinyDoc.createElement('div');
      tmp.innerHTML = html.trim();
      const newBlock = tmp.firstElementChild;
      mpIframe.parentNode.insertBefore(newBlock, mpIframe.nextSibling);
    }, 'add video references accordion', { ungated: true });

    if (didWrite) { toast('✓ Video References accordion added', 'success'); scheduleAudit(); }
    else { copyToClipboard(html); toast('✓ Video References accordion copied — paste after the video', 'warn'); }
  }

  function openRowMenu(rowEl, x, y, tgt) {
    closeAnyMenu();
    const current = ALL_ROW_COLOUR_CLASSES.find(c => rowEl.classList.contains(c)) || '';
    dbg('openRowMenu. current colour=', current || '(none)');

    // Detect a nested row at the click point so we can offer "Remove nested row"
    // only when one actually exists.
    const nestedRow = findNestedRow(tgt, rowEl);

    const menu = document.createElement('div');
    menu.id = 'bb-row-menu';
    menu.className = 'bb-ctx-menu';
    menu.innerHTML = `<div class="bb-ctx-title">Row</div><div class="bb-ctx-head">Row colour</div>`;
    menu.appendChild(buildChipRow(
      ROW_COLOURS.map(c => ({ value: c.cls, label: c.label.replace(' (plain)', ''), bg: c.cls || 'none' })),
      current, v => applyRowColour(rowEl, v), 'sq'));

    [['before', '↑ Insert row above', 'top'], ['after', '↓ Insert row below', 'bottom']].forEach(([pos, label, edge]) => {
      const btn = utilBtn(menu, label, () => insertRow(rowEl, pos), `Adds an empty row ${pos} this one`);
      btn.__bbEdge = { el: rowEl, edge };
    });

      // Split this row in two at the clicked point.
    const splitBtn = document.createElement('button');
    splitBtn.textContent = '✂ Split row here';
    splitBtn.title = 'Split into two rows: the block you clicked (and everything after it) moves to a new row below';
    splitBtn.addEventListener('click', () => { splitRowAt(rowEl, tgt); closeAnyMenu(); });
    menu.appendChild(splitBtn);

    // Add an empty paragraph at the end of this row's content.
    const addParaBtn = document.createElement('button');
    addParaBtn.textContent = '¶ Add paragraph at end of row';
    addParaBtn.title = "Adds an empty paragraph as the last item inside this row's content and puts the cursor in it";
    addParaBtn.addEventListener('click', () => { addParagraphToRow(rowEl); closeAnyMenu(); });
    menu.appendChild(addParaBtn);

    // Insert a PDF embed into this row's content.
    const pdfBtn = document.createElement('button');
    pdfBtn.textContent = '📄 Embed PDF…';
    pdfBtn.title = 'Embed a PDF inside this row (asks for URL and aspect ratio)';
    pdfBtn.addEventListener('click', () => {
      // keep the row known; the ratio menu replaces this one
      const cur = document.getElementById('bb-row-menu');
      if (cur) cur.remove();
      insertPdfEmbed(rowEl, tgt, x, y);
    });
    menu.appendChild(pdfBtn);

    // Row utilities
    const sepU = document.createElement('div');
    sepU.className = 'bb-ctx-sub';
    sepU.textContent = 'Utilities';
    menu.appendChild(sepU);

    // If this row contains a two-column (image-column) block, offer vertical
    // alignment toggle. Default is centered; Bootstrap's .align-items-start
    // utility (already in your CSS, applies !important) overrides to top.
    const imgCol = rowEl.querySelector('.image-column');
    if (imgCol) {
      const isTop = imgCol.classList.contains('align-items-start');
      const alignBtn = document.createElement('button');
      alignBtn.textContent = isTop ? '↕ Center columns vertically' : '↕ Top-align columns';
      alignBtn.addEventListener('click', () => { toggleColumnAlign(imgCol); closeAnyMenu(); });
      menu.appendChild(alignBtn);
    }

    // If this row contains a D2L media library video, offer to add an
    // "Image Sources" reveal directly after it.
    const mpIframe = rowEl.querySelector('iframe[src*="mediaplayer.d2l"]');
    if (mpIframe) {
      const alreadyHasReveal = mpIframe.nextElementSibling &&
        mpIframe.nextElementSibling.querySelector &&
        mpIframe.nextElementSibling.querySelector('.accordion .accordion-button .material-icons');
      const srcBtn = document.createElement('button');
      if (alreadyHasReveal) {
        srcBtn.textContent = '✓ Video References accordion already added';
        srcBtn.disabled = true;
      } else {
        srcBtn.textContent = '🎬 Add "Video References" accordion after video';
        srcBtn.addEventListener('click', () => { addImageSourcesRow(rowEl, mpIframe); closeAnyMenu(); });
      }
      menu.appendChild(srcBtn);
    }

    // If the click landed in a heading (h1-h6), offer Heading Case conversion.
    const headingEl = tgt && tgt.closest ? tgt.closest('h1,h2,h3,h4,h5,h6') : null;
    if (headingEl && rowEl.contains(headingEl)) {
      const hcBtn = document.createElement('button');
      hcBtn.textContent = 'Aa Convert heading to Heading Case';
      hcBtn.title = 'Capitalise all words except small words (a, the, of, and...). Keeps acronyms and inline formatting.';
      hcBtn.addEventListener('click', () => { convertToHeadingCase(headingEl); closeAnyMenu(); });
      menu.appendChild(hcBtn);
    }

    const cleanBtn = document.createElement('button');
    cleanBtn.textContent = '🧹 Strip Word/paste formatting';
    cleanBtn.addEventListener('click', () => { stripFormattingIn(rowEl); closeAnyMenu(); });
    menu.appendChild(cleanBtn);

    const snipBtn = document.createElement('button');
    snipBtn.textContent = '⭐ Save row as snippet';
    snipBtn.title = 'Save this whole row to your snippet library to re-insert later';
    snipBtn.addEventListener('click', () => { saveRowAsSnippet(rowEl); closeAnyMenu(); });
    menu.appendChild(snipBtn);

    // Contextual: only when a nested row exists under the click.
    if (nestedRow) {
      const unwrapBtn = document.createElement('button');
      unwrapBtn.textContent = '⇲ Remove nested row (keep content)';
      unwrapBtn.title = 'Delete the inner Bootstrap row wrapper but keep everything inside it';
      unwrapBtn.addEventListener('click', () => { removeNestedRow(nestedRow); closeAnyMenu(); });
      menu.appendChild(unwrapBtn);
    }

    const delBtn = document.createElement('button');
    delBtn.className = 'bb-danger';
    delBtn.textContent = '✕ Delete this row';
    delBtn.addEventListener('click', () => { deleteRow(rowEl); closeAnyMenu(); });
    menu.appendChild(delBtn);

    positionMenu(menu, x, y);
  }

  // Toggle vertical alignment of a two-column block using Bootstrap's
  // .align-items-start utility (which is !important, so it overrides the
  // image-column's default centering — and works on the published page too,
  // since it's a real class in your bootstrap.css).
  function toggleColumnAlign(imgCol) {
    const didWrite = tinyWrite(() => {
      imgCol.classList.toggle('align-items-start');
    }, 'toggle column align', { ungated: true });
    if (didWrite) {
      const top = imgCol.classList.contains('align-items-start');
      toast(top ? '✓ Columns top-aligned' : '✓ Columns centered', 'success');
    }
  }

  // Heading Case: capitalise every word except small words (articles, short
  // conjunctions and prepositions). First and last word, and the first word
  // after a colon, are always capitalised. Words with an existing capital past
  // the first letter (BMI, pH, iPhone) are kept. If the whole heading is upper
  // case it is lowercased first. Edits text nodes only, so inline markup stays.
  const HEADING_SMALL_WORDS = new Set(['a','an','the','and','but','or','nor','for','so','yet','as','at','by','in','of','off','on','per','to','up','via','vs','vs.','v']);
  function toHeadingCaseText(headingEl) {
    const walker = document.createTreeWalker(headingEl, NodeFilter.SHOW_TEXT, {
      acceptNode: n => (n.parentElement && n.parentElement.closest('.deletion-guard')) || !/[\p{L}\d]/u.test(n.nodeValue)
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
    });
    const nodes = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
    const wordRe = /[\p{L}\d][\p{L}\d'\u2019]*/gu;
    const allText = nodes.map(n => n.nodeValue).join(' ');
    const letters = allText.replace(/[^\p{L}]/gu, '');
    const allUpper = letters.length > 1 && letters === letters.toUpperCase();
    const total = (allText.match(wordRe) || []).length;
    let idx = 0;
    const changes = [];
    nodes.forEach(node => {
      const before = node.nodeValue;
      const after = before.replace(wordRe, (w, offset) => {
        const i = idx++;
        const prev = before.slice(0, offset);
        const afterColon = /[:?!]\s*$/.test(prev);
        const edge = i === 0 || i === total - 1 || afterColon;
        const hasInnerCap = !allUpper && /\p{Lu}/u.test(w.slice(1));
        if (hasInnerCap) return w;
        const lower = w.toLowerCase();
        if (!edge && HEADING_SMALL_WORDS.has(lower)) return lower;
        return lower.charAt(0).toUpperCase() + lower.slice(1);
      });
      if (after !== before) changes.push([node, after]);
    });
    return changes;
  }

  function convertToHeadingCase(headingEl) {
    const changes = toHeadingCaseText(headingEl);
    if (!changes.length) { toast('Already in heading case', 'warn'); return; }
    const didWrite = tinyWrite(() => { changes.forEach(([n, v]) => { n.nodeValue = v; }); }, 'heading case', { ungated: true });
    if (didWrite) { toast('✓ Converted to heading case', 'success'); scheduleAudit(); }
    else toast('Editor API unavailable', 'warn');
  }

  // Remove Word/paste cruft from an element's editable areas: empty spans,
  // inline style attributes, mso/o: tags, class="Mso…", and collapse nbsp runs.
  function stripFormattingIn(scopeEl) {
    const didWrite = tinyWrite(() => {
      const editables = scopeEl.matches('[contenteditable="true"]')
        ? [scopeEl]
        : [...scopeEl.querySelectorAll('[contenteditable="true"]')];
      const targets = editables.length ? editables : [scopeEl];
      targets.forEach(root => {
        // unwrap spans that only carry styling
        root.querySelectorAll('span').forEach(sp => {
          if (sp.classList.contains('deletion-guard')) return;
          // keep spans that are structural (e.g. editable label spans) — only
          // strip ones with style/class and no meaningful attributes
          if (sp.hasAttribute('style') || /(^|\s)Mso/.test(sp.className)) {
            const parent = sp.parentNode;
            while (sp.firstChild) parent.insertBefore(sp.firstChild, sp);
            parent.removeChild(sp);
          }
        });
        // strip inline styles + mso classes on all descendants
        root.querySelectorAll('[style]').forEach(el => {
          if (el.closest('figure') && el.classList.contains('image-container')) return; // keep positioning
          el.removeAttribute('style'); el.removeAttribute('data-mce-style');
        });
        root.querySelectorAll('[class]').forEach(el => {
          const cleaned = el.className.split(/\s+/).filter(c => !/^Mso/.test(c)).join(' ');
          if (cleaned !== el.className) el.className = cleaned;
        });
        // strip Word/Office attribute cruft: paraid, paraeid, data-contrast,
        // data-ccp-props, xml:lang, and any w:/o:/m:/v: namespaced attrs
        root.querySelectorAll('*').forEach(el => {
          [...el.attributes].forEach(a => {
            if (WORD_ATTR.test(a.name) || /^(w|o|m|v):/i.test(a.name)) el.removeAttribute(a.name);
          });
        });
        // remove empty <o:p> and similar
        root.querySelectorAll('o\\:p, st1\\:*').forEach(n => n.remove());
        // collapse runs of &nbsp;
        root.innerHTML = root.innerHTML.replace(/(&nbsp;\s*){2,}/g, ' ');
      });
    }, 'strip formatting', { ungated: true });
    if (didWrite) { toast('✓ Formatting stripped', 'success'); scheduleAudit(); }
    else toast('Editor API unavailable', 'warn');
  }

  // Does this clipboard HTML look like Word/Office or otherwise "dirty" markup
  // worth cleaning? We only intercept when it does, so normal pastes pass through.
  function looksLikeWordHtml(html) {
    if (!html) return false;
    if (/x-tinymce\/html/i.test(html)) return false; // TinyMCE-to-TinyMCE copy, not Word
    return /<o:p|mso-|class=("|')?Mso|urn:schemas-microsoft-com|<!--\[if|<w:|<m:|style=("|')[^"']*mso/i.test(html)
        || /<span[^>]+style=/i.test(html) && /font-family|font-size|line-height/i.test(html);
  }

  // Clean Word/Office HTML to keep semantic formatting (b/strong, i/em, u,
  // headings, lists, links, sup/sub, basic tables) while dropping the junk:
  // mso styles, conditional comments, <o:p>/<w:*> tags, style/class/lang attrs,
  // empty spans. Returns a cleaned HTML string.
  function cleanWordHtml(html) {
    let s = html;
    // strip Office conditional comments and their content
    s = s.replace(/<!--\[if[\s\S]*?<!\[endif\]-->/gi, '');
    s = s.replace(/<!--[\s\S]*?-->/g, '');
    // parse into a detached document we can walk
    const tmp = tinyDoc.createElement('div');
    tmp.innerHTML = s;

    // remove Office-namespaced and junk elements entirely (keep nothing)
    tmp.querySelectorAll('o\\:p, w\\:*, m\\:*, st1\\:*, xml, style, meta, link').forEach(n => n.remove());

    // allowed tags to keep; everything else gets unwrapped (children kept)
    const KEEP = new Set(['B','STRONG','I','EM','U','S','STRIKE','SUP','SUB','BR','P','H1','H2','H3','H4','H5','H6','UL','OL','LI','A','BLOCKQUOTE','TABLE','THEAD','TBODY','TR','TD','TH','CAPTION','SPAN','DIV']);
    // walk depth-first; unwrap disallowed elements
    const walk = (node) => {
      Array.from(node.children).forEach(child => {
        walk(child);
        if (!KEEP.has(child.tagName)) {
          const parent = child.parentNode;
          while (child.firstChild) parent.insertBefore(child.firstChild, child);
          parent.removeChild(child);
        }
      });
    };
    walk(tmp);

    // strip attributes except href (on a) — drop style/class/lang/dir/mso etc.
    tmp.querySelectorAll('*').forEach(el => {
      const keepHref = el.tagName === 'A' ? el.getAttribute('href') : null;
      const keepScope = el.tagName === 'TH' ? el.getAttribute('scope') : null;
      for (const a of Array.from(el.attributes)) el.removeAttribute(a.name);
      if (keepHref) el.setAttribute('href', keepHref);
      if (keepScope) el.setAttribute('scope', keepScope);
    });

    // unwrap spans/divs that no longer carry meaning (no attributes left)
    tmp.querySelectorAll('span, div').forEach(el => {
      const parent = el.parentNode;
      if (!parent) return;
      while (el.firstChild) parent.insertBefore(el.firstChild, el);
      parent.removeChild(el);
    });

    // collapse runs of &nbsp; and trim empty paragraphs
    let out = tmp.innerHTML.replace(/(&nbsp;\s*){2,}/g, ' ').replace(/<p>\s*(&nbsp;)?\s*<\/p>/gi, '');
    return out;
  }

  function onCleanPaste(e) {
    try {
      const cb = e.clipboardData || (tinyWin && tinyWin.clipboardData);
      if (!cb) return;
      const html = cb.getData('text/html');
      if (!html || !looksLikeWordHtml(html)) return; // let normal paste proceed
      // We will handle it: prevent the default dirty paste and insert cleaned.
      e.preventDefault();
      e.stopPropagation();
      const cleaned = cleanWordHtml(html);
      const ed = getTinyEditor();
      if (ed && cleaned) {
        ed.insertContent(cleaned);
        ed.setDirty(true);
        ed.dispatch('input');
        toast('✓ Pasted & cleaned Word formatting', 'success');
        scheduleAudit();
      } else if (cleaned) {
        // fallback: insert at selection via execCommand
        tinyDoc.execCommand('insertHTML', false, cleaned);
        toast('✓ Pasted & cleaned', 'success');
      }
    } catch (err) {
      dbg('clean paste failed, allowing default', err);
      // don't preventDefault on error — let the browser paste normally
    }
  }

  // Detect a nested Bootstrap row at/around the click: a .row that is itself
  // inside another row's content (row-in-row). Returns the INNER row element, or
  // null. We look from the clicked target upward, but stop at the outer row.
  function findNestedRow(tgt, outerRow) {
    if (!tgt || !outerRow) return null;
    let el = tgt.closest ? tgt.closest('.row') : null;
    // climb: the first .row that is strictly inside outerRow (not outerRow itself)
    while (el && el !== outerRow) {
      // is el nested within another row that is within/equal outerRow?
      const parentRow = el.parentElement && el.parentElement.closest('.row');
      if (parentRow && (parentRow === outerRow || outerRow.contains(parentRow))) {
        return el; // el is a nested row
      }
      el = el.parentElement && el.parentElement.closest('.row');
    }
    return null;
  }

  // Remove a nested Bootstrap row but KEEP its content. The inner row's own
  // col-* children are grid wrappers that are invalid once their row is gone, so
  // we promote the CONTENTS of those columns up into the inner row's place, then
  // remove the inner row. Non-column children are promoted as-is. Anything deeper
  // (components, figures) is preserved intact.
  function removeNestedRow(innerRow) {
    const didWrite = tinyWrite(() => {
      const parent = innerRow.parentNode;
      if (!parent) return;
      const frag = tinyDoc.createDocumentFragment();
      Array.from(innerRow.children).forEach(child => {
        const isCol = /(^|\s)col(-|\s|$)/.test(child.className || '') || /\bcol-/.test(child.className || '');
        if (isCol) {
          // lift the column's children out (the col wrapper is now invalid)
          while (child.firstChild) frag.appendChild(child.firstChild);
        } else {
          // not a column (could be the row's deletion-guards or real content) —
          // keep real content, drop empty structural guards.
          const txt = (child.textContent || '').replace(/\u00a0/g, '').trim();
          const hasEl = child.querySelector && child.querySelector('*');
          if (txt.length > 0 || hasEl || (child.tagName === 'IMG')) {
            frag.appendChild(child);
          }
          // else: empty guard/spacer — discard
        }
      });
      parent.insertBefore(frag, innerRow);
      innerRow.remove();
    }, 'remove nested row (keep content)', { ungated: true });
    if (didWrite) {
      toast('✓ Nested row removed, content kept', 'success');
      scheduleAudit();
      refreshComponentList();
    }
  }

  function deleteRow(rowEl) {
    const didWrite = tinyWrite(() => { rowEl.remove(); }, 'delete row', { ungated: true });
    if (didWrite) { toast('✓ Row deleted', 'success'); scheduleAudit(); refreshComponentList(); }
  }

    // Split a row in two at the clicked block. The direct child of
// editable-row-content containing the click (and all following nodes) moves
// into a new row inserted below; earlier content stays put.
function splitRowAt(rowEl, tgt) {
  const editable = rowEl.querySelector('.editable-row-content');
  if (!editable) { toast('No editable content in this row', 'warn'); return; }

  const directChild = (node) => {
    let el = node;
    while (el && el.parentElement && el.parentElement !== editable) el = el.parentElement;
    return (el && el.parentElement === editable) ? el : null;
  };
  let splitNode = directChild(tgt);
  if (!splitNode) { const ed = getTinyEditor(); if (ed) splitNode = directChild(ed.selection.getNode()); }
  if (!splitNode) { toast('Click on the content where you want to split', 'warn'); return; }

  let hasBefore = false;
  for (let n = splitNode.previousSibling; n; n = n.previousSibling) {
    if (n.nodeType === 1 || (n.nodeType === 3 && n.textContent.trim())) { hasBefore = true; break; }
  }
  if (!hasBefore) { toast('Nothing above the split point — click lower in the row', 'warn'); return; }

  const didWrite = tinyWrite(() => {
    const newRow = tinyDoc.createElement('div');
    newRow.className = rowEl.className;
    newRow.setAttribute('contenteditable', 'false');
    newRow.innerHTML = '<div class="deletion-guard" contenteditable="true"><br></div>'
                     + '<div class="editable-row-content wysiwyg-mode" contenteditable="true"></div>'
                     + '<div class="deletion-guard" contenteditable="true"><br></div>';
    const newEditable = newRow.querySelector('.editable-row-content');
    const toMove = [];
    for (let n = splitNode; n; n = n.nextSibling) toMove.push(n);
    toMove.forEach(node => newEditable.appendChild(node)); // move, not clone → ids stay unique
    rowEl.parentNode.insertBefore(newRow, rowEl.nextSibling);
  }, 'split row', { ungated: true });

  if (didWrite) { toast('✓ Row split into two', 'success'); scheduleAudit(); refreshComponentList(); }
  else toast('Editor API unavailable', 'warn');
}

// Add an empty row above or below `anchorRow` and put the cursor in it.
function insertRow(anchorRow, position) {
  const didWrite = tinyWrite((ed) => {
    const tmp = tinyDoc.createElement('div');
    tmp.innerHTML = TPL.wrapRow('<p><br></p>');
    const newRow = tmp.firstElementChild;
    if (anchorRow) anchorRow.parentNode.insertBefore(newRow, position === 'before' ? anchorRow : anchorRow.nextSibling);
    else (tinyDoc.body.querySelector('.container') || tinyDoc.body).appendChild(newRow);
    ed.focus();
    const rng = tinyDoc.createRange();
    rng.setStart(newRow.querySelector('.editable-row-content p'), 0); rng.collapse(true);
    const s = tinyWin.getSelection();
    s.removeAllRanges(); s.addRange(rng);
  }, 'insert row ' + position, { ungated: true });
  if (didWrite) { toast('✓ Empty row added', 'success'); scheduleAudit(); refreshComponentList(); }
  else toast('Editor API unavailable', 'warn');
}

// Append an empty paragraph as the last item in the row's editable content and
// drop the caret into it.
function addParagraphToRow(rowEl) {
  const editable = rowEl.querySelector('.editable-row-content');
  if (!editable) { toast('No editable content area in this row', 'warn'); return; }
  const didWrite = tinyWrite((ed) => {
    const p = tinyDoc.createElement('p');
    p.innerHTML = '<br>';
    editable.appendChild(p);
    ed.focus();
    const rng = tinyDoc.createRange();
    rng.setStart(p, 0); rng.collapse(true);
    const s = tinyWin.getSelection();
    s.removeAllRanges(); s.addRange(rng);
  }, 'add paragraph to row', { ungated: true });
  if (didWrite) { toast('✓ Paragraph added — start typing', 'success'); scheduleAudit(); }
  else toast('Editor API unavailable', 'warn');
}

  // Move a row up (-1) or down (+1) among its sibling rows in .container.
  function moveRow(rowEl, dir) {
    const didWrite = tinyWrite(() => {
      const parent = rowEl.parentNode;
      if (!parent) return;
      // adjacent SIBLING that is itself a row (skip stray text/comment nodes)
      let sib = dir < 0 ? rowEl.previousElementSibling : rowEl.nextElementSibling;
      while (sib && !sib.classList.contains('row')) {
        sib = dir < 0 ? sib.previousElementSibling : sib.nextElementSibling;
      }
      if (!sib) return; // at the edge
      if (dir < 0) parent.insertBefore(rowEl, sib);
      else parent.insertBefore(sib, rowEl);
    }, 'move row ' + (dir < 0 ? 'up' : 'down'), { ungated: true });
    if (didWrite) {
      toast(dir < 0 ? '✓ Row moved up' : '✓ Row moved down', 'success');
      scheduleAudit();
      refreshComponentList();
    }
  }

  // Is there an adjacent sibling row in the given direction? (for edge-disabling)
  function rowHasSibling(rowEl, dir) {
    let sib = dir < 0 ? rowEl.previousElementSibling : rowEl.nextElementSibling;
    while (sib && !sib.classList.contains('row')) {
      sib = dir < 0 ? sib.previousElementSibling : sib.nextElementSibling;
    }
    return !!sib;
  }

  function applyRowColour(rowEl, newCls) {
    const didWrite = tinyWrite(() => {
      ALL_ROW_COLOUR_CLASSES.forEach(c => rowEl.classList.remove(c));
      if (newCls) rowEl.classList.add(newCls);
    }, 'applyRowColour -> ' + (newCls || 'none'), { ungated: true });

    if (didWrite) {
      toast(`✓ Row colour set to ${newCls || 'none'}`, 'success');
      scheduleAudit();
      return;
    }
    const clone = rowEl.cloneNode(true);
    ALL_ROW_COLOUR_CLASSES.forEach(c => clone.classList.remove(c));
    if (newCls) clone.classList.add(newCls);
    copyToClipboard(clone.outerHTML);
    toast(`✓ Recoloured row (${newCls || 'none'}) copied — paste over the old row`, 'warn');
  }

  // ─── CARET-BASED ROW INSERTION ──────────────────────────────────────────────
  // Diagnostics established that the space beside a row belongs to .container,
  // not the row, so gutter-clicking can't work. Instead we insert at the caret:
  // place the cursor in the gap between rows (or pick above/below a row), choose
  // a colour, and a new empty row drops in as a sibling in .container.

  // Extract just the actual component from a library shell's built row HTML
  // (drops the .row / deletion-guard / .editable-row-content wrapper), so it
  // can be dropped in as a sibling of an existing element rather than as a
  // new top-level row.
  function extractShellComponent(html) {
    const tmp = tinyDoc.createElement('div');
    tmp.innerHTML = html.trim();
    const newRow = tmp.firstElementChild;
    const editable = newRow && newRow.querySelector('.editable-row-content');
    return (editable && editable.firstElementChild) || newRow;
  }


  // ─── WRAP EXISTING COMPONENT IN A LIBRARY SHELL ─────────────────────────────
  // Builds a fresh shell (card, accordion, etc.), finds its innermost editable
  // content slot (the deepest [contenteditable="true"] with no nested
  // contenteditable region of its own — every shell's actual content area),
  // and moves the clicked element's content into that slot in place of the
  // shell's own placeholder content. Multi-slot shells (columns, tabs,
  // carousels) only get their first slot filled; the rest keep their default
  // placeholder content and can be edited normally afterwards.
  function wrapElementInShell(el, entry) {
    const html = entry.build();
    const didWrite = tinyWrite(() => {
      const component = extractShellComponent(html);
      const regions = [...component.querySelectorAll('[contenteditable="true"]')];
      const slot = regions.find(r => !r.querySelector('[contenteditable="true"]')) || component;
      const clone = el.cloneNode(true);
      slot.innerHTML = '';
      slot.appendChild(clone);
      el.parentNode.replaceChild(component, el);
    }, 'wrapElementInShell ' + entry.label, { ungated: true });
    if (didWrite) { toast(`✓ Wrapped in ${entry.label}`, 'success'); scheduleAudit(); refreshComponentList(); }
    else toast('Editor API unavailable', 'warn');
  }

  function openWrapInMenu(el, x, y) {
    closeAnyMenu();
    const menu = document.createElement('div');
    menu.id = 'bb-wrapin-menu';
    menu.className = 'bb-ctx-menu';
    menu.innerHTML = `<div class="bb-ctx-title">Wrap in…</div>`;

    let lastCategory = null;
    INSERT_LIBRARY.forEach(entry => {
      if (entry.category !== lastCategory) {
        const sub = document.createElement('div');
        sub.className = 'bb-ctx-sub';
        sub.textContent = entry.category;
        menu.appendChild(sub);
        lastCategory = entry.category;
      }
      const btn = document.createElement('button');
      btn.textContent = entry.label;
      btn.addEventListener('click', () => { wrapElementInShell(el, entry); closeAnyMenu(); });
      menu.appendChild(btn);
    });

    positionMenu(menu, x, y);
  }


  // Insert a PDF embed into a row's content. Prompts for the PDF URL, ensures
  // #toolbar=0, then offers aspect-ratio presets (default A4 portrait). The embed
  // is added as a full-width col-12 block inside the host row's editable content,
  // after the clicked column if one is resolvable, else appended.
  function insertPdfEmbed(rowEl, tgt, x, y) {
    const raw = window.prompt('PDF URL (the file to embed):', '');
    if (raw == null) return;
    let src = raw.trim();
    if (!src) { toast('No PDF URL given', 'warn'); return; }
    // default the viewer toolbar off unless the URL already sets a #fragment
    if (!/#/.test(src)) src += '#toolbar=0';

    // Build the ratio-preset menu.
    const menu = document.createElement('div');
    menu.id = 'bb-pdf-menu';
    menu.className = 'bb-ctx-menu';
    menu.innerHTML = '<div class="bb-ctx-title">PDF aspect ratio</div>';
    PDF_RATIOS.forEach(r => {
      const btn = document.createElement('button');
      btn.textContent = r.label + (r.default ? '  (default)' : '');
      btn.addEventListener('click', () => {
        let css = r.css;
        if (css == null) {
          const typed = window.prompt('Custom aspect ratio as width / height (e.g. 3 / 4):', '1 / 1.414');
          if (typed == null) { closeAnyMenu(); return; }
          css = typed.trim();
          // accept "3/4" or "3 / 4"; basic sanity
          if (!/^\d+(\.\d+)?\s*\/\s*\d+(\.\d+)?$/.test(css)) {
            toast('Ratio must look like  3 / 4', 'error'); return;
          }
        }
        doInsertPdf(rowEl, tgt, src, css);
        closeAnyMenu();
      });
      menu.appendChild(btn);
    });
    positionMenu(menu, x, y);
  }

  function doInsertPdf(rowEl, tgt, src, ratioCss) {
    const didWrite = tinyWrite(() => {
      const html = TPL.pdfEmbed(src, ratioCss);
      const tmp = tinyDoc.createElement('div');
      tmp.innerHTML = html.trim();
      const block = tmp.firstElementChild; // <div class="col-12">…</div>

      const editable = rowEl.querySelector('.editable-row-content') || rowEl;
      // Try to insert right after the column the user clicked in; else append.
      let unit = tgt && tgt.closest ? tgt.closest('[class*="col-"]') : null;
      if (unit && unit.parentElement !== editable) unit = null;
      if (unit) editable.insertBefore(block, unit.nextSibling);
      else editable.appendChild(block);
    }, 'insert PDF embed', { ungated: true });
    if (didWrite) {
      toast('✓ PDF embedded', 'success');
      scheduleAudit();
    } else {
      copyToClipboard(TPL.pdfEmbed(src, ratioCss));
      toast('✓ PDF block copied — editor API unavailable, paste manually', 'warn');
    }
  }

  // Menu for an existing PDF embed: add a download link, or change aspect ratio.
  function openPdfEmbedMenu(container, x, y) {
    closeAnyMenu();
    const embed = container.querySelector('embed');
    const rawSrc = embed ? (embed.getAttribute('src') || '') : '';
    const cleanSrc = rawSrc.split('#')[0]; // without the #toolbar=0 fragment

    const menu = document.createElement('div');
    menu.id = 'bb-pdf-embed-menu';
    menu.className = 'bb-ctx-menu';
    menu.innerHTML = '<div class="bb-ctx-title">PDF embed</div>';

    const add = (label, fn) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.addEventListener('click', () => { fn(); closeAnyMenu(); });
      menu.appendChild(b);
    };

    // Does a download link already exist right after the container's col?
    const col = container.closest('[class*="col-"]') || container.parentElement;
    const alreadyHasLink = col && col.nextElementSibling &&
      col.nextElementSibling.querySelector && col.nextElementSibling.querySelector('a.pdf-download-link');

    if (!alreadyHasLink) {
      add('⬇ Add "Download PDF" link below', () => {
        const didWrite = tinyWrite(() => {
          const linkBlock = tinyDoc.createElement('div');
          linkBlock.className = 'col-12';
          linkBlock.innerHTML = `<p><a class="pdf-download-link" href="${cleanSrc}" target="_blank" rel="noopener noreferrer" download>Download PDF</a></p>`;
          if (!col || !col.parentNode) return;
          const anchor = insertAnchor(col, false);
          anchor.parentNode.insertBefore(linkBlock, anchor.nextSibling);
        }, 'add pdf download link', { ungated: true });
        if (didWrite) { toast('✓ Download link added', 'success'); scheduleAudit(); }
      });
    }

    // Change aspect ratio.
    PDF_RATIOS.filter(r => r.css).forEach(r => {
      add('↔ Ratio: ' + r.label, () => {
        const didWrite = tinyWrite(() => {
          container.style.setProperty('aspect-ratio', r.css);
        }, 'change pdf ratio', { ungated: true });
        if (didWrite) { toast('✓ Ratio set to ' + r.label, 'success'); scheduleAudit(); }
      });
    });

    positionMenu(menu, x, y);
  }

  // YouTube iframe menu: toggle between the standard and privacy-enhanced
  // (youtube-nocookie.com) domains.
  function openYouTubeMenu(iframe, x, y) {
    closeAnyMenu();
    const src = iframe.getAttribute('src') || '';
    const isNoCookie = /youtube-nocookie\.com/.test(src);

    const menu = document.createElement('div');
    menu.id = 'bb-youtube-menu';
    menu.className = 'bb-ctx-menu';
    menu.innerHTML = '<div class="bb-ctx-title">YouTube embed</div>';

    const toggleBtn = document.createElement('button');
    toggleBtn.textContent = isNoCookie
      ? '↩ Use standard youtube.com'
      : '🔒 Use privacy mode (youtube-nocookie.com)';
    toggleBtn.title = isNoCookie
      ? 'Switch back to the standard YouTube domain'
      : 'Switch to youtube-nocookie.com so YouTube does not set tracking cookies until play';
    toggleBtn.addEventListener('click', () => { setYouTubeNoCookie(iframe, !isNoCookie); closeAnyMenu(); });
    menu.appendChild(toggleBtn);

    positionMenu(menu, x, y);
  }

  function setYouTubeNoCookie(iframe, toNoCookie) {
    const didWrite = tinyWrite(() => {
      let src = iframe.getAttribute('src') || '';
      if (toNoCookie) {
        src = src.replace('://www.youtube.com/', '://www.youtube-nocookie.com/')
                 .replace('://youtube.com/', '://www.youtube-nocookie.com/');
      } else {
        src = src.replace('://www.youtube-nocookie.com/', '://www.youtube.com/')
                 .replace('://youtube-nocookie.com/', '://www.youtube.com/');
      }
      iframe.setAttribute('src', src);
      iframe.removeAttribute('data-mce-src');
      // a content page with several videos benefits from lazy embeds
      if (!iframe.getAttribute('loading')) iframe.setAttribute('loading', 'lazy');
    }, 'youtube nocookie toggle', { ungated: true });
    if (didWrite) {
      toast(toNoCookie ? '✓ Switched to youtube-nocookie.com' : '✓ Switched to youtube.com', 'success');
      scheduleAudit();
    } else {
      toast('Could not update the iframe — editor API unavailable', 'error');
    }
  }

  // ─── GENERIC IFRAME MENU ────────────────────────────────────────────────────
  // Any embed iframe not already handled above (YouTube has its own menu with
  // the privacy toggle; PDF embeds have their own menu). Covers D2L media
  // player videos, H5P, and any other embed.
  function copyIframeLink(iframeEl) {
    const src = iframeEl.getAttribute('src') || '';
    if (!src) { toast('No src on this iframe', 'warn'); return; }
    copyAsText(src);
    toast('✓ Iframe URL copied', 'success');
  }

  function editIframeTitle(iframeEl) {
    const cur = iframeEl.getAttribute('title') || '';
    const next = window.prompt('Iframe title (read by screen readers):', cur);
    if (next == null) return;
    const didWrite = tinyWrite(() => {
      iframeEl.setAttribute('title', next);
    }, 'edit iframe title', { ungated: true });
    if (didWrite) { toast('✓ Title set', 'success'); scheduleAudit(); }
    else toast('Editor API unavailable', 'warn');
  }

  function replaceIframeSrc(iframeEl) {
    const cur = iframeEl.getAttribute('src') || '';
    const next = window.prompt('New iframe URL:', cur);
    if (next == null) return;
    const url = next.trim();
    if (!url) return;
    const didWrite = tinyWrite(() => {
      iframeEl.setAttribute('src', url);
      iframeEl.removeAttribute('data-mce-src');
    }, 'replace iframe src', { ungated: true });
    if (didWrite) { toast('✓ Iframe URL replaced', 'success'); scheduleAudit(); }
    else toast('Editor API unavailable', 'warn');
  }

  function openIframeUrlInNewTab(iframeEl) {
    const src = iframeEl.getAttribute('src') || '';
    if (!src) { toast('No src on this iframe', 'warn'); return; }
    window.open(src, '_blank', 'noopener');
  }

  function openIframeMenu(iframeEl, x, y) {
    closeAnyMenu();
    const src = iframeEl.getAttribute('src') || '';
    const shown = src.length > 40 ? src.slice(0, 40) + '…' : src;
    const menu = document.createElement('div');
    menu.id = 'bb-iframe-menu';
    menu.className = 'bb-ctx-menu';
    menu.innerHTML = `<div class="bb-ctx-title">Iframe: ${escapeHtml(shown)}</div>`;
    const add = (label, fn) => {
      const btn = document.createElement('button');
      btn.textContent = label;
      btn.addEventListener('click', () => { fn(); closeAnyMenu(); });
      menu.appendChild(btn);
    };
    add('🔗 Copy embed URL', () => copyIframeLink(iframeEl));
    add('↗ Open URL in new tab', () => openIframeUrlInNewTab(iframeEl));
    add('✎ Edit title attribute…', () => editIframeTitle(iframeEl));
    add('🔁 Replace iframe URL…', () => replaceIframeSrc(iframeEl));
    appendComponentUtilityItems(menu, iframeEl, x, y);
    positionMenu(menu, x, y);
  }

  // ─── LINK ACTIONS ───────────────────────────────────────────────────────────
  // Tracking params we strip from URLs.
  const TRACKING_PARAMS = [
    'utm_source','utm_medium','utm_campaign','utm_term','utm_content','utm_id',
    'gclid','fbclid','mc_cid','mc_eid','igshid','yclid','dclid','msclkid',
    '_hsenc','_hsmi','vero_id','oly_anon_id','oly_enc_id','wickedid','ref','ref_src'
  ];

  // Remove tracking params from a URL string. Returns {url, removed:[names]}.
  function stripTrackingFromUrl(url) {
    const removed = [];
    try {
      const u = new URL(url, (tinyFrame && tinyFrame.src) || location.href);
      TRACKING_PARAMS.forEach(p => {
        if (u.searchParams.has(p)) { u.searchParams.delete(p); removed.push(p); }
      });
      // also strip utm_* / *clid we didn't enumerate
      Array.from(u.searchParams.keys()).forEach(k => {
        if (/^utm_/i.test(k) || /clid$/i.test(k)) { u.searchParams.delete(k); removed.push(k); }
      });
      let out = u.toString();
      // URL() can add a trailing '?' when all params removed — tidy it
      out = out.replace(/\?$/, '');
      return { url: out, removed };
    } catch {
      return { url, removed };
    }
  }

  function isExternalHref(href) {
    try {
      const u = new URL(href, (tinyFrame && tinyFrame.src) || location.href);
      const here = new URL((tinyFrame && tinyFrame.src) || location.href);
      return /^https?:$/.test(u.protocol) && u.host !== here.host;
    } catch { return false; }
  }

  function openLinkMenu(linkEl, x, y) {
    closeAnyMenu();
    const href = linkEl.getAttribute('href') || '';
    const menu = document.createElement('div');
    menu.id = 'bb-link-menu';
    menu.className = 'bb-ctx-menu';
    const shown = href.length > 40 ? href.slice(0, 40) + '…' : href;
    menu.innerHTML = `<div class="bb-ctx-title">Link: ${escapeHtml(shown)}</div>`;

    const add = (label, fn, danger) => {
      const b = document.createElement('button');
      b.textContent = label;
      if (danger) b.classList.add('bb-danger');
      b.addEventListener('click', () => { fn(); closeAnyMenu(); });
      menu.appendChild(b);
    };

    // Strip tracking — only offer if there's something to strip.
    const preview = stripTrackingFromUrl(href);
    if (preview.removed.length) {
      add(`🧼 Strip tracking params (${preview.removed.length})`, () => {
        const didWrite = tinyWrite(() => {
          linkEl.setAttribute('href', preview.url);
          linkEl.removeAttribute('data-mce-href');
        }, 'strip tracking params', { ungated: true });
        if (didWrite) { toast(`✓ Removed ${preview.removed.length} tracking param(s)`, 'success'); scheduleAudit(); }
      });
    }

    // New-tab toggle.
    const opensNew = linkEl.getAttribute('target') === '_blank';
    add(opensNew ? '↩ Open in same tab' : '↗ Open in new tab (+ safe rel)', () => {
      const didWrite = tinyWrite(() => {
        if (opensNew) {
          linkEl.removeAttribute('target');
          linkEl.removeAttribute('rel');
        } else {
          linkEl.setAttribute('target', '_blank');
          linkEl.setAttribute('rel', 'noopener noreferrer');
        }
      }, 'toggle link target', { ungated: true });
      if (didWrite) { toast(opensNew ? '✓ Opens in same tab' : '✓ Opens in new tab (rel added)', 'success'); scheduleAudit(); }
    });

    // Replace href — closes the gap left by Audit Toolkit's probe/lint
    // fix buttons, which were removed when Audit went view-only (see
    // rebuild plan §3.5). A broken/malformed link Audit flags gets fixed
    // here, manually, once the author is in the editor.
    add('✎ Replace href…', () => {
      const next = window.prompt('New href for this link:', href);
      if (next == null || next === href) return;
      const didWrite = tinyWrite(() => {
        linkEl.setAttribute('href', next);
        linkEl.removeAttribute('data-mce-href');
      }, 'replace href', { ungated: true });
      if (didWrite) { toast('✓ Href updated', 'success'); scheduleAudit(); }
    });

    // Auto-fix from the structural URL linter (shared core) — offered only
    // when the linter actually finds something wrong with this href.
    if (S) {
      const lint = S.lintHref(href);
      if (lint) {
        add(`🩹 Fix formatting → ${lint.fixed.length > 40 ? lint.fixed.slice(0, 40) + '…' : lint.fixed}`, () => {
          const didWrite = tinyWrite(() => {
            linkEl.setAttribute('href', lint.fixed);
            linkEl.removeAttribute('data-mce-href');
          }, 'lint fix href', { ungated: true });
          if (didWrite) { toast(`✓ Fixed: ${lint.reasons.join(', ')}`, 'success'); scheduleAudit(); }
        });
      }
    }

    positionMenu(menu, x, y);
  }

  // ─── <br> DELETION ──────────────────────────────────────────────────────────
  // <br>s can't be selected in the editor. Alt+right-click inside a block that
  // holds line breaks adds menu entries to delete the nearest one (or all of
  // them). Caret-guard <br>s in .deletion-guard are never touched.
  let _ctxTgt = null, _ctxX = 0, _ctxY = 0;
  const BR_MENU_IDS = ['bb-table-menu', 'bb-component-menu', 'bb-row-menu', 'bb-card-menu'];

  function brsInBlock(tgt) {
    if (!tgt || !tgt.closest) return { block: null, brs: [] };
    const block = tgt.closest('p, li, td, th, h1, h2, h3, h4, h5, h6, [contenteditable="true"]');
    if (!block || block.classList.contains('deletion-guard')) return { block: null, brs: [] };
    const brs = [...block.querySelectorAll('br')].filter(b => !b.closest('.deletion-guard') && !b.hasAttribute('data-mce-bogus'));
    return { block, brs };
  }

  function appendBrItems(menu) {
    if (menu.querySelector('.bb-br-sub') || !BR_MENU_IDS.includes(menu.id)) return;
    const { brs } = brsInBlock(_ctxTgt);
    if (!brs.length) return;
    let nearest = brs[0], best = Infinity;
    brs.forEach(b => {
      const r = b.getClientRects()[0] || b.getBoundingClientRect();
      const d = Math.hypot((r.left + r.width / 2) - _ctxX, (r.top + r.height / 2) - _ctxY);
      if (d < best) { best = d; nearest = b; }
    });
    const sub = document.createElement('div');
    sub.className = 'bb-ctx-sub bb-br-sub';
    sub.textContent = 'Line breaks (<br>)';
    menu.appendChild(sub);
    const mk = (label, fn) => {
      const btn = document.createElement('button');
      btn.textContent = label;
      btn.classList.add('bb-danger');
      btn.addEventListener('click', () => { fn(); closeAnyMenu(); });
      menu.appendChild(btn);
    };
    mk('✕ Delete nearest line break', () => {
      if (tinyWrite(() => nearest.remove(), 'delete br', { ungated: true })) { toast('✓ Line break deleted', 'success'); scheduleAudit(); }
    });
    if (brs.length > 1) {
      mk(`✕ Delete all ${brs.length} line breaks here`, () => {
        if (tinyWrite(() => brs.forEach(b => b.remove()), 'delete all br', { ungated: true })) { toast(`✓ ${brs.length} line breaks deleted`, 'success'); scheduleAudit(); }
      });
    }
  }

  // ─── MENU LAYOUT + STYLE + DESIGN ───────────────────────────────────────────
  // Every Alt+right-click menu is built by its own opener and passes through
  // positionMenu(), where shortenMenu() trims it and decorateMenu() tidies it:
  // leading symbols stripped, line icons added, destructive actions grouped.
  // STYLE (Settings, gear in the panel header): "flyout" (default) turns each
  // group into a pop-out entry; "flat" keeps one list.
  const MENU_STYLE_KEY = 'bb-menu-style';
  function getMenuStyle() {
    try { return GM_getValue(MENU_STYLE_KEY, 'flyout') === 'flat' ? 'flat' : 'flyout'; } catch { return 'flyout'; }
  }

  let _pendingCtx = null;   // set by onContextMenu for the first menu of a right-click

  // ── icons (inline line icons, drawn in currentColor) ──
  const BB_ICONS = {
    text:   '<path d="M4 6h16M4 10h16M4 14h10M4 18h7"/>',
    timeline: '<path d="M12 3v18"/><circle cx="12" cy="7" r="2"/><circle cx="12" cy="17" r="2"/><path d="M14 7h6M4 17h6"/>',
    interactive: '<path d="M9 3l10 8-5 1 3 6-3 1-3-6-4 3z"/>',
    plus:   '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M12 8v8M8 12h8"/>',
    para:   '<path d="M13 4v16M17 4v16M13 4H9.5a4 4 0 0 0 0 8H13"/>',
    brk:    '<path d="M5 6v5a3 3 0 0 0 3 3h11M15 10l4 4-4 4"/>',
    wrap:   '<rect x="3" y="3" width="18" height="18" rx="3"/><rect x="8" y="8" width="8" height="8" rx="1.5"/>',
    copy:   '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
    trash:  '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    star:   '<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/>',
    palette:'<path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.5-.7 1.2-1.5-.4-1 .3-2 1.4-2H17a4 4 0 0 0 4-4c0-5-4-10.5-9-10.5z"/><circle cx="8" cy="11" r="1"/><circle cx="12" cy="7.5" r="1"/><circle cx="16" cy="11" r="1"/>',
    layers: '<path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 13l9 5 9-5"/>',
    row:    '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 12h18"/>',
    card:   '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M8 10h8M8 14h5"/>',
    split:  '<path d="M3 12h18M12 4v5M12 15v5"/>',
    swap:   '<path d="M7 7h12l-3-3M17 17H5l3 3"/>',
    up:     '<path d="M12 19V5M6 11l6-6 6 6"/>',
    down:   '<path d="M12 5v14M6 13l6 6 6-6"/>',
    wrench: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18v3h3l6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.5-2.5z"/>',
    table:  '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16"/>',
    file:   '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>',
    image:  '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="M4 18l5-5 4 4 3-3 4 4"/>',
    link:   '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
    chev:   '<path d="M9 6l6 6-6 6"/>',
  };
  // First match wins. Tested against the cleaned, lower-case label.
  const ICON_RULES = [
    [/delete|remove|\bcut\b|trash/, 'trash'],
    [/copy|duplicate/, 'copy'],
    [/line break|<br>/, 'brk'],
    [/change version/, 'swap'],
    [/^more$/, 'layers'],
    [/paragraph/, 'para'],
    [/wrap/, 'wrap'],
    [/split/, 'split'],
    [/convert|swap/, 'swap'],
    [/move up/, 'up'],
    [/move down/, 'down'],
    [/strip|formatting|utilit/, 'wrench'],
    [/colou?r|variant|style|background|font/, 'palette'],
    [/icon/, 'star'],
    [/insert|add item|^add\b|embed/, 'plus'],
    [/\brow\b/, 'row'],
    [/\bcards?\b/, 'card'],
    [/^text\b|\blists?\b|column text/, 'text'],
    [/timeline/, 'timeline'],
    [/interactive|quiz|h5p|hotspot/, 'interactive'],
    [/accordion|tabs|carousel|flip|component|item|reveal/, 'layers'],
    [/table|cell|column|structure/, 'table'],
    [/pdf|file/, 'file'],
    [/image|figure|alt text/, 'image'],
    [/link|url|tracking/, 'link'],
  ];
  function iconKeyFor(text) {
    const t = (text || '').toLowerCase();
    for (const [re, k] of ICON_RULES) if (re.test(t)) return k;
    return null;
  }
  function icoSpan(key) {
    const s = document.createElement('span');
    s.className = 'bb-ico' + (key ? '' : ' bb-ico-empty');
    s.setAttribute('aria-hidden', 'true');
    if (key && BB_ICONS[key]) {
      s.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${BB_ICONS[key]}</svg>`;
    } else s.className = 'bb-ico bb-ico-empty';
    return s;
  }
  function chevSvg(size) {
    return `<svg width="${size || 14}" height="${size || 14}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${BB_ICONS.chev}</svg>`;
  }

  // Swatch chips (card variants, row colours).
  const CHIP_BG = {
    none: 'repeating-linear-gradient(45deg,#fff,#fff 3px,#e5e8eb 3px,#e5e8eb 6px)',
    white: '#fff', primary: '#002d72', secondary: '#6f42c1', tertiary: '#c9a227', navy: '#002d72', gold: '#c9a227',
    green: '#198754', forest: '#1b4332', purple: '#6f42c1', lavender: '#b9a7e0', lightblue: '#9ec5fe', red: '#dc3545', yellow: '#ffc107',
  };
  function buildChipRow(items, current, onPick, shape) {
    const row = document.createElement('div');
    row.className = 'bb-chip-row' + (shape === 'sq' ? ' bb-chip-sq' : '');
    items.forEach(it => {
      const b = document.createElement('button');
      b.type = 'button';
      const isCur = it.value === current;
      b.className = 'bb-chip' + (isCur ? ' is-current' : '');
      b.style.background = CHIP_BG[it.bg] || it.bg || '#fff';
      b.setAttribute('aria-label', it.label + (isCur ? ', current' : ''));
      b.title = it.label + (isCur ? ' (current)' : '');
      b.addEventListener('click', () => { onPick(it.value); closeAnyMenu(); });
      row.appendChild(b);
    });
    return row;
  }

  // Structural level for an element, or null. Mirrors the routing in onContextMenu.
  function parentLevelOf(a) {
    if (!a || a.nodeType !== 1 || !a.matches) return null;
    const compLabel = (el) => { try { return componentItemInfo(el).type || 'Component'; } catch { return 'Component'; } };
    if (a.matches('.card')) return { el: a, label: 'Card', open: (x, y, tgt) => openCardMenu(a, x, y, tgt) };
    if (a.matches(COMPONENT_SEL)) return { el: a, label: compLabel(a), open: (x, y, tgt) => openComponentMenu(a, tgt, x, y) };
    if (a.matches('.tab-content')) {
      const owner = a.closest('.vertical-tabs-wrapper') || (a.parentElement && a.parentElement.querySelector('.horizontal-tabs'));
      if (owner) return { el: owner, label: compLabel(owner), open: (x, y, tgt) => openComponentMenu(owner, tgt, x, y) };
    }
    if (a.matches('.reveal-container')) return { el: a, label: 'Click and Reveal', open: (x, y, tgt) => openRevealMenu(a, tgt, x, y) };
    if (a.matches('.row.wysiwyg-mode') && !(a.parentElement && a.parentElement.matches('.reveal-container'))) {
      return { el: a, label: 'Row', open: (x, y, tgt) => openRowMenu(a, x, y, tgt) };
    }
    return null;
  }

  // Lower-case noun for menu labels: "card", "accordion", "row"...
  function nounFor(el) {
    const lv = parentLevelOf(el);
    return lv ? lv.label.toLowerCase() : 'component';
  }

  // ── tidy: labels, icons, destructive group ──
  const NO_TIDY_SEL = '.bb-chip, .bb-swatch-btn, .bb-hex-apply, .bb-ctx-close, .bb-level-toggle, .bb-fly-head, .bb-crumb';
  function tidyButton(b) {
    if (b.dataset.bbTidy || b.matches(NO_TIDY_SEL) || b.querySelector('.bb-swatch')) return;
    b.dataset.bbTidy = '1';
    const first = b.firstChild;
    if (first && first.nodeType === 3 && b.childNodes.length === 1) {
      // strip leading pictograms / arrows / bullets (keeps ✓, letters, digits, quotes)
      first.nodeValue = first.nodeValue.replace(/^[^\p{L}\p{N}"'✓(<]+/u, '');
    }
    b.insertBefore(icoSpan(iconKeyFor(b.textContent)), b.firstChild);
  }
  function tidyNode(n) {
    if (!n.querySelectorAll) return;
    if (n.tagName === 'BUTTON') tidyButton(n);
    else n.querySelectorAll('button').forEach(tidyButton);
  }

  // Remove headers that no longer head anything.
  function dropEmptyHeaders(nodes) {
    const out = [];
    nodes.forEach((n, i) => {
      if (n.classList && n.classList.contains('bb-ctx-sub')) {
        const next = nodes[i + 1];
        if (!next || (next.classList && next.classList.contains('bb-ctx-sub'))) { n.remove(); return; }
      }
      out.push(n);
    });
    return out;
  }

  // Tidy a node list and split destructive buttons off.
  function prepNodes(nodes) {
    nodes.forEach(tidyNode);
    const danger = [], rest = [];
    nodes.forEach(n => { (n.matches && n.matches('button.bb-danger') ? danger : rest).push(n); });
    return { rest: dropEmptyHeaders(rest), danger };
  }
  function appendDangerZone(container, danger) {
    if (!danger.length) return;
    const div = document.createElement('div');
    div.className = 'bb-ctx-div';
    container.appendChild(div);
    danger.forEach(d => container.appendChild(d));
  }

  // ── pop-out groups ──
  function hideFly(w) {
    w.classList.remove('pinned');
    const p = w.querySelector(':scope > .bb-fly-panel');
    if (p) p.style.display = 'none';
  }

  function makeFlyEntry(title, nodes) {
    const wrap = document.createElement('div');
    wrap.className = 'bb-fly';
    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'bb-fly-head';
    const label = document.createElement('span');
    label.className = 'bb-fly-label';
    label.textContent = title;
    const arrow = document.createElement('span');
    arrow.className = 'bb-fly-arrow';
    arrow.innerHTML = chevSvg(14);
    head.appendChild(icoSpan(iconKeyFor(title)));
    head.appendChild(label);
    head.appendChild(arrow);
    const panel = document.createElement('div');
    panel.className = 'bb-fly-panel';
    nodes.forEach(n => panel.appendChild(n));
    wrap.appendChild(head);
    wrap.appendChild(panel);

    const show = () => {
      clearTimeout(wrap._t);
      if (wrap.parentElement) {
        Array.from(wrap.parentElement.children).forEach(s => { if (s !== wrap && s.classList.contains('bb-fly')) hideFly(s); });
      }
      panel.style.display = 'block';
      const r = head.getBoundingClientRect();
      panel.style.left = (r.right - 2) + 'px';
      panel.style.top = r.top + 'px';
      const pr = panel.getBoundingClientRect();
      const vw = window.innerWidth, vh = window.innerHeight;
      if (pr.right > vw - 8) panel.style.left = Math.max(8, r.left - pr.width + 2) + 'px';
      if (pr.bottom > vh - 8) panel.style.top = Math.max(8, vh - 8 - pr.height) + 'px';
    };
    wrap.addEventListener('mouseenter', show);
    wrap.addEventListener('mouseleave', () => {
      wrap._t = setTimeout(() => {
        if (wrap.classList.contains('pinned')) return;
        if (panel.contains(document.activeElement)) return;   // e.g. a colour picker is open
        hideFly(wrap);
      }, 220);
    });
    head.addEventListener('click', (e) => {
      e.stopPropagation();
      if (wrap.classList.contains('pinned')) hideFly(wrap);
      else { show(); wrap.classList.add('pinned'); }
    });
    return wrap;
  }

  // Turn a flat node list (items + .bb-ctx-sub group headers) into pop-out
  // entries. Groups with a single item stay inline; empty groups vanish.
  // .bb-ctx-head (a plain heading inside a group) is just another item.
  function buildFlyNodes(nodes) {
    const out = [];
    let group = null;
    const flush = () => {
      if (!group) return;
      if (group.nodes.length <= 1) out.push(...group.nodes);
      else out.push(makeFlyEntry(group.title, group.nodes));
      group = null;
    };
    nodes.forEach(n => {
      if (n.classList && n.classList.contains('bb-ctx-sub')) {
        flush();
        group = { title: n.textContent.trim(), nodes: [] };
        if (n.parentNode) n.parentNode.removeChild(n);
      } else if (group) group.nodes.push(n);
      else out.push(n);
    });
    flush();
    return out;
  }

  function decorateMenu(menu, ctx, x, y) {
    try {
      const flyout = getMenuStyle() === 'flyout';
      const nodes = Array.from(menu.children).filter(c => !c.classList.contains('bb-ctx-title') && !c.classList.contains('bb-ctx-close'));
      const { rest, danger } = prepNodes(nodes);
      (flyout ? buildFlyNodes(rest) : rest).forEach(n => menu.appendChild(n));
      appendDangerZone(menu, danger);
    } catch (err) { dbg('decorateMenu failed (menu left as built)', err); }
  }

  function openSettingsModal() {
    const cur = getMenuStyle();
    showModal('Toolkit settings', `
      <div class="bb-rule-form">
        <div style="font-weight:700;">Right-click menu style</div>
        <label class="bb-rule-inline"><input type="radio" name="bb-menu-style" value="flyout"${cur === 'flyout' ? ' checked' : ''}> Pop-out: each group opens beside the menu (default)</label>
        <label class="bb-rule-inline"><input type="radio" name="bb-menu-style" value="flat"${cur === 'flat' ? ' checked' : ''}> Flat list: everything in one column</label>
        <div class="bb-hint">Applies from the next Alt+right-click. Saved in Tampermonkey storage for this browser profile.</div>
      </div>
      <div class="bb-fix-actions"><button id="bb-set-close" class="bb-btn bb-btn-goto">Close</button></div>`);
    const modal = document.getElementById('bb-modal');
    if (!modal) return;
    modal.querySelectorAll('input[name="bb-menu-style"]').forEach(r => r.addEventListener('change', () => {
      try { GM_setValue(MENU_STYLE_KEY, r.value); } catch (err) { dbg('settings save failed', err); }
      toast(`✓ Menu style: ${r.value === 'flat' ? 'flat list' : 'pop-out'}`, 'success');
    }));
    modal.querySelector('#bb-set-close').addEventListener('click', () => modal.remove());
  }

  // Move one named group to the top of a finished menu (pop-out or flat style).
  function liftGroup(menu, title) {
    const kids = Array.from(menu.children);
    const head = kids.find(n => n.matches('.bb-fly') ? n.querySelector('.bb-fly-label').textContent === title
      : n.matches('.bb-ctx-sub') && n.textContent.trim() === title);
    if (!head) return;
    const group = [head];
    if (head.matches('.bb-ctx-sub')) {
      for (let n = head.nextElementSibling; n && n.matches('button:not(.bb-danger)'); n = n.nextElementSibling) group.push(n);
      const line = document.createElement('div');
      line.className = 'bb-ctx-div';
      group.push(line);
    }
    const top = kids.find(n => !n.matches('.bb-crumbs, .bb-ctx-title, .bb-top-pair'));
    if (top && top !== head) group.forEach(n => menu.insertBefore(n, top));
  }

  // ─── SHARED MENU HELPERS ────────────────────────────────────────────────────
  function positionMenu(menu, x, y, absolute) {
    const ctx = _pendingCtx; _pendingCtx = null;
    appendBrItems(menu);
    if (ctx && ctx.n && tinyDoc) shortenMenu(menu, ctx);
    decorateMenu(menu, ctx, x, y);
    const topPair = menu.querySelector(':scope > .bb-top-pair');
    if (topPair) menu.insertBefore(topPair, menu.firstChild);   // buttons sit above the title
    if (menu.id === 'bb-table-menu') liftGroup(menu, 'Structure');
    if (ctx && ctx.n && tinyDoc) attachMenuPreviews(menu, ctx);
    // Small × button, top-right, as a backup way to dismiss the menu — the
    // outside-click listener sometimes fails to fire (e.g. on focus loss).
    if (!menu.querySelector('.bb-ctx-close')) {
      const closeBtn = document.createElement('button');
      closeBtn.className = 'bb-ctx-close';
      closeBtn.type = 'button';
      closeBtn.setAttribute('aria-label', 'Close menu');
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', (e) => { e.stopPropagation(); closeAnyMenu(); });
      menu.appendChild(closeBtn);
    }

    // Compute the intended page coordinates.
    let px, py;
    if (absolute) {
      px = x; py = y;
    } else {
      const frameRect = tinyFrame ? tinyFrame.getBoundingClientRect() : { left: 0, top: 0 };
      px = frameRect.left + x;
      py = frameRect.top + y;
    }

    // Append off-screen first so we can measure its real size, then clamp it to
    // the viewport (flip up/left when it would overflow the bottom/right edge).
    menu.style.left = '-9999px';
    menu.style.top = '-9999px';
    document.body.appendChild(menu);

    const vw = window.innerWidth, vh = window.innerHeight;
    const rect = menu.getBoundingClientRect();
    const mw = rect.width, mh = rect.height;
    const pad = 8;

    // Horizontal: if it would run off the right, shift left so it fits.
    if (px + mw + pad > vw) px = Math.max(pad, vw - mw - pad);
    if (px < pad) px = pad;

    // Vertical: if it would run off the bottom, try placing it ABOVE the click
    // point; if that also doesn't fit, clamp to the top with a scrollable body.
    if (py + mh + pad > vh) {
      const above = py - mh;
      if (above >= pad) py = above;                 // flip up from the click
      else py = Math.max(pad, vh - mh - pad);       // clamp; menu has max-height + scroll
    }
    if (py < pad) py = pad;

    menu.style.left = px + 'px';
    menu.style.top = py + 'px';

    setTimeout(() => {
      document.addEventListener('click', closeAnyMenu, { once: true });
    }, 0);
    document.addEventListener('keydown', anyMenuEsc);
  }

  function anyMenuEsc(e) { if (e.key === 'Escape') closeAnyMenu(); }

  const BB_MENU_IDS = ['bb-row-menu', 'bb-insertrow-menu', 'bb-insertcomponent-menu', 'bb-wrap-menu', 'bb-image-menu',
    'bb-component-menu', 'bb-convert-menu', 'bb-table-menu', 'bb-icon-menu',
    'bb-pdf-menu', 'bb-youtube-menu', 'bb-link-menu', 'bb-pdf-embed-menu', 'bb-card-menu',
    'bb-animated-icon-menu', 'bb-iframe-menu', 'bb-wrapin-menu', 'bb-reveal-menu'];

  // Close all BB context menus. When invoked from a document click we receive the
  // event: if that click landed *inside* one of our menus (e.g. on a button that
  // opens a submenu), we do nothing and let that button's own handler run. Only
  // clicks outside every menu dismiss them. This removes the race where the click
  // that opens a submenu is the same click that would otherwise close it.
  function closeAnyMenu(e) {
    hideOutlines();
    if (e && e.target && e.target.closest) {
      const insideMenu = BB_MENU_IDS.some(id => {
        const m = document.getElementById(id);
        return m && m.contains(e.target);
      });
      if (insideMenu) {
        // Re-arm for the next outside click, since this listener was {once:true}.
        // Only bother if a menu is actually still present.
        const stillOpen = BB_MENU_IDS.some(id => document.getElementById(id));
        if (stillOpen) {
          setTimeout(() => document.addEventListener('click', closeAnyMenu, { once: true }), 0);
        }
        return;
      }
    }
    BB_MENU_IDS.forEach(id => {
      const m = document.getElementById(id);
      if (m) m.remove();
    });
    document.removeEventListener('keydown', anyMenuEsc);
  }

  // ─── CLICK AND REVEAL MENU ──────────────────────────────────────────────────
  // Alt+right-click a reveal button or its content. Converts that one reveal
  // (button text = heading, revealed content = body) to a single-item
  // accordion (no "Open All"). Row options stay reachable from here.
  function openRevealMenu(revealEl, tgt, x, y) {
    closeAnyMenu();
    const menu = document.createElement('div');
    menu.id = 'bb-reveal-menu';
    menu.className = 'bb-ctx-menu';
    menu.innerHTML = `<div class="bb-ctx-title">Click and Reveal</div>`;
    const conv = document.createElement('button');
    conv.textContent = '→ Convert to single accordion';
    conv.addEventListener('click', () => { revealToAccordion(revealEl); closeAnyMenu(); });
    menu.appendChild(conv);
    positionMenu(menu, x, y);
  }

  function revealToAccordion(revealEl) {
    const span = revealEl.querySelector('.reveal-button span[contenteditable="true"]') || revealEl.querySelector('.reveal-button');
    const heading = (span ? span.textContent : '').trim() || 'Heading';
    const collapse = revealEl.querySelector('.reveal-item .collapse') || revealEl.querySelector('.reveal-item');
    const inner = collapse && collapse.querySelector('[contenteditable="true"]');
    const bodyHTML = ((inner || collapse) ? (inner || collapse).innerHTML : '').trim() || '<p>Content </p>';
    const id = uid('accordion');
    const comp = `<div class="col-12"><div class="accordion" id="${id}">${TPL.accordionItem(id, 0, escapeHtml(heading), bodyHTML)}</div></div>`;

    // Replace the whole row only if this reveal is all it holds; otherwise
    // replace just the reveal so neighbouring content survives.
    const rowEl = revealEl.closest('.row.wysiwyg-mode');
    const media = 'img, iframe, table, .accordion, .card';
    const soleContent = rowEl
      && rowEl.querySelectorAll('.reveal-container').length === 1
      && rowEl.textContent.trim() === revealEl.textContent.trim()
      && rowEl.querySelectorAll(media).length === revealEl.querySelectorAll(media).length;
    const html = soleContent ? TPL.wrapRow(comp) : comp;

    const didWrite = tinyWrite(() => {
      const tmp = tinyDoc.createElement('div');
      tmp.innerHTML = html.trim();
      (soleContent ? rowEl : revealEl).replaceWith(tmp.firstElementChild);
    }, 'reveal -> single accordion', { ungated: true });

    if (didWrite) {
      toast('✓ Converted reveal to single accordion', 'success');
      scheduleAudit();
      refreshComponentList();
    } else {
      copyToClipboard(TPL.wrapRow(comp));
      toast('✓ Accordion copied as a row — paste it, then delete the reveal', 'warn');
    }
  }

  // ─── WRAP SELECTION ─────────────────────────────────────────────────────────
  // Alt+right-click selected text -> wrap it in a component (selection becomes
  // the body/content). Uses clone-from-live: if a matching component exists on
  // the page we clone it (guaranteeing an exact structural match) and drop the
  // selection text in; otherwise we fall back to the TPL templates. Alerts were
  // removed — only accordion + the three cards.

  // Find a live component on the page to clone, by detector type.
  function findLiveByType(typeNames) {
    const comps = detectComponents();
    for (const name of typeNames) {
      const hit = comps.find(c => c.type === name);
      if (hit) return hit;
    }
    return null;
  }

  // Build a wrapped accordion containing the selection as its single item's body.
  function buildWrapAccordion(text) {
    const live = findLiveByType(['Accordion']);
    if (live) {
      // clone the live accordion's ROW, keep just the first item, set its body
      const row = (live.el.closest('.row.wysiwyg-mode') || live.el).cloneNode(true);
      const acc = row.querySelector('.accordion');
      const items = acc.querySelectorAll('.accordion-item');
      // remove all but the first item
      items.forEach((it, i) => { if (i > 0) it.remove(); });
      // fresh ids on the whole accordion
      const newId = uid('accordion');
      const oldId = acc.id;
      acc.id = newId;
      if (oldId) {
        row.querySelectorAll(`[id^="${cssEsc(oldId)}"]`).forEach(n => { n.id = n.id.replace(oldId, newId); });
        row.querySelectorAll(`[data-bs-target="#${cssEsc(oldId)}-collapse-0"]`).forEach(n => n.setAttribute('data-bs-target', '#' + newId + '-collapse-0'));
        row.querySelectorAll(`[aria-controls^="${cssEsc(oldId)}"]`).forEach(n => n.setAttribute('aria-controls', n.getAttribute('aria-controls').replace(oldId, newId)));
        row.querySelectorAll(`[aria-labelledby^="${cssEsc(oldId)}"]`).forEach(n => n.setAttribute('aria-labelledby', n.getAttribute('aria-labelledby').replace(oldId, newId)));
      }
      const toggleBtn = row.querySelector('.accordion-toggle-button');
      if (toggleBtn) toggleBtn.setAttribute('data-accordion-id', newId);
      // set heading + body
      const span = acc.querySelector('.accordion-button span[contenteditable="true"]');
      if (span) span.textContent = 'Heading';
      const body = acc.querySelector('.accordion-body [contenteditable="true"]');
      if (body) body.innerHTML = `<p>${escapeHtml(text)}</p>`;
      return row.outerHTML;
    }
    // fallback to template
    const id = uid('accordion');
    const item = TPL.accordionItem(id, 0, 'Heading', `<p>${escapeHtml(text)}</p>`);
    return TPL.wrapRow(TPL.accordion(id, item));
  }

  function buildWrapCard(variant, text) {
    const live = findLiveByType(['Icon Card']); // any card row to clone structure
    // Prefer cloning a plain card of the same variant if present
    let cardEl = null;
    if (tinyDoc) cardEl = tinyDoc.querySelector('.card.card-' + variant + ':not(.card-with-icon)');
    if (cardEl) {
      const row = (cardEl.closest('.row.wysiwyg-mode') || cardEl).cloneNode(true);
      const body = row.querySelector('.card-body [contenteditable="true"]');
      if (body) {
        const title = body.querySelector('.card-title');
        const textP = body.querySelector('.card-text');
        if (title) title.textContent = 'Title';
        if (textP) textP.textContent = text;
        else body.innerHTML = `<h3 class="card-title">Title</h3><p class="card-text">${escapeHtml(text)}</p>`;
      }
      return row.outerHTML;
    }
    // fallback template
    return TPL.wrapRow(TPL.card(variant, escapeHtml(text)));
  }

  // ─── CARD OPTIONS MENU ──────────────────────────────────────────────────────
  // Alt+right-click a .card. Three independent features:
  //  • variant: card-white / card-primary / card-secondary / card-tertiary
  //  • card-with-icon: Bootstrap icon in a .icon-column beside card-body content
  //  • animated icon header: separate <animated-icons> element in a
  //    .icon-heading wrapper beside .card-title — unrelated to card-with-icon
  const CARD_VARIANTS = ['white', 'primary', 'secondary', 'tertiary'];
  const ANIMATED_ICON_TOKEN = '391cb841-334a-42ea-ae60-5955a80eb056'; // update once self-hosting replaces this

  function openCardMenu(cardEl, x, y, tgt) {
    closeAnyMenu();
    const current = CARD_VARIANTS.find(v => cardEl.classList.contains('card-' + v)) || null;
    const hasIcon = cardEl.classList.contains('card-with-icon');
    const menu = document.createElement('div');
    menu.id = 'bb-card-menu';
    menu.className = 'bb-ctx-menu';
    menu.innerHTML = `<div class="bb-ctx-title">Card</div><div class="bb-ctx-head">Card style</div>`;
    const add = (label, fn) => {
      const btn = document.createElement('button');
      btn.textContent = label;
      btn.addEventListener('click', () => { fn(); closeAnyMenu(); });
      menu.appendChild(btn);
    };
    menu.appendChild(buildChipRow(
      CARD_VARIANTS.map(v => ({ value: v, label: v.charAt(0).toUpperCase() + v.slice(1), bg: v })),
      current, v => cardSetVariant(cardEl, v), 'round'));
    appendQuickItems(menu, cardEl);
    appendInsertGroup(menu, cardEl, x, y);
    utilHead(menu, 'Icon and header', 'bb-ctx-sub');
    if (hasIcon) {
      const iconI = cardEl.querySelector('.icon-column i[class*="bi-"]');
      if (iconI) add('Change icon…', () => openIconModal(iconI));
    }
    add(hasIcon ? 'Remove icon header' : 'Add icon header', () => cardToggleIcon(cardEl));
    if (cardHasAnimatedIcon(cardEl)) {
      add('Remove animated icon', () => cardRemoveAnimatedIconHeader(cardEl));
    } else {
      add('Add animated icon in header…', () => cardAddAnimatedIconHeader(cardEl));
    }
    appendCopyGroup(menu, cardEl);

    positionMenu(menu, x, y);
  }

  function cardSetVariant(cardEl, variant) {
    const didWrite = tinyWrite(() => {
      CARD_VARIANTS.forEach(v => cardEl.classList.remove('card-' + v));
      cardEl.classList.add('card-' + variant);
      const iconColor = variant === 'white' ? 'var(--bs-tertiary-dark)' : 'white';
      const icon = cardEl.querySelector('.icon-column i, .icon-column span');
      if (icon) icon.style.color = iconColor;
    }, 'card set variant -> ' + variant, { ungated: true });
    finishImage(didWrite, 'Card set to ' + variant);
  }

  function cardToggleIcon(cardEl) {
    const hasIcon = cardEl.classList.contains('card-with-icon');
    const didWrite = tinyWrite(() => {
      const body = cardEl.querySelector('.card-body');
      if (!hasIcon) {
        const variant = CARD_VARIANTS.find(v => cardEl.classList.contains('card-' + v)) || 'white';
        const iconColor = variant === 'white' ? 'var(--bs-tertiary-dark)' : 'white';
        const inner = body.querySelector('[contenteditable="true"]');
        const innerHTML = inner ? inner.outerHTML : body.innerHTML;
        body.classList.add('d-flex');
        body.innerHTML = `<div class="icon-column"><i class="bi bi-star-fill" style="color: ${iconColor};" aria-hidden="true"></i></div><div class="content-column">${innerHTML}</div>`;
        cardEl.classList.add('card-with-icon');
      } else {
        const inner = body.querySelector('.content-column > [contenteditable="true"]');
        body.classList.remove('d-flex');
        body.innerHTML = inner ? inner.outerHTML : body.innerHTML;
        cardEl.classList.remove('card-with-icon');
      }
    }, 'toggle card icon header', { ungated: true });
    finishImage(didWrite, hasIcon ? 'Icon header removed' : 'Icon header added');
  }

  function cardHasAnimatedIcon(cardEl) {
    return !!cardEl.querySelector('.icon-heading animated-icons');
  }

  function cardAddAnimatedIconHeader(cardEl) {
    const name = window.prompt('Animated icon name (animatedicons.co):', 'star');
    if (name == null) return;
    const didWrite = tinyWrite(() => {
      const title = cardEl.querySelector('.card-title');
      if (!title || title.closest('.icon-heading')) return;
      const wrap = tinyDoc.createElement('div');
      wrap.className = 'icon-heading';
      const icon = tinyDoc.createElement('animated-icons');
      icon.setAttribute('loading', 'lazy');
      icon.setAttribute('trigger', 'auto');
      icon.setAttribute('src', `https://animatedicons.co/get-icon?name=${encodeURIComponent(name)}&style=minimalistic&token=${ANIMATED_ICON_TOKEN}`);
      title.classList.add('d-inline');
      title.parentNode.insertBefore(wrap, title);
      wrap.appendChild(icon);
      wrap.appendChild(title);
    }, 'add animated icon header', { ungated: true });
    finishImage(didWrite, 'Animated icon added');
  }

  function cardRemoveAnimatedIconHeader(cardEl) {
    const wrap = cardEl.querySelector('.icon-heading');
    if (wrap) removeAnimatedIconHeaderGeneric(wrap);
  }

  // ─── ANIMATED ICON: RIGHT-CLICK SWAP ────────────────────────────────────────
  // Works on any <animated-icons> element on the page, not just card headers.
  function animatedIconCurrentName(el) {
    const src = el.getAttribute('src') || '';
    try { return new URL(src).searchParams.get('name') || ''; } catch { return ''; }
  }

  function swapAnimatedIcon(el) {
    const cur = animatedIconCurrentName(el);
    const name = window.prompt('Animated icon name (animatedicons.co):', cur);
    if (name == null || !name.trim() || name.trim() === cur) return;
    const didWrite = tinyWrite(() => {
      const src = el.getAttribute('src') || '';
      try {
        const u = new URL(src);
        u.searchParams.set('name', name.trim());
        el.setAttribute('src', u.toString());
      } catch {
        el.setAttribute('src', `https://animatedicons.co/get-icon?name=${encodeURIComponent(name.trim())}&style=minimalistic&token=${ANIMATED_ICON_TOKEN}`);
      }
      el.removeAttribute('data-mce-src');
    }, 'swap animated icon', { ungated: true });
    finishImage(didWrite, 'Animated icon swapped to "' + name.trim() + '"');
  }

  function openAnimatedIconHeaderMenu(wrapEl, x, y) {
    closeAnyMenu();
    const menu = document.createElement('div');
    menu.id = 'bb-animated-icon-menu';
    menu.className = 'bb-ctx-menu';
    menu.innerHTML = `<div class="bb-ctx-title">Animated icon</div>`;
    const add = (label, fn) => {
      const btn = document.createElement('button');
      btn.textContent = label;
      btn.addEventListener('click', () => { fn(); closeAnyMenu(); });
      menu.appendChild(btn);
    };
    const iconEl = wrapEl.querySelector('animated-icons');
    add('✎ Swap icon…', () => { if (iconEl) swapAnimatedIcon(iconEl); });
    add('✕ Remove animated icon', () => removeAnimatedIconHeaderGeneric(wrapEl));
    positionMenu(menu, x, y);
  }

  function removeAnimatedIconHeaderGeneric(wrapEl) {
    const didWrite = tinyWrite(() => {
      const title = wrapEl.querySelector('.card-title')
        || wrapEl.querySelector('h1,h2,h3,h4,h5,h6')
        || [...wrapEl.children].find(c => c.tagName !== 'ANIMATED-ICONS');
      if (title) { title.classList.remove('d-inline'); wrapEl.parentNode.insertBefore(title, wrapEl); }
      wrapEl.remove();
    }, 'remove animated icon header', { ungated: true });
    finishImage(didWrite, 'Animated icon removed');
  }

  // ─── IMAGE OPTIONS MENU ─────────────────────────────────────────────────────
  // Alt+right-click an <img>. Detects whether it's bare, in a figure with a
  // caption, or decorative, and offers the relevant transforms:
  //  • bare image      -> wrap in a proper <figure> (with image-container +
  //                       figcaption), matching the block-builder structure
  //  • content <-> decorative: decorative removes caption, adds the 'decorative'
  //                       class on figure+img, sets alt="" ; content does reverse
  function imageState(imgEl) {
    const figure = imgEl.closest('figure');
    const hasFigure = !!figure;
    const hasCaption = !!(figure && figure.querySelector('figcaption'));
    const isDecorative = !!(figure && figure.classList.contains('decorative'))
                      || imgEl.classList.contains('decorative')
                      || (imgEl.getAttribute('alt') === '' && hasFigure && !hasCaption);
    return { figure, hasFigure, hasCaption, isDecorative };
  }

  function openImageMenu(imgEl, x, y) {
    closeAnyMenu();
    const st = imageState(imgEl);
    dbg('openImageMenu. state=', st);

    const menu = document.createElement('div');
    menu.id = 'bb-image-menu';
    menu.className = 'bb-ctx-menu';
    menu.innerHTML = `<div class="bb-ctx-title">Image</div>`;

    const add = (label, fn) => {
      const btn = document.createElement('button');
      btn.textContent = label;
      btn.addEventListener('click', () => { fn(); closeAnyMenu(); });
      menu.appendChild(btn);
    };

    if (!st.hasFigure) {
      add('Wrap in figure (+ caption)', () => imageToFigure(imgEl, false));
      add('Wrap in figure — decorative', () => imageToFigure(imgEl, true));
      add('Mark as decorative (no figure)', () => imageMarkDecorativeSimple(imgEl));
    } else if (st.isDecorative) {
      add('Make content image (+ caption)', () => imageSetDecorative(imgEl, false));
    } else {
      add('Make decorative (remove caption)', () => imageSetDecorative(imgEl, true));
      if (!st.hasCaption) add('Add caption', () => imageAddCaption(imgEl));
    }

    // Copyright: mark / clear an RCPI-made image (writes "RCPI" into the
    // licence line). Only for content images in a figure. Use only where RCPI
    // owns the image (staff-made, or assignment clause in place).
    if (st.figure && !st.isDecorative) {
      const sepC = document.createElement('div');
      sepC.className = 'bb-ctx-sub';
      sepC.textContent = 'Copyright';
      menu.appendChild(sepC);
      if (isRcpiMarked(st.figure)) add('Clear RCPI-made mark', () => imageSetRcpiMade(imgEl, false));
      else add('Mark as RCPI-made (RCPI)', () => imageSetRcpiMade(imgEl, true));
    }

    // Reverse image search (Google Lens by image URL) — only useful if the
    // image has a real, public http(s) src (not a data: URI or placeholder).
    const src = imgEl.getAttribute('src') || '';
    const sep = document.createElement('div');
    sep.className = 'bb-ctx-sub';
    sep.textContent = 'Search';
    menu.appendChild(sep);
    add('🔍 Reverse image search (Google Lens)', () => reverseImageSearch(src));
    add('🤖 Copy image + open Copilot (alt text)', () => copyImageToClipboardAndOpenCopilot(imgEl));

    // Accessibility: add a transcript accordion below (for complex/text images).
    const sepA = document.createElement('div');
    sepA.className = 'bb-ctx-sub';
    sepA.textContent = 'Accessibility';
    menu.appendChild(sepA);
    add('+ Transcript accordion below', () => addTranscriptBelow(imgEl));

    // Alt text controls.
    const sepAlt = document.createElement('div');
    sepAlt.className = 'bb-ctx-sub';
    sepAlt.textContent = 'Alt text';
    menu.appendChild(sepAlt);
    add('⌀ Set alt=""', () => setAltEmpty(imgEl));
    add('⌀ Set alt="See caption..."', () => setAltCaption(imgEl));
    add('⌀ Set alt="See accordion..."', () => setAltAccordion(imgEl));
    add('✎ Set alt text…', () => setAltText(imgEl));

    // Replace the image source via a prompt.
    const sepR = document.createElement('div');
    sepR.className = 'bb-ctx-sub';
    sepR.textContent = 'Source';
    menu.appendChild(sepR);
    add('🔗 Replace image URL…', () => replaceImageSrc(imgEl));

    appendComponentUtilityItems(menu, st.figure || imgEl, x, y);
    positionMenu(menu, x, y);
  }

  function setAltEmpty(imgEl) {
    const didWrite = tinyWrite(() => {
      imgEl.setAttribute('alt', '');
    }, 'set alt empty', { ungated: true });
    finishImage(didWrite, 'alt set to ""');
  }

    function setAltCaption(imgEl) {
    const didWrite = tinyWrite(() => {
      imgEl.setAttribute('alt', 'See caption below image');
    }, 'set alt caption', { ungated: true });
    finishImage(didWrite, 'alt set to "See caption below image"');
  }

    function setAltAccordion(imgEl) {
    const didWrite = tinyWrite(() => {
      imgEl.setAttribute('alt', 'See accordion below image');
    }, 'set alt accordion', { ungated: true });
    finishImage(didWrite, 'alt set to "See accordion below image"');
  }

  function setAltText(imgEl) {
    const cur = imgEl.getAttribute('alt') || '';
    const next = window.prompt('Alt text for this image:', cur === 'REQUIRED' ? '' : cur);
    if (next == null) return; // cancelled
    const didWrite = tinyWrite(() => {
      imgEl.setAttribute('alt', next);
    }, 'set alt text', { ungated: true });
    finishImage(didWrite, 'Alt text set');
  }

  function replaceImageSrc(imgEl) {
    const cur = imgEl.getAttribute('src') || '';
    const next = window.prompt('New image URL:', cur);
    if (next == null) return; // cancelled
    const url = next.trim();
    if (!url) return;
    const didWrite = tinyWrite(() => {
      imgEl.setAttribute('src', url);
      imgEl.removeAttribute('data-mce-src');
    }, 'replace image src', { ungated: true });
    finishImage(didWrite, 'Image URL replaced');
  }

  // Insert a transcript accordion immediately AFTER the image. Sets the image alt to "See accordion below image"
  function addTranscriptBelow(imgEl) {
  const didWrite = tinyWrite(() => {
    const id = uid('transcript');
    const item = TPL.accordionItem(id, 0, 'Image description', '<p>Describe the image / transcribe its text here.</p>');

    const figWrap = imgEl.closest('.figure-wrapper') || imgEl.closest('figure') || imgEl.parentElement;

    // If this image is the ONLY image inside a surrounding multi-column
    // layout (.image-column, .columns-2/-2-no-line/-3/-4), insert the
    // transcript full-width below the whole column block, wrapped in the
    // same .col-12 the block builder's own generator uses for this
    // component, rather than nested in a half/third column — nesting it
    // there skews that layout's vertical centering (see
    // .image-column .figure-wrapper in bootstrap.css). If the layout holds
    // more than one image (e.g. two images side by side, each with its own
    // transcript), fall through to the original in-place insertion so each
    // transcript stays paired with its own image instead of all landing at
    // the bottom.
    const colWrap = imgEl.closest('.image-column, .columns-2, .columns-2-no-line, .columns-3, .columns-4');
    const promote = colWrap && colWrap.querySelectorAll('img').length === 1;

    const accHTML = promote
      ? `<div class="col-12"><div class="accordion transcript" id="${id}">${item}</div></div>`
      : `<div class="accordion transcript" id="${id}">${item}</div>`;

    const tmp = tinyDoc.createElement('div');
    tmp.innerHTML = accHTML.trim();
    const accEl = tmp.firstElementChild;

    if (promote) {
      colWrap.parentNode.insertBefore(accEl, colWrap.nextSibling);
    } else {
      figWrap.parentNode.insertBefore(accEl, figWrap.nextSibling);
    }

    imgEl.setAttribute('alt', 'See accordion below image');
  }, 'add transcript accordion', { ungated: true });
  finishImage(didWrite, 'Transcript description added (alt set to empty)');
}

  // Open Google Lens reverse search for an image URL in a new tab. Google's
  // classic ?image_url= was removed, but Lens accepts uploadbyurl.
  function reverseImageSearch(src) {
    if (!src || /^data:/i.test(src)) {
      toast('Image has no public URL to search (data/placeholder image)', 'warn');
      return;
    }
    // Resolve relative URLs against the page origin so Lens gets an absolute URL.
    let abs = src;
    try { abs = new URL(src, (tinyFrame && tinyFrame.src) || location.href).href; } catch {}
    const lens = 'https://lens.google.com/uploadbyurl?url=' + encodeURIComponent(abs);
    window.open(lens, '_blank', 'noopener');
    dbg('reverse image search ->', abs);
  }

  // Fetch the image, put it on the clipboard as a real image (not HTML/URL),
  // then open the Copilot agent so the user can paste it in and ask for alt
  // text. Needs the image to be fetchable cross-origin (most CMS-hosted
  // images are); canvas re-encode also strips it to a plain PNG, which
  // clipboard image writes require (browsers won't accept image/jpeg here).
  async function copyImageToClipboardAndOpenCopilot(imgEl) {
    const src = imgEl.currentSrc || imgEl.getAttribute('src') || '';
    if (!src || /^data:/i.test(src)) {
      toast('Image has no fetchable URL to copy', 'warn');
      return;
    }
    let abs = src;
    try { abs = new URL(src, (tinyFrame && tinyFrame.src) || location.href).href; } catch {}

    try {
      const resp = await fetch(abs, { mode: 'cors' });
      if (!resp.ok) throw new Error('fetch failed: ' + resp.status);
      const srcBlob = await resp.blob();
      console.log('[BB] image fetch debug:', {
        url: abs,
        status: resp.status,
        contentType: resp.headers.get('content-type'),
        blobType: srcBlob.type,
        blobSize: srcBlob.size,
      });

      // createImageBitmap can't reliably decode SVG blobs (Chromium gap) —
      // load it through a real <img> element instead, which uses the
      // browser's normal SVG renderer.
      const objectUrl = URL.createObjectURL(srcBlob);
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('img decode failed'));
        el.src = objectUrl;
      });
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || 900;
      canvas.height = img.naturalHeight || 500;
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(objectUrl);
      const pngBlob = await new Promise(res => canvas.toBlob(res, 'image/png'));
      if (!pngBlob) throw new Error('canvas toBlob failed');

      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      toast('✓ Image copied — opening Copilot, paste it in', 'success');
      window.open(COPILOT_AGENT_URL, '_blank', 'noopener');
    } catch (err) {
      console.error('[BB] copyImageToClipboardAndOpenCopilot failed', err);
      toast('Could not copy image (likely blocked by CORS) — see console', 'error');
    }
  }

  // Wrap a bare <img> in the standard figure structure.
  function imageToFigure(imgEl, decorative) {
    const didWrite = tinyWrite(() => {
      const src = imgEl.getAttribute('src') || '';
      const fig = tinyDoc.createElement('div');
      const alt = decorative ? '' : (imgEl.getAttribute('alt') || 'REQUIRED');
      const decoClass = decorative ? ' decorative' : '';
      const figcap = decorative ? '' : `<figcaption contenteditable="false">${captionHTML('Caption ')}</figcaption>`;
      fig.innerHTML = `<figure class="wysiwyg-mode${decoClass}"><div class="image-container" style="position: relative;" contenteditable="false"><div contenteditable="true"><img src="${src}" alt="${alt}" class="img-fluid${decoClass}"></div></div>${figcap}</figure>`;
      const figure = fig.firstElementChild;
      // Replace the img (or its nearest editable wrapper) with the figure
      const wrapper = imgEl.closest('[contenteditable="true"]');
      const replaceTarget = (wrapper && wrapper.children.length === 1 && wrapper.firstElementChild === imgEl) ? wrapper : imgEl;
      replaceTarget.replaceWith(figure);
    }, 'image -> figure' + (decorative ? ' (decorative)' : ''), { ungated: true });
    finishImage(didWrite, decorative ? 'Wrapped as decorative figure' : 'Wrapped in figure');
  }

  // Mark a bare image (e.g. inside a carousel, not wrapped in <figure>) as
  // decorative directly — no figure/caption involved.
  function imageMarkDecorativeSimple(imgEl) {
    const didWrite = tinyWrite(() => {
      imgEl.classList.add('decorative');
      imgEl.setAttribute('alt', '');
    }, 'image mark decorative (no figure)', { ungated: true });
    finishImage(didWrite, 'Marked decorative');
  }

  // Toggle an existing figure between decorative and content.
  function imageSetDecorative(imgEl, decorative) {
    const didWrite = tinyWrite(() => {
      const figure = imgEl.closest('figure');
      if (!figure) return;
      if (decorative) {
        figure.classList.add('decorative');
        imgEl.classList.add('decorative');
        imgEl.setAttribute('alt', '');
        const cap = figure.querySelector('figcaption');
        if (cap) cap.remove();
      } else {
        figure.classList.remove('decorative');
        imgEl.classList.remove('decorative');
        if (!imgEl.getAttribute('alt')) imgEl.setAttribute('alt', 'REQUIRED');
        if (!figure.querySelector('figcaption')) {
          const cap = tinyDoc.createElement('figcaption');
          cap.setAttribute('contenteditable', 'false');
          cap.innerHTML = captionHTML('Caption ');
          figure.appendChild(cap);
        }
      }
    }, 'image decorative=' + decorative, { ungated: true });
    finishImage(didWrite, decorative ? 'Now decorative' : 'Now a content image');
  }

  function imageAddCaption(imgEl) {
    const didWrite = tinyWrite(() => {
      const figure = imgEl.closest('figure');
      if (!figure || figure.querySelector('figcaption')) return;
      const cap = tinyDoc.createElement('figcaption');
      cap.setAttribute('contenteditable', 'false');
      cap.innerHTML = captionHTML('Caption ');
      figure.appendChild(cap);
    }, 'image add caption', { ungated: true });
    finishImage(didWrite, 'Caption added');
  }

  // RCPI-made marker. The licence line text "RCPI" (older pages: "Image: RCPI") is what learners and
  // the Audit Toolkit read; data-origin="rcpi" on the figure is a backup flag
  // (TinyMCE may strip it, which is harmless).
  function isRcpiMarked(figure) {
    if (!figure) return false;
    const cap = figure.querySelector('figcaption');
    const lic = cap && cap.querySelector('.image-license');
    const t = ((lic ? lic.textContent : (cap ? cap.textContent : '')) || '').replace(/\s+/g, ' ').trim();
    return /^(?:image:\s*)?rcpi\.?$/i.test(t) || /\bimage:\s*rcpi\b/i.test(t);
  }

  function imageSetRcpiMade(imgEl, mark) {
    if (mark) {
      // Guard: do not silently overwrite a real attribution line.
      const fig0 = imgEl.closest('figure');
      const lic0 = fig0 && fig0.querySelector('figcaption .image-license');
      const cur = ((lic0 && lic0.textContent) || '').replace(/\s+/g, ' ').trim();
      if (cur && !/^licen[cs]e\s*\/\s*attribution$/i.test(cur) && !isRcpiMarked(fig0)
          && !window.confirm('Replace the existing licence line:\n\n"' + cur.slice(0, 120) + '"\n\nwith "RCPI"? Only do this if RCPI owns the image (staff-made, or an assignment clause is in place).')) return;
    }
    const didWrite = tinyWrite(() => {
      const figure = imgEl.closest('figure');
      if (!figure) return;
      let cap = figure.querySelector('figcaption');
      if (!cap) {
        cap = tinyDoc.createElement('figcaption');
        cap.setAttribute('contenteditable', 'false');
        cap.innerHTML = captionHTML('Caption ');
        figure.appendChild(cap);
      }
      let lic = cap.querySelector('.image-license');
      if (!lic) {
        // Column-layout figures have a caption but no licence line: add one.
        let host = cap.querySelector('span[contenteditable="true"]');
        if (!host) {
          host = tinyDoc.createElement('span');
          host.setAttribute('contenteditable', 'true');
          cap.appendChild(host);
        }
        lic = tinyDoc.createElement('span');
        lic.className = 'image-license';
        host.appendChild(lic);
      }
      if (mark) {
        lic.textContent = 'RCPI';
        figure.setAttribute('data-origin', 'rcpi');
      } else {
        lic.textContent = 'License / attribution ';
        figure.removeAttribute('data-origin');
      }
    }, 'image rcpi-made=' + mark, { ungated: true });
    finishImage(didWrite, mark ? 'Marked as RCPI-made' : 'RCPI-made mark cleared');
  }

  function finishImage(didWrite, okMsg) {
    if (didWrite) { toast('✓ ' + okMsg, 'success'); scheduleAudit(); }
    else toast('Editor API unavailable for image edit', 'warn');
  }

  function openWrapMenu(sel, selText, x, y) {
    closeAnyMenu();
    let savedRange = null;
    try { savedRange = sel.getRangeAt(0).cloneRange(); } catch (err) { dbg('no range', err); }

    const menu = document.createElement('div');
    menu.id = 'bb-wrap-menu';
    menu.className = 'bb-ctx-menu';
    const preview = selText.length > 28 ? selText.slice(0, 28) + '…' : selText;
    menu.innerHTML = `<div class="bb-ctx-title">Wrap “${escapeHtml(preview)}” in…</div>`;

    const opts = [
      { act: 'accordion',     label: 'Accordion (text = body)' },
      { act: 'card-white',    label: 'Card — white' },
      { act: 'card-primary',  label: 'Card — primary' },
      { act: 'card-secondary',label: 'Card — secondary' },
      { act: 'card-icon',     label: 'Card — with icon' },
    ];
    opts.forEach(o => {
      const btn = document.createElement('button');
      btn.textContent = o.label;
      btn.addEventListener('click', () => { doWrap(o.act, selText, savedRange); closeAnyMenu(); });
      menu.appendChild(btn);
    });

    // Two-column conversions (text becomes one column). Same selection, same
    // menu — no need for a separate paragraph menu.
    const sub = document.createElement('div');
    sub.className = 'bb-ctx-sub';
    sub.textContent = 'Two columns';
    menu.appendChild(sub);
    const colOpts = [
      { act: 'image-text', label: '↹ image + text' },
      { act: 'text-image', label: '↹ text + image' },
      { act: 'icon-text',  label: '↹ icon + text' },
      { act: 'text-icon',  label: '↹ text + icon' },
    ];
    colOpts.forEach(o => {
      const btn = document.createElement('button');
      btn.textContent = o.label;
      btn.addEventListener('click', () => { doWrap(o.act, selText, savedRange); closeAnyMenu(); });
      menu.appendChild(btn);
    });

    // Image search for the selected phrase.
    const sub2 = document.createElement('div');
    sub2.className = 'bb-ctx-sub';
    sub2.textContent = 'Image search';
    menu.appendChild(sub2);
    const searchBtns = [
      { label: '🔍 Google Images (new tab)', fn: () => googleImageSearch(selText) },
      { label: '🎨 Envato Elements photos (new tab)', fn: () => envatoSearch(selText) },
      { label: '🖼 Block-builder picker', fn: () => builderImageSearch(selText) },
    ];
    searchBtns.forEach(o => {
      const btn = document.createElement('button');
      btn.textContent = o.label;
      btn.addEventListener('click', () => { o.fn(); closeAnyMenu(); });
      menu.appendChild(btn);
    });

    positionMenu(menu, x, y);
  }

  // Open an Envato Elements search for the selected phrase in a new tab, using
  // the real search endpoint (search?itemType=photos&term=<query>). Defaults to
  // photos; from the results page you can switch itemType to graphics/3d.
  function envatoSearch(query) {
    const q = (query || '').trim();
    if (!q) { toast('No text selected', 'warn'); return; }
    const searchUrl = 'https://app.envato.com/search?itemType=photos&term=' + encodeURIComponent(q);
    window.open(searchUrl, '_blank', 'noopener');
    dbg('envato search ->', q);
  }

  // Open a Google Images search for a text phrase in a new tab.
  function googleImageSearch(query) {
    const q = (query || '').trim();
    if (!q) { toast('No text selected', 'warn'); return; }
    const url = 'https://www.google.com/search?tbm=isch&q=' + encodeURIComponent(q);
    window.open(url, '_blank', 'noopener');
    dbg('google image search ->', q);
  }

  // Ask the block-builder (loaded in another frame/window) to open its image
  // picker pre-filled with the query. The builder side must listen for this
  // message and call its searchAllApis(query) + open the offcanvas. We post to
  // every plausible target: the opener, the parent, and any iframes we can see.
  function builderImageSearch(query) {
    const q = (query || '').trim();
    if (!q) { toast('No text selected', 'warn'); return; }
    const msg = { type: 'bb-image-search', query: q };

    // Prefer the builder iframe specifically (matched by its URL). This is more
    // reliable than spraying every frame, and lets us warn if the pane is shut.
    let builderFrame = null;
    try {
      builderFrame = [...document.querySelectorAll('iframe')]
        .find(f => /Block-Builder/i.test(f.src || ''));
    } catch {}

    let delivered = 0;
    if (builderFrame && builderFrame.contentWindow) {
      try { builderFrame.contentWindow.postMessage(msg, '*'); delivered++; } catch {}
    }
    // Fallbacks: opener, parent, and any other frames (harmless — non-builder
    // frames simply won't have a matching listener).
    try { if (window.opener) { window.opener.postMessage(msg, '*'); delivered++; } } catch {}
    try { if (window.parent && window.parent !== window) { window.parent.postMessage(msg, '*'); delivered++; } } catch {}
    if (!builderFrame) {
      try {
        document.querySelectorAll('iframe').forEach(f => {
          try { f.contentWindow && f.contentWindow.postMessage(msg, '*'); delivered++; } catch {}
        });
      } catch {}
    }

    dbg('builderImageSearch: builderFrame=', !!builderFrame, 'delivered=', delivered, 'q=', q);

    if (!delivered) {
      toast('Could not reach the block-builder picker — open the pane first', 'warn');
      return;
    }

    // Wait for the builder to acknowledge (the listener in utils.js posts back
    // {type:'bb-image-search-ack', query, ok}). Show an accurate toast based on
    // the real result; fall back to a "sent" message if no ack arrives shortly
    // (e.g. an older builder without the listener).
    let acked = false;
    const onAck = (e) => {
      const d = e.data;
      if (!d || d.type !== 'bb-image-search-ack' || d.query !== q) return;
      acked = true;
      window.removeEventListener('message', onAck);
      clearTimeout(ackTimer);
      if (d.ok) toast(`✓ Searching “${q}” in the block builder`, 'success');
      else toast(`Builder received “${q}” but couldn't run the search`, 'warn');
    };
    window.addEventListener('message', onAck);
    const ackTimer = setTimeout(() => {
      if (acked) return;
      window.removeEventListener('message', onAck);
      // No ack — message was posted but nothing replied.
      toast(`Sent “${q}” — if nothing happened, open the Block Builder pane`, 'warn');
    }, 1500);
  }

  function doWrap(act, selText, savedRange) {
    let row;
    if (act === 'accordion') row = buildWrapAccordion(selText);
    else if (act === 'card-white') row = buildWrapCard('white', selText);
    else if (act === 'card-primary') row = buildWrapCard('primary', selText);
    else if (act === 'card-secondary') row = buildWrapCard('secondary', selText);
    else if (act === 'card-icon') row = TPL.wrapRow(TPL.iconCard(escapeHtml(selText)));
    else if (act === 'image-text') row = TPL.wrapRow(TPL.colImageText(escapeHtml(selText)));
    else if (act === 'text-image') row = TPL.wrapRow(TPL.colTextImage(escapeHtml(selText)));
    else if (act === 'icon-text')  row = TPL.wrapRow(TPL.colIconText(escapeHtml(selText)));
    else if (act === 'text-icon')  row = TPL.wrapRow(TPL.colTextIcon(escapeHtml(selText)));

    const didWrite = tinyWrite((ed) => {
      if (savedRange) {
        const s = tinyWin.getSelection();
        s.removeAllRanges();
        s.addRange(savedRange);
        // Replace the selection's enclosing row if it's a simple text row,
        // else replace just the selected range.
        const startEl = savedRange.startContainer.nodeType === 1
          ? savedRange.startContainer
          : savedRange.startContainer.parentElement;
        const host = startEl && startEl.closest('.row.wysiwyg-mode');
        const hostSimple = host && !host.querySelector('.accordion, .card, .image-column, .horizontal-tabs, .vertical-tabs-wrapper, .flip-cards, table');
        const tmp = tinyDoc.createElement('div');
        tmp.innerHTML = row.trim();
        const node = tmp.firstElementChild;
        if (hostSimple) {
          host.replaceWith(node);
        } else {
          savedRange.deleteContents();
          savedRange.insertNode(node);
        }
      } else {
        ed.insertContent(row);
      }
    }, 'wrap selection -> ' + act, { ungated: true });

    if (didWrite) {
      toast(`✓ Wrapped selection in ${act}`, 'success');
      scheduleAudit();
      return;
    }
    copyToClipboard(row);
    toast(`✓ ${act} (with your text) copied — paste over the selected text`, 'warn');
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
  }

  // ─── CLIPBOARD HISTORY ──────────────────────────────────────────────────────
  function loadHistory() {
    try {
      clipHistory = JSON.parse(GM_getValue('bb-clip-history', '[]'));
    } catch {
      clipHistory = [];
    }
  }

  function saveHistory() {
    GM_setValue('bb-clip-history', JSON.stringify(clipHistory));
  }

  function pushHistory(label, html) {
    loadHistory();
    // Remove existing entry with same label to avoid duplicates
    clipHistory = clipHistory.filter(i => i.label !== label);
    clipHistory.unshift({ label, html, ts: Date.now() });
    if (clipHistory.length > HISTORY_MAX) clipHistory = clipHistory.slice(0, HISTORY_MAX);
    saveHistory();
    // Update badge / list if history tab open
    if (activeTab() === 'add') refreshHistoryList();
  }

  // Listen for postMessage from block builder
  window.addEventListener('message', e => {
    if (!e.data || e.data.type !== 'bb-copy') return;
    const { label, html } = e.data;
    if (label && html) pushHistory(label, html);
  });

  // ─── MUTATION OBSERVER on TinyMCE ─────────────────────────────────────────
  function attachMutationObserver() {
    syncTinyRefs();
    if (!tinyDoc) return;
    const obs = new MutationObserver(() => {
      scheduleAudit();
      // Refresh component list if open
      if (activeTab() === 'tools') refreshComponentList();
      if (activeTab() === 'edit') refreshEditPanel();
    });
    obs.observe(tinyDoc.body, { childList: true, subtree: true, characterData: true });
  }

  // ─── DRAG ──────────────────────────────────────────────────────────────────
  function makeDraggable(el, handle) {
    let ox = 0, oy = 0, mx = 0, my = 0;
    handle.style.cursor = 'move';
    handle.addEventListener('mousedown', e => {
      e.preventDefault();
      ox = el.offsetLeft; oy = el.offsetTop;
      mx = e.clientX;     my = e.clientY;
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
    function onMove(e) {
      el.style.left = (ox + e.clientX - mx) + 'px';
      el.style.top  = (oy + e.clientY - my) + 'px';
      el.style.right = 'auto'; el.style.bottom = 'auto';
    }
    function onUp() {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    }
  }

  // ─── STYLES ────────────────────────────────────────────────────────────────
  function injectPanelStyles() {
    if (document.getElementById('bb-toolkit-styles')) return;
    const s = document.createElement('style');
    s.id = 'bb-toolkit-styles';
    s.textContent = `
      #bb-toolkit-panel {
        position: fixed;
        top: 0; left: 0; bottom: 0;
        width: 360px;
        background: #fff;
        border-right: 1px solid #cdd5dc;
        box-shadow: 4px 0 24px rgba(0,0,0,.18);
        z-index: 1900000;
        font-family: "Lato", sans-serif;
        font-size: 14px;
        color: #202122;
        display: flex;
        flex-direction: column;
      }
      .bb-fr-input { width: 100%; box-sizing: border-box; padding: 5px 7px; border: 1px solid #cdd5dc; border-radius: 4px; font-size: 13px; }
      .bb-rule-form { display: flex; flex-direction: column; gap: 6px; font-size: 12px; color: #4a5560; }
      .bb-rule-form label { display: flex; flex-direction: column; gap: 2px; }
      .bb-rule-form label.bb-rule-inline { flex-direction: row; align-items: center; gap: 6px; }
      .bb-rule { display: flex; align-items: center; gap: 6px; padding: 6px 4px; border-bottom: 1px solid #eceff1; }
      .bb-rule-off .bb-rule-main { opacity: .5; }
      .bb-rule-main { flex: 1; min-width: 0; }
      .bb-rule-name { font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
      .bb-rule-sum { font-size: 11px; color: #6e7477; overflow-wrap: anywhere; font-family: monospace; }
      .bb-rule-badge { flex: 0 0 auto; min-width: 20px; text-align: center; font-size: 11px; border-radius: 10px; padding: 1px 6px; background: #eceff1; color: #6e7477; }
      .bb-rule-hit { background: #d1e7dd; color: #0f5132; font-weight: 700; }
      .bb-rule-bad { background: #f8d7da; color: #842029; font-weight: 700; }
      .bb-rule-btns { display: flex; flex: 0 0 auto; gap: 2px; }
      .bb-rule-btns button { border: 1px solid #cdd5dc; background: #fff; border-radius: 3px; cursor: pointer; font-size: 12px; padding: 0 5px; line-height: 20px; }
      .bb-rule-btns button:disabled { opacity: .3; cursor: default; }
      #bb-tk-resize {
        position: absolute;
        top: 0; right: -3px; bottom: 0;
        width: 6px;
        cursor: ew-resize;
        z-index: 2;
      }
      #bb-tk-resize:hover { background: rgba(0,45,114,.25); }
      #bb-tk-minbar {
        position: fixed;
        top: 0; left: 0; bottom: 0;
        width: 52px;
        background: #002d72;
        color: #fff;
        z-index: 1900000;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        box-shadow: 2px 0 12px rgba(0,0,0,.2);
      }
      #bb-tk-minbar:hover { background: #0040a0; }
      #bb-tk-minbar span {
        writing-mode: vertical-rl;
        transform: rotate(180deg);
        font-weight: 700;
        font-size: 13px;
        letter-spacing: .04em;
      }
      #bb-tk-header {
        display: flex; align-items: center; gap: 6px;
        padding: 11px 12px;
        background: #002d72;
        color: #fff;
        user-select: none;
        flex: 0 0 auto;
      }
      #bb-tk-title { font-weight: 700; flex: 1; font-size: 15px; }
      #bb-tk-min {
        background: none; border: none; color: #fff;
        font-size: 18px; cursor: pointer; padding: 0 4px; line-height: 1;
      }
      #bb-tk-min:hover { opacity: .8; }
      #bb-tk-settings {
        background: none; border: none; color: #fff;
        font-size: 15px; cursor: pointer; padding: 0 4px; line-height: 1;
      }
      #bb-tk-settings:hover { opacity: .8; }
      #bb-tk-body { flex: 1; min-height: 0; display: flex; flex-direction: column; }
      #bb-tk-tabs {
        display: flex; border-bottom: 1px solid #dee2e6;
        background: #f8f9fa;
      }
      .bb-tab {
        flex: 1; padding: 8px 4px; border: none;
        background: none; cursor: pointer; font-size: 13px;
        color: #6e7477; border-bottom: 2px solid transparent;
      }
      .bb-tab.active { color: #002d72; border-bottom-color: #002d72; font-weight: 700; }
      #bb-tk-panels { overflow-y: auto; flex: 1; }
      .bb-tabpanel { display: none; padding: 8px 10px; }
      .bb-tabpanel.active { display: block; }
      .bb-hint { font-size: 13px; color: #6e7477; margin: 0 0 6px; line-height: 1.5; }
      #bb-tk-footer {
        display: flex; gap: 12px; align-items: center;
        padding: 6px 10px; border-top: 1px solid #e9eef3; background: #f8fafc;
        border-radius: 0 0 8px 8px;
      }
      .bb-toggle {
        display: flex; align-items: center; gap: 4px;
        font-size: 11px; color: #41494f; cursor: pointer; user-select: none;
      }
      .bb-toggle input { margin: 0; cursor: pointer; }
      .bb-comp-row {
        display: flex; align-items: center; justify-content: space-between;
        padding: 4px 2px; border-bottom: 1px solid #f1f5fb;
      }
      /* rows whose containing .row holds more than this one component */
      .bb-comp-row-multi { background: #fff8e1; border-left: 3px solid #f0b400; padding-left: 5px; }
      .bb-multi-flag { color: #b8860b; font-weight: 700; cursor: help; }
      .bb-comp-label { flex: 1; font-size: 14px; }
      .bb-comp-actions { display: flex; gap: 4px; align-items: center; }
      .bb-btn.bb-move { font-weight: 700; }
      .bb-btn.bb-move:disabled { opacity: .3; cursor: default; }
      /* word count + tools + snapshots + snippet divider */
      .bb-wordcount { font-size: 12px; color: #4b5563; background: #f3f6fb; border-radius: 5px; padding: 5px 8px; margin: 0 0 8px; }
      .bb-tk-toolrow { display: flex; gap: 6px; margin: 0 0 10px; }
      .bb-tk-toolrow .bb-btn { flex: 1; text-align: center; }
      .bb-snap-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 0; border-bottom: 1px solid #f1f5fb; font-size: 13px; }
      .bb-snip-divider { font-weight: 700; color: #002d72; margin: 14px 0 4px; padding-top: 10px; border-top: 1px solid #e5e9f0; }
      .bb-btn {
        padding: 6px 12px; border-radius: 4px; border: 1px solid;
        cursor: pointer; font-size: 14px; white-space: nowrap;
      }
      .bb-btn-plus  { background: #002d72; color: #fff; border-color: #002d72; }
      .bb-btn-fix   { background: #b3541e; color: #fff; border-color: #b3541e; font-size: 15px; font-weight: 600; padding: 10px 12px; }
      .bb-btn-goto  { background: #fff; color: #6e7477; border-color: #cdd5dc; }
      .bb-btn-img   { background: #6f42c1; color: #fff; border-color: #6f42c1; }
      .bb-audit-row {
        display: flex; align-items: flex-start; gap: 6px;
        padding: 4px 2px; border-bottom: 1px solid #f1f5fb;
        font-size: 12px;
      }
      .bb-audit-error .bb-audit-icon { color: #dc3545; font-weight: 700; }
      .bb-audit-warn  .bb-audit-icon { color: #fd7e14; font-weight: 700; }
      .bb-audit-info  .bb-audit-icon { color: #006e62; font-weight: 700; }
      .bb-audit-msg { flex: 1; min-width: 0; overflow-wrap: anywhere; }
      .bb-audit-note { display: block; color: #5c6670; font-size: 11px; }
      .bb-audit-row[role="button"] { cursor: pointer; }
      .bb-audit-row[role="button"]:hover { background: #f1f5fb; }
      .bb-badge {
        display: inline-block; border-radius: 10px; padding: 1px 6px;
        font-size: 11px; font-weight: 700; line-height: 1.4;
      }
      .bb-badge-error { background: #dc3545; color: #fff; }
      .bb-badge-warn  { background: #fd7e14; color: #fff; }

      /* Shared right-click context menus (columns, rows, wrap, gap insert) */
      #bb-col-menu, .bb-ctx-menu {
        position: fixed; z-index: 2000001;
        background: #fff; border: 1px solid #cdd5dc; border-radius: 6px;
        box-shadow: 0 4px 16px rgba(0,0,0,.18);
        padding: 4px; min-width: 230px; max-height: 85vh; overflow-y: auto;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      #bb-col-menu .bb-col-menu-title, .bb-ctx-menu .bb-ctx-title {
        font-size: 12px; color: #6e7477; padding: 5px 24px 7px 9px; font-weight: 600;
      }
      .bb-ctx-menu button.bb-ctx-close {
        position: absolute; top: 4px; right: 4px;
        width: 20px; height: 20px; min-width: 0; padding: 0;
        display: flex; align-items: center; justify-content: center;
        font-size: 16px; line-height: 1; font-weight: 400;
        color: #6e7477; background: transparent; border-radius: 4px; z-index: 1;
      }
      .bb-ctx-menu button.bb-ctx-close:hover { background: #eef1f3; color: #1c2024; }
      #bb-col-menu button, .bb-ctx-menu button {
        display: flex; align-items: center; gap: 8px; width: 100%; text-align: left;
        background: none; border: none; border-radius: 4px;
        padding: 8px 10px; font-size: 14px; cursor: pointer; color: #1c2024;
      }
      #bb-col-menu button:hover, .bb-ctx-menu button:hover { background: #002d72; color: #fff; }

      /* Colour swatches in row / gap / wrap menus */
      .bb-swatch {
        display: inline-block; width: 14px; height: 14px; border-radius: 3px;
        border: 1px solid rgba(0,0,0,.2); flex: 0 0 auto;
      }
      .bb-swatch-none      { background: repeating-linear-gradient(45deg,#fff,#fff 3px,#eee 3px,#eee 6px); }
      .bb-swatch-primary   { background: var(--bs-primary, #002d72); }
      .bb-swatch-secondary { background: var(--bs-secondary, #6f42c1); }
      .bb-swatch-tertiary  { background: var(--bs-tertiary, #c9a227); }
      .bb-swatch-navy      { background: #002d72; }
      .bb-swatch-gold      { background: #c9a227; }
      .bb-swatch-green     { background: #198754; }
      .bb-swatch-forest    { background: #1b4332; }
      .bb-swatch-purple    { background: #6f42c1; }
      .bb-swatch-lavender  { background: #b9a7e0; }
      .bb-swatch-lightblue { background: #9ec5fe; }
      .bb-swatch-red       { background: #dc3545; }
      .bb-swatch-yellow    { background: #ffc107; }

      /* Menu design: breadcrumb, chips, icons, groups, danger zone */
      .bb-ctx-menu { min-width: 300px; padding: 6px; border-radius: 10px; box-shadow: 0 8px 28px rgba(16,24,40,.2); }
      .bb-ctx-menu button { gap: 10px; padding: 7px 10px; border-radius: 6px; }
      .bb-ctx-menu .bb-ico { flex: 0 0 18px; width: 18px; height: 18px; color: #002d72; display: inline-flex; align-items: center; justify-content: center; }
      .bb-ctx-menu .bb-ico-empty { color: transparent; }
      .bb-ctx-menu button:hover .bb-ico { color: #fff; }
      .bb-ctx-menu button.bb-danger { background: #fdecea; color: #b42318; }
      .bb-ctx-menu button.bb-danger .bb-ico { color: #b42318; }
      .bb-ctx-menu button.bb-danger:hover .bb-ico { color: #fff; }
      .bb-ctx-menu .bb-ctx-div { height: 1px; background: #e3e8ec; margin: 6px 4px; }
      .bb-ctx-menu .bb-ctx-sub, .bb-ctx-menu .bb-ctx-head, .bb-ctx-menu .bb-ctx-parents-head {
        font-size: 11.5px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: #002d72; padding: 10px 10px 4px;
      }
      .bb-ctx-menu .bb-ctx-parents-head { border-top: 1px solid #cdd5dc; margin-top: 8px; padding-top: 12px; }
      .bb-ctx-menu .bb-hint-r { margin-left: auto; font-size: 12px; color: #5b6469; }
      .bb-ctx-menu button:hover .bb-hint-r { color: #fff; }
      .bb-ctx-menu .bb-fly-head, .bb-ctx-menu .bb-level-toggle { justify-content: flex-start; }
      .bb-ctx-menu .bb-fly-label, .bb-ctx-menu .bb-level-label { flex: 1; }
      .bb-ctx-menu .bb-fly-arrow { margin-left: auto; opacity: .6; display: inline-flex; }
      .bb-ctx-menu .bb-fly-head:hover .bb-fly-arrow { opacity: 1; }
      .bb-ctx-menu .bb-level-toggle { font-weight: 600; }
      .bb-ctx-menu .bb-ctx-level.is-open > .bb-level-toggle { background: #f1f4f6; }
      .bb-ctx-menu .bb-ctx-level.is-open > .bb-level-toggle:hover { background: #002d72; }
      .bb-ctx-menu .bb-ctx-level.is-open > .bb-level-toggle .bb-level-arrow { transform: rotate(90deg); }
      .bb-ctx-menu .bb-ctx-level-body { margin: 4px 0 6px 14px; padding-left: 8px; border-left: 2px solid #d9e2ec; }
      .bb-ctx-menu .bb-fly-panel {
        display: none; position: fixed; z-index: 2000002;
        min-width: 260px; max-width: 360px; max-height: calc(100vh - 16px); overflow-y: auto;
        background: #fff; border: 1px solid #cdd5dc; border-radius: 10px;
        box-shadow: 0 8px 28px rgba(16,24,40,.22); padding: 6px;
      }
      .bb-ctx-menu .bb-chip-row { display: flex; flex-wrap: wrap; gap: 8px; padding: 4px 10px 8px; }
      .bb-ctx-menu .bb-chip-sq { gap: 4px; }
      .bb-ctx-menu button.bb-chip { width: 30px; height: 30px; min-width: 0; padding: 0; border-radius: 50%; border: 1px solid rgba(0,0,0,.25); flex: 0 0 auto; }
      .bb-ctx-menu .bb-chip-sq button.bb-chip { width: 19px; height: 19px; border-radius: 4px; }
      .bb-ctx-menu button.bb-chip.is-current { border: 2px solid #002d72; box-shadow: 0 0 0 2px #fff inset; }
      .bb-ctx-menu button.bb-chip:hover { outline: 2px solid #002d72; outline-offset: 1px; }
      .bb-ctx-menu .bb-crumbs { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; padding: 6px 28px 10px 6px; border-bottom: 1px solid #e3e8ec; margin-bottom: 6px; }
      .bb-ctx-menu button.bb-crumb { width: auto; padding: 3px 9px; border-radius: 12px; background: #f1f4f6; color: #5b6469; font-size: 12.5px; }
      .bb-ctx-menu button.bb-crumb:hover { background: #002d72; color: #fff; }
      .bb-ctx-menu button.bb-crumb.is-current { background: #002d72; color: #fff; font-weight: 700; cursor: default; }
      .bb-ctx-menu .bb-crumb-sep { color: #6e7477; display: inline-flex; }

      /* Table menu specifics */
      .bb-table-menu { min-width: 248px; }
      .bb-ctx-sub {
        font-size: 10px; text-transform: uppercase; letter-spacing: .04em;
        color: #8a9196; padding: 8px 8px 3px; font-weight: 700;
      }
      .bb-swatch-grid {
        display: grid; grid-template-columns: repeat(6, 1fr); gap: 4px;
        padding: 2px 8px 6px;
      }
      .bb-swatch-btn {
        width: 100%; aspect-ratio: 1; border: 1px solid rgba(0,0,0,.2);
        border-radius: 4px; cursor: pointer; padding: 0; font-size: 12px;
        color: #6e7477; background: #fff; line-height: 1;
      }
      .bb-swatch-btn:hover { outline: 2px solid #002d72; outline-offset: 1px; }
      .bb-swatch-clear {
        background: repeating-linear-gradient(45deg,#fff,#fff 3px,#eee 3px,#eee 6px);
      }
      .bb-hex-row {
        display: flex; align-items: center; gap: 6px; padding: 2px 8px 8px;
        font-size: 12px; color: #41494f;
      }
      .bb-hex-row .bb-hex {
        width: 34px; height: 24px; padding: 0; border: 1px solid #cdd5dc;
        border-radius: 4px; cursor: pointer; background: none;
      }
      .bb-hex-row .bb-hex-apply {
        flex: 1; padding: 5px 6px !important; font-size: 12px;
        border: 1px solid #cdd5dc !important; border-radius: 4px;
        background: #f8fafc !important; color: #1c2024 !important; cursor: pointer;
      }
      .bb-hex-row .bb-hex-apply:hover { background: #002d72 !important; color: #fff !important; }
      .bb-ctx-menu button.bb-danger:hover { background: #dc3545; color: #fff; }

      /* Fix-report modal */
      #bb-modal {
        position: fixed; inset: 0; z-index: 2100000;
        background: rgba(0,0,0,.35); display: flex; align-items: center; justify-content: center;
        font-family: "Lato", sans-serif;
      }
      #bb-modal .bb-modal-card {
        background: #fff; border-radius: 10px; width: min(560px, 92vw);
        max-height: 80vh; overflow: hidden; display: flex; flex-direction: column;
        box-shadow: 0 10px 40px rgba(0,0,0,.3);
      }
      #bb-modal .bb-modal-head {
        background: #002d72; color: #fff; padding: 12px 16px; font-weight: 700; font-size: 16px;
        display: flex; align-items: center; justify-content: space-between;
      }
      #bb-modal .bb-modal-x { background: none; border: none; color: #fff; font-size: 22px; cursor: pointer; line-height: 1; }
      #bb-modal .bb-modal-body { padding: 16px; overflow-y: auto; font-size: 14px; line-height: 1.5; color: #1c2024; }
      #bb-modal .bb-modal-body ul { margin: 0; }
      #bb-modal .bb-modal-body li { margin-bottom: 3px; }

      /* 10.3.5 panel */
      #bb-tk-undo { gap: 8px; align-items: center; justify-content: space-between; padding: 6px 10px; background: #e7f4ec; border-bottom: 1px solid #b7dcc6; font-size: 13px; }
      .bb-btn-wide { display: block; width: 100%; margin: 0 0 8px; }
      .bb-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; margin: 0 0 8px; }
      .bb-grid .bb-btn { white-space: normal; min-height: 36px; }
      .bb-add-cat { font-weight: 700; color: #002d72; font-size: 13px; margin: 10px 0 4px; }
      #bb-tk-add { --bb-art: 40px; }   /* tile icon width: change here to resize */
      .bb-tiles { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; margin-bottom: 6px; }
      .bb-btn.bb-add-pick { position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px; min-height: 60px; padding: 5px 2px; background: #fff; border: 2px solid #cdd5dc; color: #202122; font-size: 12px; white-space: normal; line-height: 1.2; }
      .bb-add-pick svg { width: var(--bb-art); height: calc(var(--bb-art) * 2 / 3); color: #002d72; }
      .bb-btn.bb-add-pick:hover { border-color: #002d72; background: #f1f5fb; color: #202122; }
      .bb-has-styles::after { content: "\\25BE"; position: absolute; top: 2px; right: 5px; font-size: 11px; color: #586064; }
      .bb-styles { display: flex; flex-wrap: wrap; gap: 6px; background: #fff6ef; border: 1px solid #b3541e; border-radius: 8px; padding: 8px; margin-bottom: 6px; }
      .bb-styles-title { width: 100%; font-size: 12px; font-weight: 700; color: #8a3d12; }
      .bb-btn.bb-add-style { border: 1px solid #b3541e; border-radius: 18px; background: #fff; color: #8a3d12; padding: 4px 12px; min-height: 32px; font-size: 12px; }
      .bb-btn.bb-add-pick.is-picked, .bb-btn.bb-add-pick[aria-expanded="true"] { border-color: #b3541e; background: #fff6ef; }
      .bb-btn.bb-add-style.is-picked { background: #b3541e; color: #fff; }
      .bb-placing { background: #fff6ef; border: 1px solid #b3541e; border-radius: 6px; padding: 8px; margin: 8px 0; font-size: 13px; }
      .bb-placing span { display: block; margin-bottom: 6px; }
      #bb-tk-add-search { margin-bottom: 4px; }
      .bb-comp-row { gap: 6px; }
      .bb-comp-name { flex: 1; text-align: left; background: none; border-color: transparent; color: #202122; white-space: normal; }
      .bb-comp-name:hover { background: #f1f5fb; }
      .bb-edit-title { font-weight: 700; font-size: 15px; margin: 2px 0 8px; }
      .bb-item-row { display: flex; gap: 4px; align-items: center; border: 1px solid #dee2e6; border-radius: 6px; padding: 4px 6px; margin-bottom: 4px; }
      .bb-item-name { flex: 1; min-width: 0; font-size: 13px; overflow-wrap: anywhere; }
      .bb-item-row .bb-btn { padding: 4px 8px; }
      .bb-btn:disabled { opacity: .4; cursor: default; }
      .bb-btn-goto.bb-btn-del { color: #a4161a; border-color: #a4161a; }

      /* Placement markers and hover outlines (drawn over the editor) */
      #bb-mk-layer, #bb-ol-layer { position: fixed; left: 0; top: 0; width: 0; height: 0; z-index: 1850000; font-family: "Lato", sans-serif; }
      #bb-ol-layer { z-index: 1860000; pointer-events: none; }
      .bb-mk { position: fixed; height: 24px; display: flex; align-items: center; justify-content: center; pointer-events: none; }
      .bb-mk::before { content: ""; position: absolute; left: 0; right: 0; top: 11px; height: 2px; background: #b3541e; opacity: .35; }
      .bb-mk button { position: relative; pointer-events: auto; border: 2px solid #b3541e; background: #fff; color: #8a3d12; border-radius: 14px; font: 700 12px "Lato", sans-serif; padding: 1px 10px; line-height: 18px; cursor: pointer; white-space: nowrap; }
      .bb-mk-inside { justify-content: flex-start; }
      .bb-mk-inside::before { opacity: .6; }
      .bb-mk .bb-mk-inside-btn { width: 100%; height: 14px; padding: 0 0 0 4px; border: 0; border-radius: 0; background: transparent; text-align: left; line-height: 14px; }
      .bb-mk-inside-btn span { visibility: hidden; display: inline-block; background: #b3541e; color: #fff; border-radius: 10px; padding: 0 8px; font-size: 11px; line-height: 18px; vertical-align: top; margin-top: -2px; }
      .bb-mk.is-on .bb-mk-inside-btn span { visibility: visible; }
      .bb-mk-row { z-index: 3; }
      .bb-mk-v { width: 24px; }
      .bb-mk-v::before { left: 11px; right: auto; top: 0; bottom: 0; width: 2px; height: auto; }
      .bb-mk-v button { padding: 0; width: 24px; height: 24px; line-height: 20px; }
      .bb-mk-inside.is-on { z-index: 2; }
      .bb-mk.is-on::before { opacity: 1; height: 6px; top: 9px; }
      .bb-mk-v.is-on::before { width: 6px; left: 9px; height: auto; top: 0; }
      .bb-mk.is-on button:not(.bb-mk-inside-btn) { background: #b3541e; color: #fff; }
      #bb-mk-ghost { position: fixed; z-index: 1855000; width: 340px; background: #fff6ef; border: 2px dashed #b3541e; border-radius: 8px; padding: 6px; pointer-events: none; font: 13px "Lato", sans-serif; color: #8a3d12; box-sizing: border-box; box-shadow: 0 8px 24px rgba(0,0,0,.2); }
      #bb-mk-ghost iframe { display: block; width: 100%; height: 160px; border: 0; background: #fff; margin-top: 4px; }
      .bb-ol { position: fixed; border: 3px solid #b3541e; background: rgba(179,84,30,.08); box-sizing: border-box; border-radius: 4px; }
      .bb-ol-danger { border-color: #a4161a; background: rgba(164,22,26,.14); }
      .bb-ol span, .bb-ol-line span { position: absolute; left: 0; top: 0; background: #8a3d12; color: #fff; font: 700 12px "Lato", sans-serif; padding: 2px 8px; white-space: nowrap; }
      .bb-ol-danger span { background: #a4161a; }
      .bb-ol-line { position: fixed; background: #b3541e; }

      /* Change preview */
      #bb-preview { position: fixed; inset: 0; z-index: 2150000; background: rgba(0,0,0,.45); display: flex; align-items: center; justify-content: center; font-family: "Lato", sans-serif; }
      #bb-preview .bb-pv-card { background: #fff; color: #1c2024; border-radius: 10px; width: min(1100px, 94vw); max-height: 90vh; display: flex; flex-direction: column; overflow: hidden; }
      #bb-preview .bb-pv-head { background: #002d72; color: #fff; padding: 12px 16px; font-weight: 700; font-size: 16px; }
      #bb-preview .bb-pv-body { padding: 14px 16px; overflow-y: auto; font-size: 14px; }
      #bb-preview .bb-pv-note { font-size: 13px; margin-bottom: 4px; }
      #bb-preview .bb-pv-block { border-top: 1px solid #e5e9f0; padding: 10px 0; }
      #bb-preview .bb-pv-title { font-weight: 700; margin-bottom: 6px; }
      #bb-preview .bb-pv-cols { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
      #bb-preview .bb-pv-label { font-size: 12px; font-weight: 700; margin-bottom: 3px; }
      #bb-preview iframe { width: 100%; height: 220px; border: 1px solid #aab4bd; border-radius: 4px; background: #fff; }
      #bb-preview .bb-pv-code { font-family: monospace; font-size: 12px; max-height: 200px; overflow: auto; overflow-wrap: anywhere; }
      #bb-preview .bb-pv-del { background: #f8d7da; color: #58151c; }
      #bb-preview .bb-pv-add { background: #d1e7dd; color: #0a3622; }
      #bb-preview .bb-pv-actions { padding: 12px 16px; border-top: 1px solid #e5e9f0; display: flex; gap: 8px; }

      /* Fix preview checklist */
      .bb-fix-sec-h { font-weight: 700; color: #198754; margin: 4px 0 6px; }
      .bb-fix-sec-review { color: #fd7e14; margin-top: 14px; }
      .bb-fix-cat { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: #6b7280; margin: 8px 0 2px; }
      .bb-fix-row { display: flex; align-items: flex-start; gap: 7px; padding: 3px 0; font-size: 13px; }
      .bb-fix-row input { margin-top: 2px; flex: 0 0 auto; }
      .bb-fix-review { color: #8a5a00; }
      .bb-fix-goto { margin-left: auto; border: 1px solid #d6c08a; background: #fff8e1; color: #8a5a00; border-radius: 4px; cursor: pointer; font-size: 12px; padding: 0 6px; }
      .bb-fix-goto:hover { background: #ffe9b3; }
      .bb-fix-actions { margin-top: 14px; display: flex; gap: 8px; }

      /* Alt-hint overlay (held-Alt reveal of actionable zones) */
      #bb-alt-overlay {
        position: fixed; inset: 0;
        pointer-events: none;            /* never blocks clicks/right-clicks */
        z-index: 1850000;                /* below menus (1.9M) but above page */
        font-family: "Lato", sans-serif;
      }
      #bb-alt-overlay .bb-alt-banner {
        position: fixed; top: 10px; left: 50%; transform: translateX(-50%);
        background: rgba(0,45,114,.95); color: #fff;
        padding: 7px 14px; border-radius: 18px;
        font-size: 13px; font-weight: 600; white-space: nowrap;
        box-shadow: 0 3px 12px rgba(0,0,0,.3);
        max-width: 92vw; overflow: hidden; text-overflow: ellipsis;
      }
      #bb-alt-overlay .bb-alt-box {
        position: fixed;
        border-radius: 3px;
        box-sizing: border-box;
        transition: none;
      }
      #bb-alt-overlay .bb-alt-tag {
        position: fixed;
        color: #fff; font-size: 10px; font-weight: 700;
        padding: 1px 5px; border-radius: 3px 3px 3px 0;
        white-space: nowrap; line-height: 1.5;
        box-shadow: 0 1px 3px rgba(0,0,0,.3);
      }

      /* Leader-key armed hint (Alt+B then a key) */
      #bb-leader-hint {
        position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%);
        background: rgba(0,45,114,.96); color: #fff;
        padding: 8px 16px; border-radius: 20px;
        font-family: "Lato", sans-serif; font-size: 13px;
        box-shadow: 0 4px 16px rgba(0,0,0,.3);
        z-index: 2200000; display: none;
      }
      #bb-leader-hint b { color: #ffd34d; padding: 0 1px; }
      .bb-shortcut-hint {
        font-size: 11px; color: #8a9099; margin-top: 4px; width: 100%;
        border-top: 1px solid #eef0f2; padding-top: 5px;
      }
    `;
    document.head.appendChild(s);
  }

  function injectIconModalStyles() {
    if (document.getElementById('bb-icon-modal-styles')) return;

    // Bootstrap Icons font — needed because the main page CSS may not load it
    // in the Tampermonkey context
    if (!document.getElementById('bb-bi-font')) {
      const link = document.createElement('link');
      link.id = 'bb-bi-font';
      link.rel = 'stylesheet';
      link.href = 'https://cdn.jsdelivr.net/npm/bootstrap-icons@1.11.3/font/bootstrap-icons.min.css';
      document.head.appendChild(link);
    }

    const s = document.createElement('style');
    s.id = 'bb-icon-modal-styles';
    s.textContent = `
      #bb-icon-modal {
        display: none;
        position: fixed; inset: 0;
        background: rgba(0,0,0,.5);
        z-index: 2000000;
        align-items: center; justify-content: center;
      }
      #bb-icon-modal-inner {
        background: #fff; border-radius: 8px;
        padding: 16px; width: 720px; max-width: 94vw; max-height: 88vh;
        display: flex; flex-direction: column; gap: 10px;
        box-shadow: 0 8px 32px rgba(0,0,0,.25);
      }
      #bb-icon-modal-header {
        display: flex; justify-content: space-between; align-items: center;
      }
      #bb-icon-modal-close {
        background: none; border: none; font-size: 16px; cursor: pointer; color: #6e7477;
      }
      #bb-icon-search {
        width: 100%; padding: 6px 10px; border: 1px solid #cdd5dc;
        border-radius: 4px; font-size: 13px; box-sizing: border-box;
      }
      #bb-icon-grid {
        display: grid; grid-template-columns: repeat(12, 1fr);
        gap: 4px; overflow-y: auto; max-height: 62vh;
      }
      .bb-icon-opt {
        background: #f8f9fa; border: 1px solid #dee2e6;
        border-radius: 4px; padding: 6px; cursor: pointer;
        display: flex; align-items: center; justify-content: center;
        font-size: 18px;
      }
      .bb-icon-opt:hover { background: #002d72; color: #fff; border-color: #002d72; }
      .bb-icon-opt:hover i { color: #fff; }
      .bb-icon-opt i { color: #002d72; font-size: 18px; }
      #bb-icon-modal-actions { display: flex; gap: 8px; }
      #bb-icon-count { font-size: 12px; color: #6e7477; }
    `;
    document.head.appendChild(s);
  }

  // ─── SOURCE CODE HELPER ────────────────────────────────────────────────────
  // Clicks the Source Code button in the D2L toolbar, then after the CodeMirror
  // dialog opens it adds a comment marker near the target component so the user
  // knows where to paste.

  function findSourceCodeButton() {
    // The button lives in the main page toolbar (not in the iframe)
    return document.querySelector('button[aria-label="Source Code"]');
  }

  function openSourceAndScroll(componentEl, newItemHtml) {
    // Step 1 — click the Source Code button to open the dialog
    const btn = findSourceCodeButton();
    if (!btn) {
      toast('Source Code button not found — paste manually in HTML view', 'warn');
      return;
    }
    btn.click();

    // Step 2 — wait for the CodeMirror editor to appear inside a shadow root
    // The dialog host is d2l-htmleditor-source-code-editor or similar
    let attempts = 0;
    const poll = setInterval(() => {
      attempts++;
      if (attempts > 40) { clearInterval(poll); return; }

      const cmContent = findCMContent();
      if (!cmContent) return;
      clearInterval(poll);

      // Step 3 — find the component's outer HTML inside the CodeMirror text
      // by searching for a distinctive attribute (the component's id or class)
      const compId = componentEl.id;
      const compClass = [...componentEl.classList]
        .find(c => ['accordion','horizontal-tabs','vertical-tabs-wrapper','flip-cards',
                     'text-carousel','image-carousel','reveal-table','icon-list'].includes(c));

      const searchStr = compId ? `id="${compId}"` : (compClass ? `class="${compClass}"` : null);
      if (!searchStr) {
        toast('HTML copied — locate the component in Source Code and paste', 'warn');
        return;
      }

      // Insert a comment marker after the closing tag of the last child
      // by finding the text in the editor and scrolling to it
      scrollCMToString(cmContent, searchStr);
      toast('✓ Scrolled to component in Source Code — paste at end of component', 'success');

    }, 250);
  }

  function findCMContent() {
    // CodeMirror lives inside a shadow root on a dialog element
    // Walk all shadow roots to find .cm-content
    const candidates = document.querySelectorAll('*');
    for (const el of candidates) {
      if (el.shadowRoot) {
        const cm = el.shadowRoot.querySelector('.cm-content[contenteditable]');
        if (cm) return cm;
        // one more level deep
        for (const child of el.shadowRoot.querySelectorAll('*')) {
          if (child.shadowRoot) {
            const cm2 = child.shadowRoot.querySelector('.cm-content[contenteditable]');
            if (cm2) return cm2;
          }
        }
      }
    }
    return null;
  }

  function scrollCMToString(cmContent, searchStr) {
    // CodeMirror renders only visible lines; we can't simply scan DOM text.
    // Instead, use the CodeMirror instance's search functionality via the
    // view's dispatch if available, or fall back to a keyboard Ctrl+F hint.
    try {
      // Try to get the CM view from the DOM element
      const view = cmContent._cmView || cmContent.cmView;
      if (view && view.dispatch) {
        // CodeMirror 6: dispatch a selectAll then let the user Ctrl+F
      }
    } catch {}
    // Reliable fallback: focus the editor and show a hint
    cmContent.focus();
    toast(`Search for: ${searchStr.slice(0,40)} — then paste before the closing tag`, 'warn');
  }

  // ─── OUTLINE (heading promote/demote — moved here from the old Audit
  // Toolkit edit-mode branch; this is a pure editing action, so it always
  // belonged here rather than in a view-mode-only script) ────────────────
  function openOutlinePanel() {
    const ed = getTinyEditor();
    if (!ed) { toast('Editor not found', 'error'); return; }
    const body = ed.getBody();
    const headings = [...body.querySelectorAll('h1,h2,h3,h4,h5,h6')];
    const model = headings.map(h => ({ el: h, orig: parseInt(h.tagName[1], 10), level: parseInt(h.tagName[1], 10), text: h.textContent.trim() }));
    const clamp = n => Math.max(1, Math.min(6, n));

    function issuesFor(levels) {
      const out = [];
      for (let i = 1; i < levels.length; i++) if (levels[i] > levels[i - 1] + 1) out.push({ idx: i, msg: `Skips from h${levels[i - 1]} to h${levels[i]}` });
      return out;
    }

    showModal('Heading outline', `<div id="bb-outline-status" style="font-size:12px;color:#666;margin-bottom:8px;"></div><div id="bb-outline-list"></div>
      <div class="bb-fix-actions"><button id="bb-outline-apply" class="bb-btn bb-btn-img">Apply changes</button> <button id="bb-outline-reset" class="bb-btn bb-btn-goto">Reset</button> <button id="bb-outline-close" class="bb-btn bb-btn-goto">Close</button></div>`);
    const modal = document.getElementById('bb-modal');
    if (!modal) return;
    const listEl = modal.querySelector('#bb-outline-list');
    const statusEl = modal.querySelector('#bb-outline-status');

    function render() {
      const levels = model.map(m => m.level);
      const issues = issuesFor(levels);
      const issueByIdx = {}; issues.forEach(is => { issueByIdx[is.idx] = is; });
      listEl.innerHTML = '';
      model.forEach((m, idx) => {
        const row = document.createElement('div');
        row.className = 'bb-fix-row';
        row.style.cssText = 'display:flex;align-items:center;gap:8px;';
        const indent = (m.level - 1) * 14;
        const changed = m.level !== m.orig;
        const issue = issueByIdx[idx];
        row.innerHTML = `
          <button class="bb-btn bb-btn-goto" data-up style="padding:2px 7px;">⬆</button>
          <button class="bb-btn bb-btn-goto" data-down style="padding:2px 7px;">⬇</button>
          <span style="flex:1;margin-left:${indent}px;">
            <b style="color:${changed ? '#198754' : '#333'}">h${m.level}</b> ${escapeHtml(m.text || '(empty heading)')}
            ${changed ? `<span style="color:#888;font-size:11px;"> (was h${m.orig})</span>` : ''}
            ${issue ? `<div style="color:#b46a00;font-size:11px;">⚠️ ${escapeHtml(issue.msg)}</div>` : ''}
          </span>
          <button class="bb-btn bb-btn-goto" data-goto style="padding:2px 7px;">↗</button>`;
        listEl.appendChild(row);
        row.querySelector('[data-up]').addEventListener('click', () => { m.level = clamp(m.level - 1); render(); });
        row.querySelector('[data-down]').addEventListener('click', () => { m.level = clamp(m.level + 1); render(); });
        row.querySelector('[data-goto]').addEventListener('click', () => { try { m.el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {} });
      });
      const changedCount = model.filter(m => m.level !== m.orig).length;
      statusEl.textContent = issues.length ? `${issues.length} level warning(s) · ${changedCount} pending change(s)` : `No level warnings · ${changedCount} pending change(s)`;
    }

    modal.querySelector('#bb-outline-reset').addEventListener('click', () => { model.forEach(m => { m.level = m.orig; }); render(); });
    modal.querySelector('#bb-outline-close').addEventListener('click', () => modal.remove());
    modal.querySelector('#bb-outline-apply').addEventListener('click', () => {
      const toChange = model.filter(m => m.level !== m.orig);
      if (!toChange.length) { toast('No changes to apply', 'warn'); modal.remove(); return; }
      const didWrite = tinyWrite(() => {
        toChange.forEach(m => {
          const repl = tinyDoc.createElement('h' + m.level);
          for (const a of Array.from(m.el.attributes)) repl.setAttribute(a.name, a.value);
          while (m.el.firstChild) repl.appendChild(m.el.firstChild);
          m.el.replaceWith(repl);
          m.el = repl; m.orig = m.level;
        });
      }, 'outline reorder', { ungated: true });
      modal.remove();
      if (didWrite) { toast(`✓ Updated ${toChange.length} heading${toChange.length > 1 ? 's' : ''}`, 'success'); scheduleAudit(); refreshComponentList(); }
      else toast('Editor API unavailable — could not apply', 'error');
    });

    render();
  }

  // ─── REPLACEMENT RULES (Replaces tab) ──────────────────────────────────────
  // Saved, editable find/replace rules. Two types:
  //  • text:      find (plain / wildcard / regex) -> replace, over text nodes or HTML source
  //  • structure: CSS selector (+ optional text match) -> set row colour, set card
  //               variant, add class, remove class
  // One engine (runRule) serves the tab preview, the tab Run buttons and the
  // "Check & fix page issues" list, so counts and results can never drift.
  // Apply always re-resolves targets from the live body, because an earlier rule
  // (esp. an HTML-scope replace) can invalidate element references.
  const RULES_KEY = 'bb-replace-rules';
  const RULE_CLASS_RE = /^[A-Za-z0-9_-]+(\s+[A-Za-z0-9_-]+)*$/;

  function loadRules() {
    try { const r = JSON.parse(GM_getValue(RULES_KEY, '[]')); return Array.isArray(r) ? r : []; }
    catch { return []; }
  }
  function saveRules(list) {
    try { GM_setValue(RULES_KEY, JSON.stringify(list)); } catch (err) { dbg('rules save failed', err); }
  }
  function newRuleId() { return 'r' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36); }

  // Build a RegExp from a find string. Wildcard: * -> (.*?), ? -> (.) so $1.. work.
  function ruleRegex(find, mode, matchCase, global, dotAll) {
    if (!find) throw new Error('Find is empty');
    let src;
    if (mode === 'regex') src = find;
    else if (mode === 'wildcard') {
      src = '';
      for (const ch of find) {
        if (ch === '*') src += '(.*?)';
        else if (ch === '?') src += '(.)';
        else src += ch.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
      }
    } else src = find.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
    const re = new RegExp(src, (global ? 'g' : '') + (matchCase ? '' : 'i') + (dotAll ? 's' : ''));
    if (re.test('')) throw new Error('Pattern matches empty text');
    re.lastIndex = 0;
    return re;
  }

  function ruleReplacement(rule) {
    const r = rule.replace || '';
    return rule.mode === 'plain' ? r.replace(/\$/g, '$$$$') : r;
  }

  // Run (or dry-run) one rule against `body`. Returns { count, skipped, error }.
  function runRule(rule, body, dry) {
    const out = { count: 0, skipped: 0, error: null };
    try {
      if (rule.type === 'structure') {
        if (!rule.selector) throw new Error('Selector is empty');
        let els;
        try { els = Array.from(body.querySelectorAll(rule.selector)); }
        catch { throw new Error('Invalid CSS selector'); }
        if (rule.textMatch) {
          const tre = ruleRegex(rule.textMatch, rule.textMode || 'plain', !!rule.matchCase, false, true);
          els = els.filter(el => tre.test(el.textContent || ''));
        }
        const seen = new Set();
        const act = rule.action;
        const val = (rule.value || '').trim();
        if ((act === 'add-class' || act === 'remove-class') && (!val || !RULE_CLASS_RE.test(val))) throw new Error('Class name is empty or invalid');
        if (act === 'row-colour' && val && !ALL_ROW_COLOUR_CLASSES.includes(val)) throw new Error('Unknown row colour: ' + val);
        if (act === 'card-variant' && !CARD_VARIANTS.includes(val)) throw new Error('Unknown card variant: ' + val);
        els.forEach(el => {
          let target = el;
          if (act === 'row-colour') {
            target = el.closest('.row');
            if (!target) { out.skipped++; return; }
            if (seen.has(target)) return;
            seen.add(target);
            if (rule.soloOnly !== false) {
              const host = target.querySelector(':scope > .editable-row-content') || target;
              const kids = Array.from(host.children).filter(c => !c.classList.contains('deletion-guard'));
              if (kids.length !== 1) { out.skipped++; return; }
            }
            const has = val ? target.classList.contains(val) : !ALL_ROW_COLOUR_CLASSES.some(c => target.classList.contains(c));
            const others = ALL_ROW_COLOUR_CLASSES.some(c => c !== val && target.classList.contains(c));
            if (has && !others) return;
            out.count++;
            if (!dry) { ALL_ROW_COLOUR_CLASSES.forEach(c => target.classList.remove(c)); if (val) target.classList.add(val); }
          } else if (act === 'card-variant') {
            target = el.matches('.card') ? el : el.closest('.card');
            if (!target) { out.skipped++; return; }
            if (seen.has(target)) return;
            seen.add(target);
            const has = target.classList.contains('card-' + val);
            const others = CARD_VARIANTS.some(v => v !== val && target.classList.contains('card-' + v));
            if (has && !others) return;
            out.count++;
            if (!dry) { CARD_VARIANTS.forEach(v => target.classList.remove('card-' + v)); target.classList.add('card-' + val); }
          } else if (act === 'add-class') {
            if (seen.has(el)) return;
            seen.add(el);
            const cls = val.split(/\s+/);
            if (cls.every(c => el.classList.contains(c))) return;
            out.count++;
            if (!dry) cls.forEach(c => el.classList.add(c));
          } else if (act === 'remove-class') {
            if (seen.has(el)) return;
            seen.add(el);
            const cls = val.split(/\s+/);
            if (!cls.some(c => el.classList.contains(c))) return;
            out.count++;
            if (!dry) cls.forEach(c => el.classList.remove(c));
          } else throw new Error('Unknown action');
        });
        return out;
      }

      // text rule
      const htmlScope = rule.scope === 'html';
      const re = ruleRegex(rule.find, rule.mode || 'plain', !!rule.matchCase, true, htmlScope);
      const repl = ruleReplacement(rule);
      if (htmlScope) {
        const html = body.innerHTML;
        out.count = (html.match(re) || []).length;
        if (!dry && out.count) body.innerHTML = html.replace(re, repl);
        return out;
      }
      const doc = body.ownerDocument;
      const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      const nodes = [];
      let n;
      while ((n = walker.nextNode())) {
        if (n.parentElement && n.parentElement.closest('script,style,[data-mce-bogus]')) continue;
        const m = n.nodeValue.match(re);
        if (m) { out.count += m.length; nodes.push(n); }
      }
      if (!dry) nodes.forEach(t => { if (t.parentNode) t.nodeValue = t.nodeValue.replace(re, repl); });
      return out;
    } catch (err) {
      out.error = err.message || String(err);
      return out;
    }
  }

  function ruleSummary(r) {
    if (r.type === 'structure') {
      const a = { 'row-colour': 'row colour', 'card-variant': 'card variant', 'add-class': 'add class', 'remove-class': 'remove class' }[r.action] || r.action;
      return `${r.selector || '?'}${r.textMatch ? ' ∋ "' + r.textMatch + '"' : ''} → ${a} ${r.value || '(none)'}`;
    }
    return `${r.find || '?'} → ${r.replace || '(nothing)'} [${r.mode || 'plain'}${r.scope === 'html' ? ', html' : ''}]`;
  }

  function openRuleEditor(existing) {
    const r = existing ? Object.assign({}, existing) : { id: newRuleId(), name: '', enabled: true, type: 'text', mode: 'plain', scope: 'text', matchCase: false, find: '', replace: '', selector: '', textMatch: '', textMode: 'plain', action: 'row-colour', value: 'primary', soloOnly: true };
    const opt = (v, label, cur) => `<option value="${v}"${cur === v ? ' selected' : ''}>${label}</option>`;
    showModal(existing ? 'Edit rule' : 'New rule', `
      <div class="bb-rule-form">
        <label>Name<input type="text" id="bb-rl-name" class="bb-fr-input" value="${escapeHtml(r.name)}" placeholder="e.g. Learning outcomes card to primary row"></label>
        <label>Type<select id="bb-rl-type" class="bb-fr-input">${opt('text', 'Text: find and replace', r.type)}${opt('structure', 'Structure: selector and action', r.type)}</select></label>
        <div id="bb-rl-text">
          <label>Find<input type="text" id="bb-rl-find" class="bb-fr-input" value="${escapeHtml(r.find)}"></label>
          <label>Replace with<input type="text" id="bb-rl-replace" class="bb-fr-input" value="${escapeHtml(r.replace)}"></label>
          <label>Mode<select id="bb-rl-mode" class="bb-fr-input">${opt('plain', 'Plain text', r.mode)}${opt('wildcard', 'Wildcard (* any, ? one char; $1 $2 in replace)', r.mode)}${opt('regex', 'Regex ($1 $2 in replace)', r.mode)}</select></label>
          <label>Scope<select id="bb-rl-scope" class="bb-fr-input">${opt('text', 'Visible text only', r.scope)}${opt('html', 'HTML source (matches the serialised HTML, can span tags)', r.scope)}</select></label>
        </div>
        <div id="bb-rl-struct" style="display:none;">
          <label>CSS selector<input type="text" id="bb-rl-selector" class="bb-fr-input" value="${escapeHtml(r.selector)}" placeholder=".card-white"></label>
          <label>Only if its text contains (optional)<input type="text" id="bb-rl-textmatch" class="bb-fr-input" value="${escapeHtml(r.textMatch)}"></label>
          <label>Text match mode<select id="bb-rl-textmode" class="bb-fr-input">${opt('plain', 'Plain text', r.textMode)}${opt('wildcard', 'Wildcard', r.textMode)}${opt('regex', 'Regex', r.textMode)}</select></label>
          <label>Action<select id="bb-rl-action" class="bb-fr-input">${opt('row-colour', 'Set colour of the containing row', r.action)}${opt('card-variant', 'Set card variant (white, primary, secondary, tertiary)', r.action)}${opt('add-class', 'Add class to matched element', r.action)}${opt('remove-class', 'Remove class from matched element', r.action)}</select></label>
          <label>Value<input type="text" id="bb-rl-value" class="bb-fr-input" value="${escapeHtml(r.value)}" placeholder="primary"></label>
          <label class="bb-rule-inline" id="bb-rl-solo-wrap"><input type="checkbox" id="bb-rl-solo"${r.soloOnly !== false ? ' checked' : ''}> Only recolour rows that contain just this one block (skips shared rows)</label>
        </div>
        <label class="bb-rule-inline"><input type="checkbox" id="bb-rl-case"${r.matchCase ? ' checked' : ''}> Match case</label>
        <div id="bb-rl-result" class="bb-hint" style="margin-top:6px;"></div>
      </div>
      <div class="bb-fix-actions"><button id="bb-rl-test" class="bb-btn bb-btn-goto">Test on this page</button> <button id="bb-rl-save" class="bb-btn bb-btn-img">Save rule</button> <button id="bb-rl-cancel" class="bb-btn bb-btn-goto">Cancel</button></div>
    `);
    const modal = document.getElementById('bb-modal');
    if (!modal) return;
    const $ = s => modal.querySelector(s);
    const syncType = () => {
      const t = $('#bb-rl-type').value;
      $('#bb-rl-text').style.display = t === 'text' ? '' : 'none';
      $('#bb-rl-struct').style.display = t === 'structure' ? '' : 'none';
      $('#bb-rl-solo-wrap').style.display = $('#bb-rl-action').value === 'row-colour' ? '' : 'none';
    };
    $('#bb-rl-type').addEventListener('change', syncType);
    $('#bb-rl-action').addEventListener('change', syncType);
    syncType();

    const read = () => {
      const t = $('#bb-rl-type').value;
      return Object.assign({}, r, {
        name: $('#bb-rl-name').value.trim(), type: t, matchCase: $('#bb-rl-case').checked,
        find: $('#bb-rl-find').value, replace: $('#bb-rl-replace').value, mode: $('#bb-rl-mode').value, scope: $('#bb-rl-scope').value,
        selector: $('#bb-rl-selector').value.trim(), textMatch: $('#bb-rl-textmatch').value, textMode: $('#bb-rl-textmode').value,
        action: $('#bb-rl-action').value, value: $('#bb-rl-value').value.trim(), soloOnly: $('#bb-rl-solo').checked,
      });
    };
    const test = () => {
      const rule = read();
      syncTinyRefs();
      const ed = getTinyEditor();
      const out = $('#bb-rl-result');
      if (!ed) { out.innerHTML = '<span style="color:#b00020;">Editor not found.</span>'; return null; }
      const res = runRule(rule, ed.getBody(), true);
      if (res.error) out.innerHTML = `<span style="color:#b00020;">${escapeHtml(res.error)}</span>`;
      else out.textContent = `${res.count} match(es) on this page${res.skipped ? `, ${res.skipped} skipped` : ''}.`;
      return res;
    };
    $('#bb-rl-test').addEventListener('click', test);
    $('#bb-rl-cancel').addEventListener('click', () => { modal.remove(); refreshRulesList(); });
    $('#bb-rl-save').addEventListener('click', () => {
      const rule = read();
      const ed = getTinyEditor();
      // Validate with a dry run when an editor is present; otherwise a throwaway div.
      const probe = ed ? ed.getBody() : document.createElement('div');
      const res = runRule(rule, probe, true);
      if (res.error) { $('#bb-rl-result').innerHTML = `<span style="color:#b00020;">${escapeHtml(res.error)}</span>`; return; }
      if (!rule.name) rule.name = ruleSummary(rule).slice(0, 60);
      const list = loadRules();
      const i = list.findIndex(x => x.id === rule.id);
      if (i >= 0) list[i] = rule; else list.push(rule);
      saveRules(list);
      modal.remove();
      refreshRulesList();
      toast('✓ Rule saved', 'success');
    });
  }

  function refreshRulesList() {
    const host = document.getElementById('bb-tk-rules-list');
    if (!host) return;
    const rules = loadRules();
    syncTinyRefs();
    const ed = getTinyEditor();
    const body = ed ? ed.getBody() : null;
    if (!rules.length) { host.innerHTML = '<span style="color:#888;font-size:13px;">No rules yet. Click “+ Add rule”.</span>'; return; }
    host.innerHTML = rules.map((r, i) => {
      const res = body ? runRule(r, body, true) : { count: 0, skipped: 0, error: null };
      const badge = res.error ? `<span class="bb-rule-badge bb-rule-bad" title="${escapeHtml(res.error)}">!</span>`
        : `<span class="bb-rule-badge${res.count ? ' bb-rule-hit' : ''}" title="Matches on this page${res.skipped ? ' (' + res.skipped + ' skipped)' : ''}">${res.count}</span>`;
      return `<div class="bb-rule${r.enabled ? '' : ' bb-rule-off'}" data-i="${i}">
        <input type="checkbox" class="bb-rule-chk" ${r.enabled ? 'checked' : ''} title="Include in Run and in Check &amp; fix">
        <div class="bb-rule-main"><div class="bb-rule-name">${escapeHtml(r.name || '(unnamed)')}</div><div class="bb-rule-sum">${escapeHtml(ruleSummary(r))}</div></div>
        ${badge}
        <div class="bb-rule-btns">
          <button class="bb-rule-up" title="Move up"${i === 0 ? ' disabled' : ''}>↑</button>
          <button class="bb-rule-down" title="Move down"${i === rules.length - 1 ? ' disabled' : ''}>↓</button>
          <button class="bb-rule-run" title="Run this rule now">▶</button>
          <button class="bb-rule-edit" title="Edit">✎</button>
          <button class="bb-rule-del" title="Delete">✕</button>
        </div></div>`;
    }).join('');

    host.querySelectorAll('.bb-rule').forEach(row => {
      const i = parseInt(row.getAttribute('data-i'), 10);
      row.querySelector('.bb-rule-chk').addEventListener('change', e => {
        const list = loadRules(); if (!list[i]) return;
        list[i].enabled = e.target.checked; saveRules(list); refreshRulesList();
      });
      row.querySelector('.bb-rule-up').addEventListener('click', () => { const l = loadRules(); if (i > 0) { [l[i - 1], l[i]] = [l[i], l[i - 1]]; saveRules(l); refreshRulesList(); } });
      row.querySelector('.bb-rule-down').addEventListener('click', () => { const l = loadRules(); if (i < l.length - 1) { [l[i + 1], l[i]] = [l[i], l[i + 1]]; saveRules(l); refreshRulesList(); } });
      row.querySelector('.bb-rule-edit').addEventListener('click', () => { const l = loadRules(); if (l[i]) openRuleEditor(l[i]); });
      row.querySelector('.bb-rule-del').addEventListener('click', () => {
        const l = loadRules(); if (!l[i]) return;
        if (!confirm(`Delete rule "${l[i].name || ruleSummary(l[i])}"?`)) return;
        l.splice(i, 1); saveRules(l); refreshRulesList();
      });
      row.querySelector('.bb-rule-run').addEventListener('click', () => { const l = loadRules(); if (l[i]) runRulesNow([l[i]]); });
    });
  }

  // Run the given rules in order inside ONE editor write, behind a snapshot.
  function runRulesNow(rules) {
    syncTinyRefs();
    const ed = getTinyEditor();
    if (!ed) { toast('Editor not found', 'error'); return; }
    if (!rules.length) { toast('No rules ticked', 'warn'); return; }
    const before = ed.getBody();
    const copy = copyBody(before);
    const notes = rules.map(r => {
      const res = runRule(r, copy, false);
      const name = r.name || ruleSummary(r);
      return res.error ? `${name}: ${res.error}` : `${name}: ${res.count} change(s)${res.skipped ? `, ${res.skipped} skipped` : ''}`;
    });
    showChangePreview({
      title: 'Preview: run replace rules',
      before, after: copy, notes,
      confirmLabel: 'Run rules',
      onConfirm: () => applyRules(rules)
    });
  }

  function applyRules(rules) {
    if (!takeSnapshot('change')) { toast('Could not save a safety snapshot, nothing applied', 'error'); return; }
    let total = 0, skipped = 0; const errs = [];
    const ok = tinyWrite((_ed, body) => {
      rules.forEach(r => {
        const res = runRule(r, body, false);
        if (res.error) errs.push(`${r.name || ruleSummary(r)}: ${res.error}`);
        total += res.count; skipped += res.skipped;
      });
    }, 'run replacement rules', { ungated: true });
    if (!ok) { toast('Editor API unavailable, could not apply', 'error'); return; }
    toast(`✓ ${total} change(s) from ${rules.length} rule(s)${skipped ? `, ${skipped} skipped` : ''}${errs.length ? `, ${errs.length} rule error(s)` : ''}. Snapshot saved, use Snapshots to undo`, errs.length ? 'warn' : 'success');
    if (errs.length) dbg('rule errors', errs);
    scheduleAudit(); refreshComponentList(); refreshRulesList();
  }

  function openRulesExport() {
    const json = JSON.stringify(loadRules(), null, 2);
    showModal('Export rules', `<textarea id="bb-rl-json" class="bb-fr-input" style="height:240px;font-family:monospace;" readonly>${escapeHtml(json)}</textarea>
      <div class="bb-fix-actions"><button id="bb-rl-copy" class="bb-btn bb-btn-img">Copy</button> <button id="bb-rl-close" class="bb-btn bb-btn-goto">Close</button></div>`);
    const modal = document.getElementById('bb-modal'); if (!modal) return;
    modal.querySelector('#bb-rl-close').addEventListener('click', () => modal.remove());
    modal.querySelector('#bb-rl-copy').addEventListener('click', () => {
      const ta = modal.querySelector('#bb-rl-json'); ta.select();
      try { navigator.clipboard.writeText(json).then(() => toast('✓ Copied', 'success'), () => { document.execCommand('copy'); toast('✓ Copied', 'success'); }); }
      catch { document.execCommand('copy'); toast('✓ Copied', 'success'); }
    });
  }

  function openRulesImport() {
    showModal('Import rules', `<p class="bb-hint">Paste exported JSON. Rules are added to your list, nothing is overwritten.</p>
      <textarea id="bb-rl-json" class="bb-fr-input" style="height:200px;font-family:monospace;"></textarea>
      <div id="bb-rl-result" class="bb-hint"></div>
      <div class="bb-fix-actions"><button id="bb-rl-do" class="bb-btn bb-btn-img">Import</button> <button id="bb-rl-close" class="bb-btn bb-btn-goto">Cancel</button></div>`);
    const modal = document.getElementById('bb-modal'); if (!modal) return;
    modal.querySelector('#bb-rl-close').addEventListener('click', () => modal.remove());
    modal.querySelector('#bb-rl-do').addEventListener('click', () => {
      const out = modal.querySelector('#bb-rl-result');
      let arr;
      try { arr = JSON.parse(modal.querySelector('#bb-rl-json').value); } catch { out.innerHTML = '<span style="color:#b00020;">Not valid JSON.</span>'; return; }
      if (!Array.isArray(arr)) { out.innerHTML = '<span style="color:#b00020;">Expected a JSON array of rules.</span>'; return; }
      const probe = document.createElement('div');
      const good = [];
      arr.forEach(x => {
        if (!x || (x.type !== 'text' && x.type !== 'structure')) return;
        const rule = Object.assign({ enabled: true, name: '' }, x, { id: newRuleId() });
        if (!runRule(rule, probe, true).error) good.push(rule);
      });
      if (!good.length) { out.innerHTML = '<span style="color:#b00020;">No valid rules found.</span>'; return; }
      saveRules(loadRules().concat(good));
      modal.remove(); refreshRulesList();
      toast(`✓ Imported ${good.length} of ${arr.length} rule(s)`, 'success');
    });
  }

  // ─── CITATIONS: DOI / PMID linking (moved here from the old Audit
  // Toolkit edit-mode branch — detection and Crossref/NCBI lookup come
  // from the shared core; only the actual link insertion, a write, lives
  // here) ──────────────────────────────────────────────────────────────
  function linkifyDoiInEl(el, doi) {
    const walk = tinyDoc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const toReplace = [];
    let node;
    while ((node = walk.nextNode())) { if (node.nodeValue.includes(doi)) toReplace.push(node); }
    toReplace.forEach(tn => {
      const idx = tn.nodeValue.indexOf(doi);
      const before = tn.nodeValue.slice(0, idx), after = tn.nodeValue.slice(idx + doi.length);
      const frag = tinyDoc.createDocumentFragment();
      if (before) frag.appendChild(tinyDoc.createTextNode(before));
      const a = tinyDoc.createElement('a');
      a.setAttribute('href', 'https://doi.org/' + doi);
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
      a.textContent = doi;
      frag.appendChild(a);
      if (after) frag.appendChild(tinyDoc.createTextNode(after));
      tn.parentNode.replaceChild(frag, tn);
    });
  }
  function linkifyPmidInEl(el, pmid) {
    const re = new RegExp(`(PMID[:\\s]*${pmid})`, 'i');
    const walk = tinyDoc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const toReplace = [];
    let node;
    while ((node = walk.nextNode())) { if (re.test(node.nodeValue)) toReplace.push(node); }
    toReplace.forEach(tn => {
      const parts = tn.nodeValue.split(re);
      const frag = tinyDoc.createDocumentFragment();
      parts.forEach(part => {
        if (re.test(part)) {
          const a = tinyDoc.createElement('a');
          a.setAttribute('href', `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`);
          a.setAttribute('target', '_blank');
          a.setAttribute('rel', 'noopener noreferrer');
          a.textContent = part;
          frag.appendChild(a);
        } else if (part) frag.appendChild(tinyDoc.createTextNode(part));
      });
      tn.parentNode.replaceChild(frag, tn);
    });
  }

  function openCitationsPanel() {
    if (!S) { toast('Shared core not loaded — cannot run citation checks', 'error'); return; }
    const ed = getTinyEditor();
    if (!ed) { toast('Editor not found', 'error'); return; }
    const body = ed.getBody();

    showModal('Link DOI / PMID citations', `<div id="bb-cite-list">Scanning…</div>`);
    const modal = document.getElementById('bb-modal');
    if (!modal) return;
    const listEl = modal.querySelector('#bb-cite-list');

    const refs = S.collectReferenceEls(body);
    listEl.innerHTML = '';
    if (!refs.length) { listEl.innerHTML = '<span style="color:#888;">No reference-list entries detected.</span>'; return; }

    // Skip anything already fully identified by any citation id — nothing
    // to do here, matches the same rule in the Audit Toolkit's report.
    const pending = refs.filter(el => !(S.hasDoi(el) || S.hasPmidLink(el) || S.hasPmcidLink(el)));
    if (!pending.length) { listEl.innerHTML = '<span style="color:#888;">All references already have a linked DOI, PMID, or PMCID.</span>'; return; }

    pending.forEach(el => {
      const rawDoi = S.extractRawDoi(el);
      const pmids = S.collectPmids(el);
      const text = (el.textContent || '').trim().slice(0, 90);

      const row = document.createElement('div');
      row.className = 'bb-fix-row';
      row.innerHTML = `<div style="flex:1;">${escapeHtml(text)}…<div class="bb-cite-status" style="font-size:11px;color:#888;">checking…</div></div>`;
      listEl.appendChild(row);
      const statusEl = row.querySelector('.bb-cite-status');

      if (rawDoi) {
        statusEl.innerHTML = `Raw DOI "${escapeHtml(rawDoi)}" found — `;
        const btn = document.createElement('button');
        btn.className = 'bb-btn bb-btn-plus'; btn.style.cssText = 'padding:2px 8px;font-size:11px;'; btn.textContent = 'Link it';
        btn.addEventListener('click', () => {
          const didWrite = tinyWrite(() => linkifyDoiInEl(el, rawDoi), 'link raw doi', { ungated: true });
          if (didWrite) { toast('✓ DOI linked', 'success'); statusEl.textContent = 'Linked.'; btn.remove(); }
        });
        statusEl.appendChild(btn);
      } else {
        const q = S.refQueryText(el);
        S.crossrefQueryCached(q).then(items => {
          if (!items || !items.length) { statusEl.textContent = 'No Crossref match found.'; return; }
          const best = items[0];
          const yearMismatch = S.extractYear(text) && S.extractYear(text) !== (best.published && best.published['date-parts'] && best.published['date-parts'][0] && best.published['date-parts'][0][0]);
          const band = S.scoreBand(best.score || 0, yearMismatch);
          statusEl.innerHTML = `${escapeHtml(band.label)}: ${escapeHtml(S.fmtCrossref(best))} — `;
          const btn = document.createElement('button');
          btn.style.cssText = 'padding:2px 8px;font-size:11px;';
          if (band.cls === 'doi-low') {
            // Low confidence — don't offer a one-click insert; make the
            // author look at the actual Crossref record before deciding.
            btn.className = 'bb-btn bb-btn-goto';
            btn.textContent = 'Open to verify';
            btn.addEventListener('click', () => window.open(`https://doi.org/${best.DOI || ''}`, '_blank'));
          } else {
            btn.className = 'bb-btn bb-btn-plus';
            btn.textContent = 'Insert & link DOI';
            btn.addEventListener('click', () => {
              const doi = best.DOI;
              if (!doi) return;
              const didWrite = tinyWrite(() => {
                const space = tinyDoc.createTextNode(' ');
                const a = tinyDoc.createElement('a');
                a.setAttribute('href', 'https://doi.org/' + doi);
                a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer');
                a.textContent = doi;
                el.appendChild(space); el.appendChild(a);
              }, 'insert doi link', { ungated: true });
              if (didWrite) { toast('✓ DOI inserted and linked', 'success'); statusEl.textContent = 'Linked.'; btn.remove(); }
            });
          }
          statusEl.appendChild(btn);
        });
      }

      if (pmids.length) {
        const pmidBtn = document.createElement('button');
        pmidBtn.className = 'bb-btn bb-btn-plus'; pmidBtn.style.cssText = 'padding:2px 8px;font-size:11px;margin-left:6px;'; pmidBtn.textContent = `Link PMID ${pmids[0]}`;
        pmidBtn.addEventListener('click', () => {
          const didWrite = tinyWrite(() => linkifyPmidInEl(el, pmids[0]), 'link pmid', { ungated: true });
          if (didWrite) { toast('✓ PMID linked', 'success'); pmidBtn.remove(); }
        });
        row.appendChild(pmidBtn);
      }
    });
  }

  // ─── AUDIT TOOLKIT HANDOFF (read-only) ────────────────────────────────
  // The Audit Toolkit (view mode) writes a per-topic issue summary to
  // localStorage after each scan. Show it here as a banner so the author
  // knows Audit found something, without any direct call between scripts.
  function checkAuditHandoff() {
    const banner = document.getElementById('bb-tk-audit-banner');
    if (!banner) return;
    const data = readAuditHandoff();
    const total = data ? (data.a11yErrors || 0) + (data.linksBroken || 0) : 0;
    if (!total) { banner.style.display = 'none'; return; }
    banner.style.cssText = 'display:block;background:#fff3cd;border:1px solid #ffe08a;border-radius:4px;padding:6px 8px;font-size:11px;margin:0 0 8px;color:#664d03;';
    const link = (id, text) => `<a href="#" id="${id}" style="color:#664d03;text-decoration:underline;">${text}</a>`;
    const hasList = data.a11y || data.links;
    banner.innerHTML = `⚠️ Audit found ${Number(total)} must fix issue(s), last scan ${agoText(data.scannedAt)}. `
      + (hasList ? link('bb-audit-banner-see', 'See them') + ' | ' : '')
      + link('bb-audit-banner-fix', 'Check &amp; fix');
    const on = (id, action) => document.getElementById(id)?.addEventListener('click', e => { e.preventDefault(); action(); });
    on('bb-audit-banner-see', () => showTab('audit'));
    on('bb-audit-banner-fix', () => runFixPage());
  }

  // ─── FOLDED IN: NEW PAGE UNIQUE NAMES ──────────────────────────────────
  // Originally the standalone "New Page Unique Names" userscript. On a
  // brand-new (unsaved) page, slugifies the filename with a date+uid on
  // first save (intercepting the PATCH to content.api.brightspace.com),
  // then restores the visible title the author typed, fighting D2L's own
  // re-reads for a couple of seconds. Ported verbatim aside from removing
  // its own IIFE wrapper — every helper here is local to this function, so
  // nothing here can collide with the block-builder code elsewhere in this
  // file even though some names (uid, escapeHtml, etc.) are reused.
  function initNewPageUniqueNames() {
    // ---- config -------------------------------------------------------
    const DATE_POSITION = 'after';   // 'after' → my-page-20260612-a3x9
                                      // 'before' → 20260612-a3x9-my-page
    const SEPARATOR     = '-';
    const SLUGIFY       = true;
    const UID_LENGTH    = 4;         // appended after date, e.g. -k7m2
    // -------------------------------------------------------------------

    function isNewPage() {
      const editor = document.querySelector('d2l-activity-content-editor');
      if (editor) return editor.hasAttribute('isnew');
      return /\/topic\/-1(\?|$)/.test(window.location.href);
    }

    if (!isNewPage()) return;

    let transformDone = false;
    let originalTitle = null;
    let pendingAction = null;
    let restoreActive = false;

    // ---- helpers ------------------------------------------------------

    function today() {
      const d = new Date();
      const p = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
    }

    function uid() {
      const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
      let result = '';
      const arr = new Uint8Array(UID_LENGTH);
      crypto.getRandomValues(arr);
      for (const byte of arr) result += chars[byte % chars.length];
      return result;
    }

    function slugify(s) {
      s = s.trim();
      if (SLUGIFY) {
        s = s.toLowerCase()
          .replace(/[^a-z0-9]+/g, SEPARATOR)
          .replace(new RegExp(`\\${SEPARATOR}{2,}`, 'g'), SEPARATOR)
          .replace(new RegExp(`^\\${SEPARATOR}|\\${SEPARATOR}$`, 'g'), '');
      }
      return s;
    }

    function alreadyDated(s) {
      // matches slug-YYYYMMDD or slug-YYYYMMDD-uid at end
      return DATE_POSITION === 'after'
        ? /\d{8}(-[a-z0-9]+)?$/.test(s)
        : /^\d{8}(-[a-z0-9]+)?/.test(s);
    }

    function buildSlug(title) {
      if (!title || alreadyDated(title)) return null;
      const base = slugify(title);
      if (!base) return null;
      const stamp = `${today()}${SEPARATOR}${uid()}`;
      return DATE_POSITION === 'before'
        ? `${stamp}${SEPARATOR}${base}`
        : `${base}${SEPARATOR}${stamp}`;
    }

    // ---- DOM helpers --------------------------------------------------

    function deepQuerySelector(root, selector) {
      const found = root.querySelector(selector);
      if (found) return found;
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) {
          const r = deepQuerySelector(el.shadowRoot, selector);
          if (r) return r;
        }
      }
      return null;
    }

    function getTitleField() {
      const host = deepQuerySelector(document, 'd2l-input-text#content-title');
      if (!host) return null;
      const labelAttr = (host.getAttribute('label') || '').toLowerCase();
      if (!labelAttr.startsWith('page title')) return null;
      const input = host.shadowRoot?.querySelector('input');
      if (!input) return null;
      return { host, input };
    }

    function forceValue(host, input, val) {
      const nativeSet = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      nativeSet.call(input, val);
      input.dispatchEvent(new Event('input',  { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      const vp = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(host), 'value');
      if (vp?.set) vp.set.call(host, val);
      else host.value = val;
    }

    function findButton(labelText) {
      const buttonsHost = deepQuerySelector(document, 'd2l-activity-editor-buttons');
      if (!buttonsHost) return null;
      const buttons = buttonsHost.shadowRoot?.querySelectorAll('d2l-button');
      if (!buttons) return null;
      for (const btn of buttons) {
        if (btn.textContent?.trim().toLowerCase() === labelText.toLowerCase()) return btn;
      }
      return null;
    }

    // ---- visible flash on the input ----------------------------------
    // Pulses the field border+background so the restore is obvious.
    // Green = working correctly. If you ever see it stay orange/red
    // after the flash, something went wrong.

    function flashField(input, success = true) {
      const colour = success ? '#d4edda' : '#ffeeba'; // green-ish or amber
      const border  = success ? '#28a745' : '#ffc107';
      const original = {
        bg:     input.style.backgroundColor,
        border: input.style.borderColor,
        trans:  input.style.transition,
      };
      input.style.transition       = 'background-color 0.15s, border-color 0.15s';
      input.style.backgroundColor  = colour;
      input.style.borderColor      = border;

      setTimeout(() => {
        input.style.transition       = 'background-color 0.6s, border-color 0.6s';
        input.style.backgroundColor  = original.bg;
        input.style.borderColor      = original.border;
        setTimeout(() => {
          input.style.transition = original.trans;
        }, 650);
      }, 600);
    }

    // ---- restore: fight D2L re-reads for up to 2.5s -----------------

    function startRestore() {
      if (!originalTitle) { completeAction(); return; }
      restoreActive = true;

      const tf = getTitleField();
      if (!tf) { restoreActive = false; completeAction(); return; }

      const { host, input } = tf;

      forceValue(host, input, originalTitle);
      flashField(input, true);

      const pollInterval = setInterval(() => {
        if (!restoreActive) { clearInterval(pollInterval); return; }
        if (input.value !== originalTitle) {
          forceValue(host, input, originalTitle);
          flashField(input, true); // flash again each time D2L stomps it
        }
      }, 80);

      const observer = new MutationObserver(() => {
        if (!restoreActive) return;
        if (input.value !== originalTitle) {
          forceValue(host, input, originalTitle);
        }
      });

      observer.observe(input, {
        attributes: true,
        attributeFilter: ['value'],
        characterData: true,
        childList: true,
      });

      setTimeout(() => {
        restoreActive = false;
        clearInterval(pollInterval);
        observer.disconnect();
        const tf2 = getTitleField();
        if (tf2) {
          forceValue(tf2.host, tf2.input, originalTitle);
          flashField(tf2.input, true); // final confirmation flash
        }
        completeAction();
      }, 2500);
    }

    function completeAction() {
      if (pendingAction === 'save-and-close') {
        const btn = findButton('save and close');
        if (btn) btn.click();
      }
    }

    // ---- intercept Save and Save and Close ---------------------------

    document.addEventListener('click', function (e) {
      if (transformDone) return;
      const path = e.composedPath();
      for (const el of path) {
        if (el.tagName?.toLowerCase() === 'd2l-button') {
          const text = el.textContent?.trim().toLowerCase();
          if (text === 'save and close') {
            e.preventDefault();
            e.stopImmediatePropagation();
            pendingAction = 'save-and-close';
            const saveBtn = findButton('save');
            if (saveBtn) saveBtn.click();
            return;
          }
          if (text === 'save') {
            pendingAction = 'save';
            return;
          }
        }
      }
    }, true);

    // ---- fetch intercept ---------------------------------------------

    const originalFetch = window.fetch;
    window.fetch = async function (...args) {
      try {
        const req    = args[0];
        const isReq  = req instanceof Request;
        const url    = isReq ? req.url    : String(req);
        const method = isReq ? req.method : (args[1]?.method ?? 'GET');

        if (
          !transformDone &&
          url.includes('content.api.brightspace.com') &&
          url.includes('/files/') &&
          !url.includes('/commit') &&
          method.toUpperCase() === 'PATCH'
        ) {
          const bodyText = isReq ? await req.clone().text() : args[1]?.body;
          if (bodyText && bodyText.includes('name="title"')) {
            const titleMatch = bodyText.match(/(name="title"\r?\n\r?\n)([^\r\n-][^\r\n]*)/);
            if (titleMatch) {
              const currentTitle = titleMatch[2].trim();
              const newTitle     = buildSlug(currentTitle);

              if (newTitle && newTitle !== currentTitle) {
                originalTitle = currentTitle;
                const newBody = bodyText.replace(
                  /(name="title"\r?\n\r?\n)[^\r\n-][^\r\n]*/,
                  '$1' + newTitle
                );
                if (isReq) {
                  const headers = {};
                  req.headers.forEach((v, k) => headers[k] = v);
                  args[0] = new Request(url, {
                    method:      req.method,
                    headers:     headers,
                    body:        newBody,
                    credentials: req.credentials,
                    mode:        req.mode,
                  });
                } else {
                  args[1] = { ...args[1], body: newBody };
                }

                transformDone = true;

                return originalFetch.apply(this, args).then(response => {
                  if (response.ok) {
                    setTimeout(() => startRestore(), 800);
                  } else {
                    // Save failed — flash amber so it's obvious
                    const tf = getTitleField();
                    if (tf) flashField(tf.input, false);
                  }
                  return response;
                });

              } else {
                transformDone = true;
              }
            }
          }
        }
      } catch (_) {
        // pass through unchanged
      }

      return originalFetch.apply(this, args);
    };

    // ---- clear "Untitled" default on load ----------------------------

    function clearDefaultTitle() {
      const tf = getTitleField();
      if (!tf) return false;
      const { host, input } = tf;
      if (input.dataset.datedCleared) return true;
      input.dataset.datedCleared = '1';
      const current = input.value.trim();
      if (current && current.toLowerCase() !== 'untitled' && !alreadyDated(current)) return true;
      forceValue(host, input, '');
      return true;
    }

    let tries = 0;
    const wait = setInterval(() => {
      if (clearDefaultTitle() || ++tries > 40) clearInterval(wait);
    }, 300);
  }

  // ─── FOLDED IN: EDIT PAGE FILENAME & MANAGE FILES ──────────────────────
  // Originally the standalone "Edit Page Filename & Manage Files" userscript.
  // On existing pages, reads the topic id from the URL, GETs the documented
  // content-topic endpoint, and shows the real backend filename next to the
  // title field, with "Manage Files" and "Public Files" buttons. Ported
  // verbatim aside from removing its own IIFE wrapper.
  function initFilenameDisplayAndManageFiles() {
    // ============================================================
    // CONFIG  — if D2L changes something, this is the only place to edit
    // ============================================================
    const CFG = {
      // documented LE API. 'unstable' matches what this instance's UI uses;
      // pin to a number (e.g. '1.74') if you ever want it fixed.
      leVersion: 'unstable',
      versionsEndpoint: '/d2l/api/le/versions/',
      topicEndpoint: (ou, ver, topicId) =>
        `/d2l/api/le/${ver}/${ou}/content/topics/${topicId}`,

      titleHostSelector: 'd2l-input-text#content-title',
      titleLabelPrefix: 'page title',           // guards against grabbing the wrong input
      editorSelector: 'd2l-activity-content-editor',

      idResolveTimeoutMs: 6000,                  // fail loud after this if no id found
      genericNames: [
        'untitled', 'summary', 'overview', 'introduction', 'intro',
        'page', 'content', 'new-page', 'topic', 'lesson', 'module',
      ],
    };

    // Shared with the companion "Manage Files Locator" (now runManageFilesLocator()
    // in this same file). Must match there.
    const HANDOFF_KEY = 'd2l-mf-target';

    // ============================================================
    // STATE
    // ============================================================
    let state = null;
    function freshState() {
      return {
        ou: null,
        topicId: null,
        filename: null,
        path: null,         // full enforced path incl. folders, handed to Manage Files
        fetchedFor: null,   // topicId we already looked up (dedupe)
      };
    }
    // ============================================================
    // GUARD — skip new-page contexts where no topic file exists yet
    // ============================================================
    function isNewPageContext() {
      // 1) URL flag — D2L sets this when creating a brand-new topic
      if (/[?&]isNew=true/i.test(location.search)) return true;

      // 2) "New Page" heading — present when the editor opens for a
      //    not-yet-saved HTML page. We avoid fragile IDs/classes and
      //    instead walk the shadow DOM to find the <h1> inside the
      //    navigation component, then test its text content.
      const navHost = deepQuerySelector(document, 'd2l-labs-navigation-immersive');
      if (navHost) {
        // The h1 may be in light DOM children or inside a shadow slot
        const h1 = navHost.querySelector('h1')
          ?? (navHost.shadowRoot && navHost.shadowRoot.querySelector('h1'));
        if (h1 && h1.textContent.trim() === 'New Page') return true;
      }
      return false;
    }
    // ============================================================
    // URL / ID RESOLUTION
    // ============================================================
    function getOu() {
      const m = location.href.match(/[?&]ou=(\d+)/);
      if (m) return m[1];
      const m2 = location.pathname.match(/\/lessons\/(\d+)\//);
      if (m2) return m2[1];
      const m3 = location.pathname.match(/\/(\d+)\//);
      return m3 ? m3[1] : null;
    }

    // topic id from the URL. Two shapes, both reliable:
    //   content view: /lessons/{ou}/topics/{id}
    //   edit view:    /lessons/{ou}/edit/{activityId}/loadActivity/file/{topicId}
    // The trailing file/{id} IS the topic id (confirmed: /topics/57361 == file/57361).
    function topicIdFromLocation() {
      const edit = location.pathname.match(/\/loadActivity\/file\/(\d+)/);
      if (edit) return edit[1];
      const view = location.pathname.match(/\/topics?\/(\d+)(?:$|\/|\?)/);
      return view ? view[1] : null;
    }

    function isEditableContext() {
      if (document.querySelector(CFG.editorSelector)) return true;
      return /\/(topics?|edit)\//.test(location.pathname);
    }

    // ============================================================
    // We keep a private, un-wrappable reference to the real fetch so our
    // own GET can't be intercepted or broken by the SPA reassigning fetch.
    // ============================================================
    const _fetch = window.fetch.bind(window);

    // ============================================================
    // AUTHORITATIVE LOOKUP: documented GET → Url → filename
    // ============================================================
    let cachedVersion = null;
    async function resolveVersion() {
      if (cachedVersion) return cachedVersion;
      if (CFG.leVersion && CFG.leVersion !== 'auto') { cachedVersion = CFG.leVersion; return cachedVersion; }
      try {
        const r = await _fetch(CFG.versionsEndpoint, { credentials: 'include' });
        const arr = await r.json();
        const le = Array.isArray(arr) ? arr.find(x => x.ProductCode === 'LE') || arr[0] : null;
        cachedVersion = (le && le.LatestVersion) || 'unstable';
      } catch (_) {
        cachedVersion = 'unstable';
      }
      return cachedVersion;
    }

    function parseTopic(data) {
      if (!data || typeof data !== 'object') return null;
      // 1) classic ContentObject — the clean, plaintext path
      if (typeof data.Url === 'string' && /\.(html?|htm)(\?|$)/i.test(data.Url)) {
        return fromPath(data.Url);
      }
      // 2) content-service shape — name is plaintext; path is a bonus only
      if (data.properties && data.properties.name) {
        return { filename: data.properties.name, path: data.properties.name };
      }
      // 3) last resort: scan for any .html path
      const hit = scanForHtml(data);
      return hit ? fromPath(hit) : null;
    }

    function fromPath(rawPath) {
      const clean = String(rawPath).split('?')[0];
      let last = clean.split('/').filter(Boolean).pop() || clean;
      try { last = decodeURIComponent(last); } catch (_) { /* keep raw */ }
      return { filename: last, path: clean };
    }

    function scanForHtml(obj, depth = 0) {
      if (depth > 6 || !obj || typeof obj !== 'object') return null;
      for (const v of Object.values(obj)) {
        if (typeof v === 'string' && /\.(html?|htm)(\?|$)/i.test(v)) return v;
        if (v && typeof v === 'object') {
          const r = scanForHtml(v, depth + 1);
          if (r) return r;
        }
      }
      return null;
    }

    async function runDetection() {
      if (!state || !state.ou || !state.topicId) return;
      if (state.fetchedFor === state.topicId) return;   // already done/in-flight
      state.fetchedFor = state.topicId;

      try {
        const ver = await resolveVersion();
        const url = CFG.topicEndpoint(state.ou, ver, state.topicId);
        const res = await _fetch(url, {
          credentials: 'include',
          headers: { 'Accept': 'application/json' },
        });
        if (!res.ok) { showError(`lookup failed (HTTP ${res.status})`); return; }
        const parsed = parseTopic(await res.json());
        if (parsed) {
          state.filename = parsed.filename;
          state.path = parsed.path;
          injectLabel();
        } else {
          showError('filename not in response');
        }
      } catch (e) {
        showError('lookup error');
      }
    }

    // ============================================================
    // DOM — label injection
    // ============================================================
    function deepQuerySelector(root, selector) {
      const found = root.querySelector(selector);
      if (found) return found;
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) {
          const r = deepQuerySelector(el.shadowRoot, selector);
          if (r) return r;
        }
      }
      return null;
    }

    // Same traversal, but collect every match across open shadow roots.
    function deepQuerySelectorAll(root, selector, acc = []) {
      for (const el of root.querySelectorAll(selector)) acc.push(el);
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) deepQuerySelectorAll(el.shadowRoot, selector, acc);
      }
      return acc;
    }

    function labelMatches(el) {
      return (el.getAttribute('label') || '').toLowerCase().startsWith(CFG.titleLabelPrefix);
    }

    // Defense-in-depth: id and label are robust against DIFFERENT failures, so we
    // try them in confidence order rather than requiring both.
    //   1) id + label agree            → original strict match, most confident
    //   2) label-only (any input)      → survives the #content-title id being renamed
    //   3) id-only                     → survives the label changing / a non-English instance
    function getTitleHost() {
      const tag = CFG.titleHostSelector.split('#')[0];   // 'd2l-input-text'
      const byId = deepQuerySelector(document, CFG.titleHostSelector);

      if (byId && labelMatches(byId)) return byId;                 // 1
      const byLabel = deepQuerySelectorAll(document, tag).find(labelMatches);
      if (byLabel) return byLabel;                                 // 2
      return byId || null;                                         // 3
    }

    function isGeneric(name) {
      return CFG.genericNames.some(w => name.toLowerCase().includes(w));
    }
    function isDateSlug(name) { return /\d{8}/.test(name); }

    function stripPrefix(p, fallback) {
      const s = String(p || fallback || '')
        .split('?')[0]
        .replace(/^https?:\/\/[^/]+/, '')
        .replace(/^.*\/enforced\/\d+-[^/]+\//, '')
        .replace(/^.*\/enforced\/\d+\//, '')
        .replace(/^\/content\/[^/]+\//, '');
      return s || fallback;
    }

    // Remove every label we may have placed — in BOTH the light DOM and the title
    // host's shadow root. The label lives INSIDE the component's shadow root, so a
    // plain document.querySelectorAll misses it (that was a real dedupe blind spot).
    function removeAllLabels(host) {
      document.querySelectorAll('#d2l-filename-display').forEach(el => el.remove());
      const root = host && host.getRootNode && host.getRootNode();
      if (root && root !== document && root.querySelectorAll) {
        root.querySelectorAll('#d2l-filename-display').forEach(el => el.remove());
      }
    }

    // Idempotent: clears any existing label (incl. shadow-root orphans) and
    // recreates exactly one as the LIVE host's next sibling, in the host's own
    // document so it lands in the correct (shadow) tree.
    function ensureContainer() {
      const host = getTitleHost();
      if (!host) return null;
      removeAllLabels(host);
      const el = (host.ownerDocument || document).createElement('div');
      el.id = 'd2l-filename-display';
      host.insertAdjacentElement('afterend', el);
      return el;
    }

    // ============================================================
    // KEEP-ALIVE — the title component <d2l-activity-content-editor-title> is
    // re-rendered/replaced during load (confirmed via lifecycle diagnostic), which
    // destroys its shadow root and any label we injected into it. A one-shot inject
    // loses that race → the label flashes and vanishes. So we watch the DOM and
    // re-attach the resolved label whenever it goes missing from the LIVE host's
    // root. Existence check is cheap and prevents needless churn.
    // ============================================================
    function labelHealthy() {
      const host = getTitleHost();
      if (!host) return true;                  // no host yet → nothing to maintain
      const root = host.getRootNode();
      return !!(root && root.querySelector && root.querySelector('#d2l-filename-display'));
    }

    function maintainLabel() {
      if (labelHealthy()) return;
      if (state && state.filename) injectLabel();   // restore the resolved label
      else if (state) showLoading();                // or the placeholder, pre-resolution
    }

    let maintainScheduled = false;
    function scheduleMaintain() {
      if (maintainScheduled) return;
      maintainScheduled = true;
      setTimeout(() => { maintainScheduled = false; maintainLabel(); }, 120);
    }

    function installKeepAlive() {
      if (installKeepAlive.done) return;            // once per page
      installKeepAlive.done = true;
      new MutationObserver(scheduleMaintain)
        .observe(document.documentElement, { childList: true, subtree: true });
    }

    function baseStyle(el, bg, fg, border) {
      el.style.cssText = `
        font-size:0.75rem;font-family:inherit;margin-top:5px;padding:3px 8px;
        border-radius:4px;display:inline-flex;align-items:center;gap:6px;
        background:${bg};color:${fg};border:1px solid ${border};
        user-select:text;flex-wrap:wrap;`;
    }

    function showLoading() {
      // never replace an already-resolved label with a placeholder
      if (state && state.filename) return;
      const el = ensureContainer();
      if (!el) return;
      baseStyle(el, '#f8f8f8', '#888', '#e0e0e0');
      el.textContent = '📄 detecting filename…';
    }

    function showError(msg) {
      try { console.warn('[D2L-FN]', msg, '|', location.href); } catch (_) {}
      const el = ensureContainer();
      if (!el) return;
      baseStyle(el, '#fdecea', '#a33', '#f5c2c0');
      el.textContent = `⚠️ ${msg}`;
    }

    function injectLabel() {
      const host = getTitleHost();
      if (!host || !state || !state.filename) return;
      const el = ensureContainer();
      if (!el) return;

      const name = state.filename;
      const warn = isGeneric(name) && !isDateSlug(name);
      const display = stripPrefix(state.path, name);
      baseStyle(el, warn ? '#fff3cd' : '#f0f4f8', warn ? '#856404' : '#4a5568', warn ? '#ffc107' : '#cbd5e0');
      el.title = state.path || name;

      el.innerHTML = `
        <span>${warn ? '⚠️' : '📄'}</span>
        <span><strong style="font-weight:600">filename:</strong>
          <span style="font-family:monospace">${escapeHtmlLocal(display)}</span></span>
        ${warn ? `<span style="font-size:0.7rem;opacity:0.75">(generic name)</span>` : ''}
        <a href="#" id="d2l-manage-files-link" title="Open Manage Files and highlight this file"
          style="margin-left:6px;padding:2px 7px;border-radius:3px;
          background:${warn ? '#fff0b3' : '#e2e8f0'};color:${warn ? '#7c5a00' : '#2b4a7a'};
          border:1px solid ${warn ? '#f0c040' : '#a0aec0'};font-size:0.7rem;
          text-decoration:none;white-space:nowrap;">🗂️ Manage Files</a>
        <a href="#" id="d2l-public-files-link" title="Open Public Files"
          style="margin-left:4px;padding:2px 7px;border-radius:3px;
          background:#e6ffed;color:#1a5c2e;
          border:1px solid #7bc99a;font-size:0.7rem;
          text-decoration:none;white-space:nowrap;">🌐 Public Files</a>`;

      el.querySelector('#d2l-manage-files-link').addEventListener('click', e => {
        e.preventDefault();
        openManageFiles(name, state.path || name);
      });
        el.querySelector('#d2l-public-files-link').addEventListener('click', e => {
        e.preventDefault();
        const url = 'https://brightspace.rcpi.ie/d2l/lp/manageFiles/main.d2l?g=1&ou=6606';
        const w = 1100, h = 700;
        const left = Math.round((screen.width - w) / 2);
        const top = Math.round((screen.height - h) / 2);
        const popup = window.open(url, 'd2l_public_files_popup',
          `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`);
        if (!popup) window.open(url, '_blank');
      });
    }

    // Locally named to avoid any ambiguity with the block-builder's own
    // top-level escapeHtml() elsewhere in this file — behaviour is identical.
    function escapeHtmlLocal(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    // ============================================================
    // HANDOFF — write the target, open the popup. runManageFilesLocator()
    // (matched on the Manage Files URL, at the top of this file) reads the
    // target on load.
    // We always open fresh so the Locator's on-load handler re-fires every
    // click; the named window simply reloads.
    // ============================================================
    // ⚠️ PAIRED PATH: this must stay in sync with the manageFiles @match at
    // the top of this file, and with the pathname check that dispatches to
    // runManageFilesLocator(). If D2L ever moves this tool, update all of
    // them — otherwise this opens a page the locator branch isn't watching.
    function manageFilesUrl() {
      return `/d2l/lp/manageFiles/main.d2l?ou=${encodeURIComponent(state.ou)}`;
    }

    function openManageFiles(filename, fullPath) {
      try {
        localStorage.setItem(HANDOFF_KEY, JSON.stringify({
          path: fullPath,
          filename,
          ou: state.ou,
          ts: Date.now(),
        }));
      } catch (_) { /* private mode / quota — popup still opens, just no auto-jump */ }

      const url = manageFilesUrl();
      const w = 1100, h = 700;
      const left = Math.round((screen.width - w) / 2);
      const top = Math.round((screen.height - h) / 2);
      const popup = window.open(url, 'd2l_manage_files_popup',
        `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`);
      if (!popup) window.open(url, '_blank');   // popup blocked → plain tab
    }

    // ============================================================
    // ORCHESTRATION + SPA navigation handling
    // ============================================================
    let runToken = 0;
    let activeInterval = null;

    function start() {
      if (!isEditableContext()) return;
      if (isNewPageContext()) return;
      installKeepAlive();                  // re-attach the label across component re-renders
      const myToken = ++runToken;          // only the latest start() stays live
      if (activeInterval) clearInterval(activeInterval);

      state = freshState();
      state.ou = getOu();
      state.topicId = topicIdFromLocation();

      // wait for the title field, show a placeholder, kick the lookup
      let tries = 0;
      activeInterval = setInterval(() => {
        if (myToken !== runToken) { clearInterval(activeInterval); return; }
        const host = getTitleHost();
        if (host) {
          clearInterval(activeInterval);
          if (!state.topicId) { showError('no topic id in URL'); return; }
          if (!state.filename) showLoading();
          runDetection();
          setTimeout(() => {
            if (myToken !== runToken) return;
            const el = document.getElementById('d2l-filename-display');
            if (el && !state.filename) showError('lookup timed out');
          }, CFG.idResolveTimeoutMs);
        } else if (++tries > 60) {
          clearInterval(activeInterval);
        }
      }, 250);
    }

    // Re-run only if the user navigates to a genuinely different topic.
    let lastTopicId = null;
    function onNav() {
      const id = topicIdFromLocation();
      if (!id || id === lastTopicId) return;   // same page / no real change → do nothing
      lastTopicId = id;
      removeAllLabels(getTitleHost());
      if (isNewPageContext()) return;
      start();
    }
    window.addEventListener('popstate', onNav);

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { lastTopicId = topicIdFromLocation(); start(); });
    } else {
      lastTopicId = topicIdFromLocation();
      start();
    }
  }

  // ─── FOLDED IN: MANAGE FILES LOCATOR (popup) ───────────────────────────
  // Originally the standalone "D2L Manage Files Locator" script. Runs
  // inside the Manage Files popup (dispatched to at the very top of this
  // file). Reads the target path handed off via localStorage, scrolls the
  // legacy YUI file list (lazy-loaded), navigates into subfolders if
  // needed, and highlights the matching file. Ported verbatim aside from
  // removing its own IIFE wrapper.
  function runManageFilesLocator() {
    // ============================================================
    // CONFIG  — confirmed selectors for this instance. The only place
    // to edit if D2L changes the Manage Files (legacy YUI) markup.
    // ============================================================
    const CFG = {
      mf: {
        // First-try class for the scrollable file-list pane. If D2L renames it,
        // getScroller() falls back to anchoring on the rows and climbing to the
        // nearest real scroll container — see getScroller().
        scroller: '.dsl_p_m',
        rowCheckbox: 'input[name="z_o_s"]',     // value = full enforced path (folders end in /)
      },
    };

    // Shared with initFilenameDisplayAndManageFiles() above. Must match there.
    const HANDOFF_KEY = 'd2l-mf-target';

    // Belt-and-suspenders only: the real safety is consume-on-read below.
    // The popup loads in well under a second, so this is never hit in the
    // normal flow; it just stops us acting on a stale leftover after a crash.
    const MAX_AGE_MS = 10 * 60 * 1000;          // 10 minutes

    const sleep = ms => new Promise(r => setTimeout(r, ms));

    // ============================================================
    // PATH HELPERS
    // ============================================================
    function stripPrefix(p, fallback) {
      const s = String(p || fallback || '')
        .split('?')[0]
        .replace(/^https?:\/\/[^/]+/, '')
        .replace(/^.*\/enforced\/\d+-[^/]+\//, '')
        .replace(/^.*\/enforced\/\d+\//, '')
        .replace(/^\/content\/[^/]+\//, '');
      return s || fallback;
    }

    function folderInfo(path, fallback) {
      const rel = stripPrefix(path, fallback);
      const parts = rel.split('/').filter(Boolean);
      const filename = parts.pop() || fallback;
      return { folders: parts, filename };
    }

    // ============================================================
    // BANNER
    // ============================================================
    function makeBanner(pdoc, text) {
      pdoc.getElementById('d2l-tamper-banner')?.remove();
      const b = pdoc.createElement('div');
      b.id = 'd2l-tamper-banner';
      b.style.cssText = `position:fixed;top:0;left:0;right:0;z-index:99999;background:#fef3c7;
        border-bottom:2px solid #f59e0b;padding:8px 16px;font-family:sans-serif;font-size:13px;
        display:flex;align-items:center;gap:10px;color:#78350f;box-sizing:border-box;`;
      b.innerHTML = `<span>📄</span><span id="d2l-tamper-banner-text"></span>
        <button type="button" style="margin-left:auto;background:none;border:1px solid #f59e0b;
        border-radius:4px;padding:2px 8px;cursor:pointer;color:#78350f;font-size:12px;">✕</button>`;
      b.querySelector('#d2l-tamper-banner-text').textContent = text;
      b.querySelector('button').addEventListener('click', () => b.remove());
      pdoc.body.insertAdjacentElement('afterbegin', b);
      return b;
    }
    function setBanner(b, t) { const s = b?.querySelector('#d2l-tamper-banner-text'); if (s) s.textContent = t; }
    // Failure path: show it in the banner AND leave a greppable console breadcrumb,
    // so a problem months from now can be filtered from the console (it never fires
    // on success).
    function setFail(b, t) { setBanner(b, t); try { console.warn('[D2L-MF]', t, '|', location.href); } catch (_) {} }

    // ============================================================
    // ⚠️ DOM-DRIVEN SECTION (fragile) — drives the legacy Manage Files DOM,
    // so this is the part most likely to need future patching. Logic is
    // unchanged from the original; it just runs against this popup's own
    // `document` instead of reaching across `window.opener`.
    // ============================================================
    // Navigate into each path segment in turn. A folder opens via a delegated JS
    // click handler on its name link (href is "javascript://", onclick is null) —
    // so we must dispatch a real click on that <a>.
    //
    // Fragility note: we anchor on the STICKIEST signals, not YUI classes —
    //   • find the folder by its z_o_s checkbox value ending in /{segment}/  (the
    //     form-name + enforced-path contract), scrolling to load it if needed;
    //   • pick the link by matching the anchor whose visible text == the folder
    //     name (locale-independent — the name is our data). Name-cell/class and
    //     "first anchor in row" are fallbacks only.
    async function navFolders(pdoc, folders, banner) {
      for (const seg of folders) {
        setBanner(banner, `Opening folder: ${seg}`);
        const row = await findFolderRow(pdoc, seg, banner);
        if (!row) { setFail(banner, `Could not find folder "${seg}" — is it spelled exactly as in the path?`); return false; }

        const link = folderLink(row, seg);
        if (!link) { setFail(banner, `Folder "${seg}" row has no clickable name link — the Manage Files layout may have changed.`); return false; }

        const before = listingSignature(pdoc);
        link.scrollIntoView({ block: 'center' });
        await sleep(120);
        link.click();                      // delegated handler navigates the listing

        const changed = await waitForListingChange(pdoc, before);
        if (!changed) { setFail(banner, `Clicked folder "${seg}" but the list never changed — folder navigation may have changed.`); return false; }
      }
      return true;
    }

    // Scroll-find the folder row whose z_o_s value ends in /{segment}/.
    async function findFolderRow(pdoc, seg, banner) {
      const want = '/' + seg.toLowerCase() + '/';
      const find = () => {
        for (const cb of pdoc.querySelectorAll(CFG.mf.rowCheckbox)) {
          if ((cb.value || '').toLowerCase().endsWith(want)) return cb.closest('tr');
        }
        return null;
      };
      let row = find();
      if (row) return row;
      let prevH = -1, prevN = -1, stuck = 0;
      for (let i = 0; i < 120 && !row; i++) {
        const sc = getScroller(pdoc);
        const n = pdoc.querySelectorAll(CFG.mf.rowCheckbox).length;
        setBanner(banner, `Finding folder ${seg}… (${n} rows)`);
        sc.scrollTop = sc.scrollHeight;
        await sleep(i < 5 ? 600 : 400);
        row = find();
        const grew = sc.scrollHeight !== prevH || n !== prevN;
        if (!grew) { if (++stuck >= 4) break; } else { stuck = 0; }
        prevH = sc.scrollHeight; prevN = n;
      }
      return row || find();
    }

    // Confidence order: visible text == folder name → Name-cell link → first <a>.
    function folderLink(row, seg) {
      if (!row) return null;
      const anchors = Array.from(row.querySelectorAll('a'));
      const byText = anchors.find(a => (a.textContent || '').trim().toLowerCase() === seg.toLowerCase());
      if (byText) return byText;
      const nameCell = row.querySelector('td[class*="col-Name"], td[headers*="Name"]');
      const nameLink = nameCell && nameCell.querySelector('a');
      return nameLink || anchors[0] || null;
    }

    // A cheap fingerprint of the current listing — count + first/last row value.
    // Changes when we navigate into a folder (the whole table reloads).
    function listingSignature(pdoc) {
      const v = Array.from(pdoc.querySelectorAll(CFG.mf.rowCheckbox)).map(cb => cb.value || '');
      return v.length + '|' + (v[0] || '') + '|' + (v[v.length - 1] || '');
    }

    // Wait for the listing to change from `before`, then settle.
    async function waitForListingChange(pdoc, before) {
      const start = Date.now(); let last = null, stable = 0;
      while (Date.now() - start < 8000) {
        const sig = listingSignature(pdoc);
        if (sig !== before) {
          if (sig === last) { if (++stable >= 3) return true; } else { stable = 0; last = sig; }
        }
        await sleep(200);
      }
      return false;
    }

    async function findRowAutoScroll(pdoc, name, banner) {
      let prevH = -1, prevRows = -1, stuck = 0;
      for (let i = 0; i < 120; i++) {
        let row = findRowNow(pdoc, name);
        if (row) return row;
        const sc = getScroller(pdoc);
        if (!sc) { await sleep(500); continue; }

        const rows = pdoc.querySelectorAll(CFG.mf.rowCheckbox).length;
        setBanner(banner, `Loading file list… (${rows} so far)`);

        sc.scrollTop = sc.scrollHeight;
        await sleep(i < 5 ? 700 : 450);
        row = findRowNow(pdoc, name); if (row) return row;

        // stop when neither the height nor the row count grows across a few tries
        const grew = sc.scrollHeight !== prevH || rows !== prevRows;
        if (!grew) { if (++stuck >= 4) break; } else { stuck = 0; }
        prevH = sc.scrollHeight; prevRows = rows;
      }
      return findRowNow(pdoc, name);
    }

    // Try the declared class first (fast, exact). If it's gone — or it isn't
    // actually the scrolling element — anchor on something stable (the rows,
    // matched by their form `name`) and climb to the nearest ancestor that
    // genuinely scrolls. Class is a convenience; structure is the safety net.
    function isScrollable(el, view) {
      if (!el || el.nodeType !== 1) return false;
      const oy = view.getComputedStyle(el).overflowY;
      return (oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 50;
    }

    function getScroller(pdoc) {
      const view = pdoc.defaultView || window;

      // 1) AUTHORITATIVE — the scroll container that actually HOLDS the file rows.
      //    This page has several .dsl_p_m panes and more than one of them scrolls
      //    (the folder-tree pane is a scrollable decoy), so picking "the first
      //    .dsl_p_m that scrolls" grabs the wrong one. Anchor on a row and climb to
      //    its nearest scrolling ancestor — that is, by definition, the file list.
      const anchor = pdoc.querySelector(CFG.mf.rowCheckbox);
      const start = anchor ? (anchor.closest('table') || anchor) : null;
      for (let el = start; el; el = el.parentElement) {
        if (isScrollable(el, view)) return el;
      }

      // 2) declared class, but only a pane that BOTH contains rows AND scrolls
      for (const pane of pdoc.querySelectorAll(CFG.mf.scroller)) {
        if (pane.querySelector(CFG.mf.rowCheckbox) && isScrollable(pane, view)) return pane;
      }

      // 3) last resorts: any declared pane, then the page itself
      return pdoc.querySelector(CFG.mf.scroller) || pdoc.scrollingElement || pdoc.documentElement;
    }

    // Checkbox value is a TYPE-PREFIXED full enforced path, e.g.
    //   d_/content/enforced/{ou}-{course}/banners/      (folder — trailing slash)
    //   f_/content/enforced/{ou}-{course}/Lesson X.html (file — no trailing slash)
    // We match on the path ENDING in our filename, so the d_/f_ prefix and any
    // leading folders are irrelevant, and spaces/parens are handled exactly.
    function findRowNow(pdoc, name) {
      const lower = name.toLowerCase();
      for (const cb of pdoc.querySelectorAll(CFG.mf.rowCheckbox)) {
        const val = (cb.value || '').replace(/\/+$/, '');   // trim trailing slash
        if (val.toLowerCase().endsWith('/' + lower) || val.toLowerCase() === lower) {
          return cb.closest('tr');
        }
      }
      return null;
    }

    function highlight(pdoc, row) {
      row.style.background = '#fff9c4';
      row.style.outline = '2px solid #f59e0b';
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      const cb = row.querySelector('input[type="checkbox"]');
      if (cb) cb.checked = true;
    }

    // ============================================================
    // ENTRY — read the handoff (one-shot), then locate.
    // ============================================================
    function readTarget() {
      let raw;
      try { raw = localStorage.getItem(HANDOFF_KEY); } catch (_) { return null; }
      if (!raw) return null;
      // consume immediately so a stray reload/manual open never re-triggers
      try { localStorage.removeItem(HANDOFF_KEY); } catch (_) {}
      let t;
      try { t = JSON.parse(raw); } catch (_) { return null; }
      if (!t || !t.filename) return null;
      if (t.ts && (Date.now() - t.ts) > MAX_AGE_MS) return null;   // stale leftover
      return t;
    }

    async function run(target) {
      const { folders, filename } = folderInfo(target.path, target.filename);
      const banner = makeBanner(document, `Looking for ${filename}…`);
      try {
        const navOk = await navFolders(document, folders, banner);
        if (!navOk) return;             // banner already names the folder that failed
        setBanner(banner, 'Scanning file list…');
        const row = await findRowAutoScroll(document, filename, banner);
        if (row) {
          highlight(document, row);
          setBanner(banner, `Highlighted: ${filename} — use the ⌄ arrow to rename`);
        } else {
          // Distinguish the two very different failures: we COULD read the list but
          // the name isn't here (a name/location problem — the common case), versus
          // we couldn't read any rows at all (the Manage Files tool likely changed).
          const rows = document.querySelectorAll(CFG.mf.rowCheckbox).length;
          if (rows > 0) {
            setFail(banner, `Scanned ${rows} item(s) in this folder — none named "${filename}". Check the exact name and extension.`);
          } else {
            setFail(banner, `Couldn't read any files here — the folder may be empty, or the Manage Files list structure has changed.`);
          }
        }
      } catch (e) {
        setFail(banner, `Stopped: an error occurred while scanning the file list.`);
        try { console.warn('[D2L-MF] exception', e); } catch (_) {}
      }
    }

    function init() {
      const target = readTarget();
      if (!target) return;            // opened manually / no fresh handoff → stay quiet
      run(target);
    }

    if (document.body) init();
    else document.addEventListener('DOMContentLoaded', init, { once: true });
  }

  // ─── BLOCK COMMENTS ─────────────────────────────────────────────────────────
  // Comments made in view mode (Audit Toolkit), highlighted over the editor.
  function initBlockComments() {
    if (!S || !S.createBlockComments) return;
    const comments = S.createBlockComments({
      uiDoc: document,
      say: m => toast(m, /fail|could not/i.test(m) ? 'error' : 'success'),
      getDoc: () => (syncTinyRefs() ? tinyDoc : null),
      getPage: () => {
        const url = S.editUrlToViewUrl(location.pathname);
        const key = url && S.topicKeyFromViewUrl(url);
        if (!key) return null;
        const h1 = tinyDoc && tinyDoc.body && tinyDoc.body.querySelector('h1');
        return { key, url, title: ((h1 && h1.textContent) || document.title || '').replace(/\s+/g, ' ').trim() };
      },
      frame: () => (tinyFrame && tinyFrame.isConnected ? frameBox() : null),
      locate: (el, label) => { syncTinyRefs(); showAuditIssue(el, label, false); },
      reveal: () => { setMinimized(false); showTab('comments'); },
    });
    comments.mount(document.getElementById('bb-tk-comments'));
  }

  // ─── INIT ───────────────────────────────────────────────────────────────────
  function init() {
    buildPanel();
    initBlockComments();
    attachIconSwapListener();
    attachMutationObserver();
    attachEditorListeners();
    checkAuditHandoff();
    // A scan in another tab updates the banner and the Audit tab straight away.
    window.addEventListener('storage', e => {
      if (!e.key || !e.key.startsWith('rcpi-audit:')) return;
      checkAuditHandoff();
      if (activeTab() === 'audit') refreshAuditList();
    });

    // Auto-snapshot the editor's opening state once it's available, and show the
    // initial word count. The snapshot gives a per-session restore point.
    if (tinyDoc) {
      takeSnapshot('auto');
      updateWordCount();
    }

    // Poll for editor changes — D2L can swap the active editor (e.g. after save)
    // syncTinyRefs() is cheap so polling every 3s is fine
    let snapshottedOnce = !!tinyDoc;
    setInterval(() => {
      const prevDoc = tinyDoc;
      if (syncTinyRefs() && tinyDoc !== prevDoc) {
        // Editor was replaced — re-attach listeners
        attachIconSwapListener();
        attachMutationObserver();
        attachEditorListeners();
        refreshComponentList();
        scheduleAudit();
        // first time the editor becomes available (if it wasn't at startup),
        // take the opening auto-snapshot.
        if (!snapshottedOnce && tinyDoc) { takeSnapshot('auto'); snapshottedOnce = true; }
        updateWordCount();
      }
    }, 3000);
  }

  waitForTinyMCE(init);

})();