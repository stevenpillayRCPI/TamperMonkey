// ==UserScript==
// @name         RCPI Brightspace Audit Toolkit
// @namespace    rcpi-content-audit
// @description  View-mode content audit: WCAG a11y report, broken link/image checker, URL lint, DOI/PMID citation report, copyright/H5P image audit. Read-only — this script never writes to page or editor content; see the Edit Toolkit for fixes.
// @match        https://brightspace.rcpi.ie/*
// @version      5.1.0
// @require      https://raw.githubusercontent.com/stevenpillayRCPI/TamperMonkey/refs/heads/main/rcpi-shared-core.js
// @updateURL    https://raw.githubusercontent.com/stevenpillayRCPI/TamperMonkey/refs/heads/main/audit-toolkit.user.js
// @downloadURL  https://raw.githubusercontent.com/stevenpillayRCPI/TamperMonkey/refs/heads/main/audit-toolkit.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const S = (typeof unsafeWindow !== 'undefined' && unsafeWindow.RCPIShared) ? unsafeWindow.RCPIShared : window.RCPIShared;
  if (!S) { console.error('[rcpi-audit] RCPIShared not loaded — check @require'); return; }

  // ─── VIEW TOOLBAR BUTTONS ───────────────────────────────────────────
  // Edit and Open in new tab, left of Add Existing / Create New. The toolbar
  // lives in the smart-curriculum iframe, so this runs from the top window
  // (before the view-path check, which excludes /topics/ URLs on top) and
  // polls because D2L re-renders and routes without reloading.
  function addViewToolbarButtons() {
    if (!/\/d2l\/le\/lessons\/\d+/i.test(location.pathname)) return;
    const frame = Array.from(document.querySelectorAll('iframe'))
      .find(f => /smart-curriculum/i.test(f.getAttribute('src') || ''));
    const doc = frame && frame.contentDocument;
    const anchor = doc && doc.querySelector('d2l-button.add-existing-btn');
    if (!anchor || anchor.parentNode.querySelector('.rcpi-view-btn')) return;

    const make = (label, onClick) => {
      const b = doc.createElement('button');
      b.className = 'rcpi-view-btn';
      b.type = 'button';
      b.title = label;
      b.textContent = label;
      b.style.cssText = 'margin-inline-end:6px;padding:2px 8px;font:600 11px/18px Lato,sans-serif;'
        + 'color:#494c4e;background:#e3e9f1;border:1px solid #cdd5dc;border-radius:4px;'
        + 'cursor:pointer;white-space:nowrap;vertical-align:middle;';
      b.addEventListener('click', onClick);
      return b;
    };
    // Edit drives D2L's own Options > Edit item, opening the menu first if
    // the item has not been rendered yet.
    const edit = make('Edit', () => {
      const item = () => doc.querySelector('d2l-menu-item#optEdit');
      if (item()) { item().click(); return; }
      const opener = doc.querySelector('d2l-button-icon.content-options-btn');
      if (opener) opener.click();
      setTimeout(() => {
        if (item()) item().click();
        else S.toast('Edit option not found for this page', document);
      }, 500);
    });
    const newTab = make('Open in new tab', async () => {
      // Open now, navigate after the lookup, so the popup blocker allows it.
      const tab = window.open('', '_blank');
      if (!tab) return;
      let target = location.href;
      const m = location.pathname.match(/\/lessons\/(\d+)\/topics\/(\d+)/);
      if (m) {
        try {
          const res = await fetch(`/d2l/api/le/unstable/${m[1]}/content/topics/${m[2]}`, { credentials: 'include' });
          const path = res.ok ? (await res.json()).Url : '';
          if (/^\/content\/.*\.html?($|\?)/i.test(path)) {
            const url = new URL(path, location.origin);
            url.searchParams.set('ou', m[1]);
            url.searchParams.set('d2l_body_type', '3');
            target = url.href;
          }
        } catch (e) { console.warn('[rcpi-audit] topic lookup failed', e); }
      }
      tab.location.href = target;
    });
    anchor.before(edit, newTab);
  }
  if (window.self === window.top) {
    setInterval(() => { try { addViewToolbarButtons(); } catch (e) {} }, 800);
  }

  // @match stays domain-wide (narrower patterns have silently failed to
  // match the real content-frame URL before) — decide per-page at runtime.
  // View mode ONLY. This script never mounts on an /edit/ URL.
  //
  // File topics render inside a content/enforced/*.html iframe nested in
  // the top lessons/topics shell — matched via the iframe's own URL below.
  // Unit pages (lessons/N/units/N) are also in scope; whether they render
  // through the same nested iframe or directly on the top-shell URL is
  // unconfirmed, so both are matched here. If the bar doesn't appear on a
  // unit page, check what the content iframe's own URL looks like there
  // and extend this pattern.
  function computeIsViewPath() {
    return /\/content\/enforced\/.*\.html/i.test(location.pathname)
      || /\/d2l\/le\/lessons\/\d+\/folders\/\d+/i.test(location.pathname)
      || /\/d2l\/le\/lessons\/\d+\/lessons\/\d+/i.test(location.pathname)
      || /\/d2l\/le\/lessons\/\d+\/units\/\d+/i.test(location.pathname);
  }
  if (!computeIsViewPath()) return;

  // ─── FEATURES / SETTINGS ────────────────────────────────────────────
  const SETTINGS_KEY = 'rcpi-audit-settings-v1';
  const DEFAULTS = {
    probeAutoRun: false,     // 404 probe fires network requests; opt-in
    citationsAutoRun: true,
    a11yAutoRun: true,
    originBadges: true,      // image origin badges on figures (author's browser only)
  };
  function loadSettings() {
    try { return Object.assign({}, DEFAULTS, JSON.parse(GM_getValue(SETTINGS_KEY, '{}'))); }
    catch { return Object.assign({}, DEFAULTS); }
  }
  function saveSettings(s) { GM_setValue(SETTINGS_KEY, JSON.stringify(s)); }
  let FEATURES = loadSettings();

  // ─── SNIPPET LOCATOR ─────────────────────────────────────────────────
  const LOCATE_SNIPPETS_KEY = 'rcpi-audit-locate-snippets-v1';
  function loadLocateSnippets() {
    try { return JSON.parse(GM_getValue(LOCATE_SNIPPETS_KEY, '[]')); }
    catch { return []; }
  }
  function saveLocateSnippets(list) { GM_setValue(LOCATE_SNIPPETS_KEY, JSON.stringify(list)); }
  function parseSnippets(text) {
    return text.split(/\r?\n---\r?\n/).map(s => s.trim()).filter(Boolean);
  }
  function normalizeHtml(html) { return html.replace(/\s+/g, ' ').trim(); }

  // D2L's Next-page control lives inside the same-origin smart-curriculum
  // iframe (nested in the top document), inside the shadow root of
  // <d2l-activity-navigation-iterators>, which is itself a component with
  // its own declarative shadow root wrapping the real <button> — an iframe
  // hop plus two shadow hops to reach a clickable node. Confirmed via
  // devtools; this is NOT present on /edit/ pages, so only wired into the
  // (view-mode) Audit Toolkit.
  function clickNextPageButton() {
    try {
      const curriculumFrame = Array.from(uiMountDoc.querySelectorAll('iframe'))
        .find(f => /smart-curriculum/i.test(f.getAttribute('src') || ''));
      const frameDoc = curriculumFrame && curriculumFrame.contentDocument;
      const host = frameDoc && frameDoc.querySelector('d2l-activity-navigation-iterators');
      const navBtn = host && host.shadowRoot && host.shadowRoot.getElementById('iteratorButtonNext');
      if (!navBtn) { S.toast('Next-page button not found on this page', uiMountDoc); return false; }
      const inner = navBtn.shadowRoot && navBtn.shadowRoot.querySelector('button');
      const clickTarget = inner || navBtn;
      if (clickTarget.disabled || navBtn.getAttribute('aria-disabled') === 'true') {
        S.toast('Already on the last page', uiMountDoc);
        return false;
      }
      clickTarget.click();
      return true;
    } catch (e) { S.toast('Could not click next page', uiMountDoc); return false; }
  }

  // For each snippet, find matching elements (assumes a clean copy of an
  // element's outerHTML) and keep only the most specific (deepest) match —
  // if a match's own subtree also contains a match, the outer one is
  // dropped so a giant ancestor doesn't win just because it also contains
  // the text. Flattens all snippets' matches together, tagged by which
  // snippet they came from, so callers can sort/step through in one list.
  function findSnippetMatches(snippets) {
    const allEls = Array.from(document.body.querySelectorAll('*'));
    const flat = [];
    snippets.forEach((snippet, i) => {
      const needle = normalizeHtml(snippet);
      if (!needle) return;
      const hits = allEls.filter(el => normalizeHtml(el.outerHTML).includes(needle));
      const specific = hits.filter(el => !hits.some(o => o !== el && el.contains(o)));
      specific.forEach(el => flat.push({ el, snippetIndex: i }));
    });
    // All rects read in the same pass, so plain viewport-top order is safe
    // even without adding scrollY back in.
    flat.sort((a, b) => a.el.getBoundingClientRect().top - b.el.getBoundingClientRect().top);
    return flat;
  }

  // UI mounts on the real top document — position:fixed inside a nested
  // content iframe only pins to that iframe's own viewport otherwise.
  const uiMountDoc = S.findTopSameOriginDoc();

  // Pages where the toolkit must not appear (Block Builder, Obesity designs).
  // Matched on the HTML file name, checked on this frame's URL (the content
  // iframe) and on the top document's URL.
  const EXCLUDED_PAGE_NAMES = ['designs-260603-hfep.html', 'rcpi-bs-block-builder.html'];
  function isExcludedPage() {
    const nameOf = w => {
      try { return decodeURIComponent(w.location.pathname.split('/').pop() || '').toLowerCase(); }
      catch (e) { return ''; }
    };
    const names = [nameOf(window)];
    try { names.push(nameOf(uiMountDoc.defaultView)); } catch (e) {}
    return names.some(n => EXCLUDED_PAGE_NAMES.includes(n));
  }
  function removePanel() {
    try { if (typeof clearOriginBadges === 'function') clearOriginBadges(); } catch (e) {}
    ['rcpi-audit-panel', 'rcpi-audit-minbar'].forEach(id => {
      const el = uiMountDoc.getElementById(id);
      if (el) el.remove();
    });
  }

  // ─── PLAIN WORDING ──────────────────────────────────────────────────
  // [message from the shared core, short plain title, how to fix it]. The
  // original message is still shown underneath as detail. A check with no
  // line here (e.g. a new custom check) shows its own message.
  const PLAIN = [
    [/missing alt attribute entirely/i, 'Image has no description', 'Add alternative text. If the image is only decoration, mark it as decorative.'],
    [/Decorative-looking image/i, 'Decorative image is not marked as decorative', 'Mark it as decorative.'],
    [/empty alt but src suggests/i, 'Check this image really is decoration', 'If it carries information, add a description.'],
    [/redundant phrase/i, 'Image description starts with "image of" or similar', 'Remove the opening words and describe what it shows.'],
    [/alt text is very long/i, 'Image description is very long', 'Keep it under 150 characters. Put longer detail in the text or a transcript.'],
    [/looks like a filename/i, 'Image description is a file name', 'Replace it with what the image shows.'],
    [/Duplicate alt text/i, 'Same description used on more than one image', 'Describe each image differently, unless they are identical.'],
    [/Image is very wide/i, 'Image file is larger than needed', 'Resize it before uploading.'],
    [/Link has no visible text/i, 'Link has no text', 'Add words that say where it goes.'],
    [/Non-descriptive link text/i, 'Link text does not say where it goes', 'Use the name of the page or document as the link text.'],
    [/bare URL/i, 'Link shows a web address as its text', 'Replace the address with a title.'],
    [/no file type in its text/i, 'File link does not say what type of file it is', 'Add the type to the link text, for example (PDF).'],
    [/verify the document itself/i, 'Check the linked file is accessible', 'Open the file and check its headings and image descriptions.'],
    [/opens in a new tab with no warning/i, 'Link opens a new tab without saying so', 'Add (opens in new tab) to the link text.'],
    [/Hardcoded Brightspace URL/i, 'Link points straight to a Brightspace address', 'Insert it as a Quicklink so it still works after a course copy.'],
    [/Broken fragment link/i, 'Link to a place on this page that does not exist', 'Fix or remove the link.'],
    [/Legacy <a name/i, 'Old style page anchor', 'Move the name to an id on the target element.'],
    [/Duplicate id/i, 'Two items on the page share one ID', 'This often follows copy and paste. Delete the copy and add it again with the toolkit.'],
    [/Empty paragraph/i, 'Empty paragraph', 'Delete it. Check & fix in the Edit Toolkit can do this.'],
    [/Table has no caption/i, 'Table has no caption', 'Add a caption saying what the table shows.'],
    [/Table has no <th>/i, 'Table has no header cells', 'Mark the top row or first column as headers.'],
    [/<th> missing scope/i, 'Table header does not say if it heads a row or a column', 'Set the header scope to row or column.'],
    [/<b> used for/i, 'Bold text uses old markup', 'Run Check & fix in the Edit Toolkit.'],
    [/Low colour contrast/i, 'Text is hard to read against its background', 'Use darker text or a lighter background.'],
    [/font-size .* is small/i, 'Text is very small', 'Remove the fixed font size.'],
    [/no caption track/i, 'Video or audio has no captions or transcript', 'Add captions, or a transcript accordion next to it.'],
    [/no nearby transcript accordion/i, 'Video has no transcript nearby', 'Add a transcript accordion and check captions are switched on.'],
    [/Transcript accordion found but/i, 'Transcript is empty', 'Add the transcript text.'],
    [/Autoplaying media/i, 'Media plays by itself with no controls', 'Turn off autoplay or show the controls.'],
    [/placeholder text/i, 'Placeholder text is still in an accordion', 'Write the real content.'],
    [/shape\/colour\/position alone/i, 'Instruction relies on colour, shape or position', 'Name the button or link by its label as well.'],
    [/Auto-playing animation/i, 'Animation cannot be paused', 'Remove it or add a pause button.'],
    [/meta refresh/i, 'Page redirects on a timer', 'Remove the redirect.'],
    [/No lang attribute/i, 'Page language is not set', 'Run Check & fix in the Edit Toolkit.'],
    [/iframe has no title/i, 'Embedded content has no title', 'Add a title that says what is embedded.'],
    [/iframe title is generic/i, 'Embedded content title is too vague', 'Say what is embedded.'],
    [/Icon-only control/i, 'Icon button or link has no name', 'Add a label saying what it does.'],
    [/Multiple h1/i, 'More than one main heading', 'Keep one Heading 1 and change the others to Heading 2.'],
    [/^Empty h\d heading/i, 'Empty heading', 'Add text or delete it.'],
    [/Very short heading/i, 'Very short heading', 'Check it is meant to be a heading.'],
    [/All-caps heading/i, 'Heading is all capitals', 'Use normal capital letters.'],
    [/Heading level skipped/i, 'Heading level skipped', 'Go down one heading level at a time.'],
  ];
  const SEV_GROUPS = [['error', 'Must fix'], ['warn', 'Should fix'], ['info', 'Good to know']];
  function plain(issue) {
    const hit = PLAIN.find(p => p[0].test(issue.msg));
    return hit ? { title: hit[1], how: hit[2] } : { title: issue.msg, how: '' };
  }

  // ─── LOCATE WITH A LABELLED OUTLINE ─────────────────────────────────
  let outline = null;
  function clearOutline() {
    if (!outline) return;
    clearInterval(outline.timer);
    outline.box.remove();
    outline = null;
  }
  function locate(el, label, severity) {
    if (!el) return;
    S.locateInPage(el);                 // opens collapsed parents and scrolls
    clearOutline();
    const doc = el.ownerDocument;
    const colour = severity === 'error' || severity === 'err' ? '#a4161a' : '#8a3d12';
    const box = doc.createElement('div');
    box.setAttribute('data-rcpi-outline', '');
    box.style.cssText = `position:fixed;z-index:1999999;pointer-events:none;box-sizing:border-box;border:3px solid ${colour};border-radius:4px;display:none;`;
    const tag = doc.createElement('div');
    tag.textContent = label || 'Here';
    tag.style.cssText = `position:absolute;left:-3px;bottom:100%;max-width:360px;width:max-content;background:${colour};color:#fff;font:700 12px/1.3 Lato,sans-serif;padding:3px 8px;`;
    box.appendChild(tag);
    doc.body.appendChild(box);
    const started = Date.now();
    const draw = () => {
      if (!el.isConnected || Date.now() - started > 4000) { clearOutline(); return; }
      const r = el.getBoundingClientRect();
      Object.assign(box.style, { display: r.width || r.height ? 'block' : 'none', left: r.left - 4 + 'px', top: r.top - 4 + 'px', width: r.width + 8 + 'px', height: r.height + 8 + 'px' });
      // keep the label on screen when the element is at the very top
      Object.assign(tag.style, r.top < 30 ? { bottom: 'auto', top: '100%' } : { top: 'auto', bottom: '100%' });
    };
    outline = { box, timer: setInterval(draw, 100) };
    draw();
  }

  // ─── localStorage HANDOFF (Edit Toolkit reads this) ─────────────────
  // Keyed by the shared core's canonical topic key so the Edit Toolkit,
  // opened later on the same topic/unit's /edit/ URL, can list what the
  // audit found, without any direct call between the two scripts (GM
  // storage is isolated per-script; localStorage on this origin is shared).
  // Each scan updates only its own section and counts.
  const HANDOFF_LIMIT = 100;
  // A description of an element that the Edit Toolkit can search for. Keep in
  // step with auditLocatorKey() in edit-toolkit.user.js.
  function locatorKey(el) {
    const url = el.getAttribute('src') || el.getAttribute('href') || '';
    return {
      file: url.split(/[?#]/)[0].split('/').filter(Boolean).pop() || '',
      text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
    };
  }
  function describeElement(el) {
    if (!el || !el.ownerDocument || el === el.ownerDocument.body) return null;
    const tag = el.tagName.toLowerCase();
    const key = locatorKey(el);
    const alike = [...el.ownerDocument.body.getElementsByTagName(tag)].filter(o => {
      const k = locatorKey(o);
      return k.file === key.file && k.text === key.text;
    });
    return { tag, file: key.file, text: key.text, n: Math.max(0, alike.indexOf(el)) };
  }
  function writeHandoff(section, counts, found) {
    const bsUrl = S.getBrightspaceUrl();
    const tid = S.topicKeyFromViewUrl(bsUrl);
    if (!tid) return;
    try {
      let data = {};
      try { data = JSON.parse(localStorage.getItem('rcpi-audit:' + tid)) || {}; } catch (e) {}
      const items = found.slice(0, HANDOFF_LIMIT).map(f => ({ sev: f.sev, title: f.title, how: f.how, detail: f.detail, loc: describeElement(f.el) }));
      Object.assign(data, counts, { scannedAt: Date.now(), url: bsUrl });
      data[section] = { at: Date.now(), total: found.length, items };
      localStorage.setItem('rcpi-audit:' + tid, JSON.stringify(data));
    } catch (e) {}
  }

  // ─── A11Y TAB ────────────────────────────────────────────────────────
  let a11yResult = null;
  function runA11yScan() {
    const result = S.runA11y(document.body);
    // Drop exact repeats (same element, same message) and add plain wording.
    const seen = new Map();
    result.issues = result.issues.filter(i => {
      if (!seen.has(i.el)) seen.set(i.el, new Set());
      if (i.el && seen.get(i.el).has(i.msg)) return false;
      seen.get(i.el).add(i.msg);
      return true;
    }).map(i => Object.assign(i, plain(i)))
      .sort((a, b) => S.SEV_ORDER[a.severity] - S.SEV_ORDER[b.severity]);
    a11yResult = result;
    const count = sev => result.issues.filter(i => i.severity === sev).length;
    writeHandoff('a11y', { a11yErrors: count('error'), a11yWarnings: count('warn'), a11yTotal: result.issues.length },
      result.issues.map(i => ({ sev: i.severity, title: i.title, how: i.how, detail: i.msg, el: i.el })));
    return result;
  }

  function renderA11yTab(bodyEl) {
    bodyEl.innerHTML = `<div class="rcpi-tab-toolbar">
        <button class="rcpi-btn" data-rescan>Rescan</button>
        <button class="rcpi-btn sec" data-export-csv>Export CSV</button>
        <button class="rcpi-btn sec" data-export-md>Export Markdown</button>
      </div>
      <div class="rcpi-summary"></div>
      <div class="rcpi-list"></div>`;
    const summaryEl = bodyEl.querySelector('.rcpi-summary');
    const listEl = bodyEl.querySelector('.rcpi-list');

    function draw() {
      if (!a11yResult) runA11yScan();
      const { issues, wordCount, readMins } = a11yResult;
      const errors = issues.filter(i => i.severity === 'error').length;
      const warns = issues.filter(i => i.severity === 'warn').length;
      const infos = issues.filter(i => i.severity === 'info').length;
      summaryEl.innerHTML = `<div class="rcpi-sum-row">
          <span class="rcpi-badge err">${errors} error${errors===1?'':'s'}</span>
          <span class="rcpi-badge warn">${warns} warning${warns===1?'':'s'}</span>
          <span class="rcpi-badge info">${infos} info</span>
          <span class="rcpi-muted">${wordCount} words · ~${readMins} min read</span>
        </div>`;
      updateFabBadge();

      listEl.innerHTML = '';
      if (!issues.length) { listEl.innerHTML = '<div class="rcpi-empty">No issues found.</div>'; return; }
      SEV_GROUPS.forEach(([sev, heading]) => {
        const group = issues.filter(i => i.severity === sev);
        if (!group.length) return;
        const h = uiMountDoc.createElement('div');
        h.className = 'rcpi-sec-title';
        h.textContent = `${heading} (${group.length})`;
        listEl.appendChild(h);
        group.forEach(is => {
          const row = uiMountDoc.createElement('div');
          row.className = 'rcpi-row rcpi-sev-' + is.severity;
          row.innerHTML = `
            <div class="rcpi-row-main">
              <span class="rcpi-cat">${S.escapeHtml(is.category)}</span>
              <span class="rcpi-msg">${S.escapeHtml(is.title)}</span>
              ${is.how ? `<div class="rcpi-how">${S.escapeHtml(is.how)}</div><div class="rcpi-muted">${S.escapeHtml(is.msg)}</div>` : ''}
            </div>
            <button class="rcpi-locate-btn" ${is.el ? '' : 'disabled'}>Locate</button>`;
          if (is.el) row.querySelector('.rcpi-locate-btn').addEventListener('click', () => locate(is.el, is.title, is.severity));
          addCommentButton(row, is.el, is.how ? `${is.title}. ${is.how}` : is.title);
          listEl.appendChild(row);
        });
      });
    }

    bodyEl.querySelector('[data-rescan]').addEventListener('click', () => { a11yResult = null; draw(); S.toast('Rescanned', uiMountDoc); });
    bodyEl.querySelector('[data-export-csv]').addEventListener('click', () => {
      if (!a11yResult) return;
      const rows = [['Severity', 'Category', 'Issue', 'How to fix', 'Detail']];
      a11yResult.issues.forEach(i => rows.push([i.severity, i.category, i.title, i.how, i.msg]));
      S.downloadCsv(rows, 'a11y-report', uiMountDoc);
    });
    bodyEl.querySelector('[data-export-md]').addEventListener('click', () => {
      if (!a11yResult) return;
      const md = ['# Accessibility report', '', `URL: ${location.href}`, ''].concat(
        a11yResult.issues.map(i => `- **${i.severity.toUpperCase()}** [${i.category}] ${i.title}${i.how ? `. ${i.how}\n  - ${i.msg}` : ''}`)
      ).join('\n');
      S.downloadMarkdown(md, 'a11y-report', uiMountDoc);
    });

    draw();
  }

  // ─── LINKS & URLS TAB (probe + structural lint) ─────────────────────
  let probeResult = null;
  let probeRunning = false;
  function collectPageAnchorsImages() {
    const anchors = Array.from(document.querySelectorAll('a[href]'));
    const images = S.collectImagesDeep(document);
    return { anchors, images };
  }

  function renderLinksTab(bodyEl) {
    bodyEl.innerHTML = `<div class="rcpi-tab-toolbar">
        <button class="rcpi-btn" data-run>Check links &amp; images</button>
        <button class="rcpi-btn sec" data-export-csv>Export CSV</button>
      </div>
      <div class="rcpi-progress" style="display:none"></div>
      <div class="rcpi-summary"></div>
      <div class="rcpi-list"></div>
      <div class="rcpi-sec-title" style="margin-top:14px">URL formatting issues</div>
      <div class="rcpi-list" data-lint></div>`;
    const progEl = bodyEl.querySelector('.rcpi-progress');
    const summaryEl = bodyEl.querySelector('.rcpi-summary');
    const listEl = bodyEl.querySelector('.rcpi-list:not([data-lint])');
    const lintEl = bodyEl.querySelector('[data-lint]');

    function drawLint() {
      const { anchors } = collectPageAnchorsImages();
      const matches = S.lintAnchors(anchors);
      lintEl.innerHTML = '';
      if (!matches.length) { lintEl.innerHTML = '<div class="rcpi-empty">None.</div>'; return; }
      matches.forEach(m => {
        const row = uiMountDoc.createElement('div');
        row.className = 'rcpi-row';
        row.innerHTML = `<div class="rcpi-row-main">
            <span class="rcpi-msg">${S.escapeHtml(m.oldHref)} → ${S.escapeHtml(m.newHref)}<br>
            <span class="rcpi-muted">${S.escapeHtml(m.reasons.join(', '))}</span></span>
          </div>
          <button class="rcpi-locate-btn">Locate</button>`;
        row.querySelector('.rcpi-locate-btn').addEventListener('click', () => locate(m.a, 'URL formatting issue', 'warn'));
        lintEl.appendChild(row);
      });
    }

    function drawProbe() {
      summaryEl.innerHTML = '';
      listEl.innerHTML = '';
      if (!probeResult) { listEl.innerHTML = '<div class="rcpi-empty">Not run yet — click "Check links &amp; images". This makes live network requests.</div>'; return; }
      const broken = probeResult.filter(r => r.klass === 'broken');
      const redirect = probeResult.filter(r => r.klass === 'redirect');
      const warn = probeResult.filter(r => r.klass === 'warn');
      const uncertain = probeResult.filter(r => r.klass === 'uncertain');
      summaryEl.innerHTML = `<div class="rcpi-sum-row">
          <span class="rcpi-badge err">${broken.length} broken</span>
          <span class="rcpi-badge warn">${warn.length} warning${warn.length===1?'':'s'}</span>
          <span class="rcpi-badge info">${redirect.length} redirect${redirect.length===1?'':'s'}</span>
          <span class="rcpi-muted">${uncertain.length} uncertain</span>
        </div>`;

      const groups = [['Broken', broken, 'err'], ['Warnings', warn, 'warn'], ['Redirects', redirect, 'info'], ['Uncertain', uncertain, 'info']];
      groups.forEach(([label, items, cls]) => {
        if (!items.length) return;
        const h = uiMountDoc.createElement('div');
        h.className = 'rcpi-sec-title';
        h.textContent = `${label} (${items.length})`;
        listEl.appendChild(h);
        items.forEach(r => {
          const els = [...(r.anchors || []), ...(r.imgs || [])];
          const row = uiMountDoc.createElement('div');
          row.className = 'rcpi-row rcpi-sev-' + cls;
          row.innerHTML = `<div class="rcpi-row-main">
              <span class="rcpi-msg">${S.escapeHtml(r.url)}<br><span class="rcpi-muted">${S.escapeHtml(r.reason || '')}</span></span>
            </div>
            <button class="rcpi-locate-btn" ${els.length ? '' : 'disabled'}>Locate</button>`;
          if (els.length) row.querySelector('.rcpi-locate-btn').addEventListener('click', () => locate(els[0], r.reason || label, cls));
          addCommentButton(row, els[0], `${label}: ${r.url}${r.reason ? ' (' + r.reason + ')' : ''}`);
          listEl.appendChild(row);
        });
      });
    }

    bodyEl.querySelector('[data-run]').addEventListener('click', async () => {
      if (probeRunning) return;
      probeRunning = true;
      progEl.style.display = 'block';
      progEl.textContent = 'Checking…';
      const { anchors, images } = collectPageAnchorsImages();
      probeResult = await S.runProbe({
        anchors, images,
        onProgress: (done, total) => { progEl.textContent = `Checking… ${done}/${total}`; },
        isCurrent: () => true
      });
      probeRunning = false;
      progEl.style.display = 'none';
      const bad = probeResult.filter(r => r.klass === 'broken' || r.klass === 'warn');
      writeHandoff('links', {
        linksBroken: bad.filter(r => r.klass === 'broken').length,
        linksWarn: bad.filter(r => r.klass === 'warn').length,
        linksChecked: probeResult.length,
      }, bad.sort((a, b) => (a.klass === 'broken' ? 0 : 1) - (b.klass === 'broken' ? 0 : 1)).map(r => ({
        sev: r.klass === 'broken' ? 'error' : 'warn',
        title: r.klass === 'broken' ? 'Broken link or image' : 'Link or image to check',
        how: 'Open the address, then correct or replace it.',
        detail: `${r.url}${r.reason ? ' (' + r.reason + ')' : ''}`,
        el: (r.anchors || [])[0] || (r.imgs || [])[0],
      })));
      drawProbe();
      updateFabBadge();
    });
    bodyEl.querySelector('[data-export-csv]').addEventListener('click', () => {
      if (!probeResult) return;
      const rows = [['URL', 'Status', 'Class', 'Reason']];
      probeResult.forEach(r => rows.push([r.url, r.status, r.klass, r.reason || '']));
      S.downloadCsv(rows, 'link-check', uiMountDoc);
    });

    drawLint();
    drawProbe();
    if (FEATURES.probeAutoRun) bodyEl.querySelector('[data-run]').click();
  }

  // ─── CITATIONS TAB (DOI + PMID — report only, no linking) ───────────
  function renderCitationsTab(bodyEl) {
    bodyEl.innerHTML = `<div class="rcpi-tab-toolbar">
        <button class="rcpi-btn" data-run>Check citations</button>
      </div>
      <p class="rcpi-muted" style="margin:0 0 8px">Read-only — flags references without a linked DOI/PMID and suggests a match. Open the topic in the Edit Toolkit to insert the link.</p>
      <div class="rcpi-list"></div>`;
    const listEl = bodyEl.querySelector('.rcpi-list');

    async function run() {
      listEl.innerHTML = '<div class="rcpi-empty">Checking…</div>';
      const refs = S.collectReferenceEls(document.body);
      const shortRefs = S.collectShortReferenceCandidates(document.body);
      listEl.innerHTML = '';

      if (!refs.length && !shortRefs.length) { listEl.innerHTML = '<div class="rcpi-empty">No reference-list entries detected.</div>'; return; }

      for (const el of refs) {
        // Already fully identified by any citation id — nothing to flag.
        if (S.hasDoi(el) || S.hasPmidLink(el) || S.hasPmcidLink(el)) continue;

        const rawDoi = S.extractRawDoi(el);
        const pmids = S.collectPmids(el);

        const row = uiMountDoc.createElement('div');
        row.className = 'rcpi-row';
        const text = (el.textContent || '').trim().slice(0, 90);
        let statusHtml = '';

        if (rawDoi) {
          statusHtml = `<span class="rcpi-badge warn">DOI present as plain text</span> <a href="https://doi.org/${S.escapeHtml(rawDoi)}" target="_blank" rel="noopener">${S.escapeHtml(rawDoi)}</a>`;
        } else {
          statusHtml = '<span class="rcpi-badge err">No DOI found</span> <span class="rcpi-checking">looking up…</span>';
        }
        if (pmids.length) statusHtml += ` <span class="rcpi-badge warn">PMID ${S.escapeHtml(pmids[0])} unlinked</span>`;

        row.innerHTML = `<div class="rcpi-row-main"><span class="rcpi-msg">${S.escapeHtml(text)}…<br>${statusHtml}</span></div>
          <button class="rcpi-locate-btn">Locate</button>`;
        row.querySelector('.rcpi-locate-btn').addEventListener('click', () => locate(el, 'Reference', 'warn'));
        listEl.appendChild(row);

        if (!rawDoi) {
          const q = S.refQueryText(el);
          S.crossrefQueryCached(q).then(items => {
            const checkingEl = row.querySelector('.rcpi-checking');
            if (!checkingEl) return;
            if (!items || !items.length) { checkingEl.textContent = 'no Crossref match'; return; }
            const best = items[0];
            const yearMismatch = S.extractYear(text) && S.extractYear(text) !== (best.published && best.published['date-parts'] && best.published['date-parts'][0] && best.published['date-parts'][0][0]);
            const band = S.scoreBand(best.score || 0, yearMismatch);
            checkingEl.outerHTML = `<span class="rcpi-badge ${band.cls === 'doi-high' ? 'ok' : 'warn'}">${band.label}</span> ${S.escapeHtml(S.fmtCrossref(best))} <a href="https://doi.org/${S.escapeHtml(best.DOI || '')}" target="_blank" rel="noopener">${S.escapeHtml(best.DOI || '')}</a>`;
          });
        }
      }

      if (shortRefs.length) {
        const h = uiMountDoc.createElement('div');
        h.className = 'rcpi-sec-title';
        h.textContent = `Too short to auto-check (${shortRefs.length})`;
        listEl.appendChild(h);
        shortRefs.forEach(el => {
          const row = uiMountDoc.createElement('div');
          row.className = 'rcpi-row';
          row.innerHTML = `<div class="rcpi-row-main"><span class="rcpi-msg">${S.escapeHtml((el.textContent || '').trim().slice(0, 90))}</span></div>
            <button class="rcpi-locate-btn">Locate</button>`;
          row.querySelector('.rcpi-locate-btn').addEventListener('click', () => locate(el, 'Reference', 'warn'));
          listEl.appendChild(row);
        });
      }
    }

    bodyEl.querySelector('[data-run]').addEventListener('click', run);
    if (FEATURES.citationsAutoRun) run();
  }

  // ─── IMAGE ORIGIN BADGES + SUMMARY ───────────────────────────────────
  // Badges are injected into the page DOM in the author's browser only (the
  // script runs via Tampermonkey), so learners never see them. Text is always
  // shown with the colour. Needs RCPIShared >= 1.0.1 (classifyImageOrigin).
  const BADGE_ATTR = 'data-rcpi-origin-badge';
  const SEV_RANK = { skip: 0, ok: 1, info: 2, warn: 3, err: 4 };

  function effectiveOrigin(img) {
    const o = S.classifyImageOrigin(img);
    let sev = o.sev;
    o.flags.forEach(f => { if ((SEV_RANK[f.sev] || 0) > (SEV_RANK[sev] || 0)) sev = f.sev; });
    return Object.assign({}, o, { sev });
  }

  function isOwnUiImage(img) {
    return !!(img.closest && img.closest('#rcpi-audit-panel, #rcpi-audit-minbar'));
  }

  function injectBadgeCss(doc) {
    if (doc.getElementById('rcpi-origin-badge-css')) return;
    const st = doc.createElement('style');
    st.id = 'rcpi-origin-badge-css';
    st.textContent = `
      .rcpi-origin-badge { position: absolute; top: 6px; left: 6px; z-index: 5; font: 700 11px/1.3 system-ui, sans-serif;
        padding: 2px 8px; border-radius: 10px; color: #fff; box-shadow: 0 1px 3px rgba(0,0,0,.35); cursor: help; }
      .rcpi-origin-ok { background: #146c43; }
      .rcpi-origin-info { background: #33607a; }
      .rcpi-origin-warn { background: #9a5200; }
      .rcpi-origin-err { background: #b02a37; }
    `;
    (doc.head || doc.documentElement).appendChild(st);
  }

  function clearOriginBadges() {
    if (typeof S.collectImagesDeep !== 'function') return;
    S.collectImagesDeep(document).forEach(img => {
      const holder = img.closest('.image-container') || img.closest('figure') || img.parentElement;
      if (!holder) return;
      holder.querySelectorAll(':scope > [' + BADGE_ATTR + ']').forEach(b => b.remove());
      if (holder.getAttribute('data-rcpi-pos') === '1') { holder.style.position = ''; holder.removeAttribute('data-rcpi-pos'); }
    });
  }

  function applyOriginBadges() {
    if (typeof S.classifyImageOrigin !== 'function') {
      if (!applyOriginBadges._warned) { applyOriginBadges._warned = true; console.warn('[rcpi-audit] RCPIShared.classifyImageOrigin missing (shared core older than 1.0.1); origin badges disabled'); }
      return;
    }
    if (!FEATURES.originBadges) { clearOriginBadges(); return; }
    S.collectImagesDeep(document).forEach(img => {
      if (isOwnUiImage(img)) return;
      const holder = img.closest('.image-container') || img.closest('figure') || img.parentElement;
      if (!holder) return;
      const doc = img.ownerDocument;
      const old = holder.querySelector(':scope > [' + BADGE_ATTR + ']');
      const o = effectiveOrigin(img);
      if (o.sev === 'skip') { if (old) old.remove(); return; }
      injectBadgeCss(doc);
      const b = old || doc.createElement('span');
      b.setAttribute(BADGE_ATTR, '1');
      b.className = 'rcpi-origin-badge rcpi-origin-' + o.sev;
      b.textContent = o.label + (o.flags.length ? ' ⚠' : '');
      b.title = [o.text ? 'Caption: ' + o.text : 'No source text found'].concat(o.flags.map(f => f.msg)).join('\n');
      if (!old) {
        try {
          if (doc.defaultView.getComputedStyle(holder).position === 'static') { holder.style.position = 'relative'; holder.setAttribute('data-rcpi-pos', '1'); }
        } catch (e) {}
        holder.appendChild(b);
      }
    });
  }

  let badgeTimer = null;
  function startBadgeTimer() {
    if (badgeTimer) return;
    // Content frames and lazy images load after mount; re-apply is idempotent.
    badgeTimer = setInterval(() => { try { applyOriginBadges(); } catch (e) {} }, 4000);
  }

  function collectOriginRows() {
    if (typeof S.classifyImageOrigin !== 'function') return [];
    return S.collectImagesDeep(document).filter(img => !isOwnUiImage(img)).map(img => {
      const o = effectiveOrigin(img);
      const src = img.getAttribute('src') || '';
      return { img, o, name: (src.split('/').pop() || src).split('?')[0] };
    }).filter(r => r.o.sev !== 'skip');
  }

  function renderOriginSummary(host) {
    if (typeof S.classifyImageOrigin !== 'function') {
      host.innerHTML = '<p class="rcpi-empty">Image origin summary needs the shared core 1.0.1 or later. Tampermonkey may still have a cached copy; reload after the core updates.</p>';
      return;
    }
    const rows = collectOriginRows();
    const kinds = [['rcpi', 'RCPI-made', 'ok'], ['stock', 'Stock', 'info'], ['thirdparty', 'Third party', 'warn'], ['creator', 'Creator named', 'warn'],
      ['unrecognised', 'Unrecognised', 'warn'], ['placeholder', 'Placeholder image', 'err'], ['needscaption', 'Needs caption / licence', 'err'], ['missing', 'No source line', 'err'], ['nofigure', 'No figure', 'err']];
    const counts = {};
    rows.forEach(r => { counts[r.o.kind] = (counts[r.o.kind] || 0) + 1; });
    const attention = rows.filter(r => r.o.sev === 'err' || r.o.sev === 'warn' || r.o.flags.length);
    host.innerHTML = `
      <div class="rcpi-sec-title">Image origins on this page (${rows.length} content image${rows.length === 1 ? '' : 's'})</div>
      <div class="rcpi-sum-row" data-counts></div>
      <div class="rcpi-tab-toolbar">
        <select class="rcpi-textarea" style="width:auto;font:12px sans-serif" data-filter>
          <option value="attention">Needs attention (${attention.length})</option>
          <option value="all">All (${rows.length})</option>
          <option value="rcpi">RCPI-made</option>
          <option value="other">Third party and stock</option>
        </select>
        <label class="rcpi-set-row" style="margin:0"><input type="checkbox" data-badges> Badges on page</label>
      </div>
      <div class="rcpi-list" data-origin-list></div>`;
    const cEl = host.querySelector('[data-counts]');
    kinds.forEach(([k, label, sev]) => {
      if (!counts[k]) return;
      const sp = uiMountDoc.createElement('span');
      sp.className = 'rcpi-badge ' + (sev === 'warn' ? 'warn' : sev);
      sp.textContent = label + ' ' + counts[k];
      cEl.appendChild(sp);
    });
    if (!rows.length) cEl.innerHTML = '<span class="rcpi-muted">No content images found.</span>';
    const sel = host.querySelector('[data-filter]');
    const list = host.querySelector('[data-origin-list]');
    const cb = host.querySelector('[data-badges]');
    cb.checked = !!FEATURES.originBadges;
    cb.addEventListener('change', () => { FEATURES.originBadges = cb.checked; saveSettings(FEATURES); applyOriginBadges(); });
    function drawList() {
      const f = sel.value;
      const shown = rows.filter(r => f === 'all' ? true
        : f === 'rcpi' ? r.o.kind === 'rcpi'
        : f === 'other' ? (r.o.kind === 'thirdparty' || r.o.kind === 'stock' || r.o.kind === 'creator')
        : (r.o.sev === 'err' || r.o.sev === 'warn' || r.o.flags.length));
      list.innerHTML = '';
      if (!shown.length) { list.innerHTML = '<div class="rcpi-empty">Nothing to show.</div>'; return; }
      shown.forEach(r => {
        const row = uiMountDoc.createElement('div');
        row.className = 'rcpi-row rcpi-sev-' + (r.o.sev === 'warn' ? 'warn' : r.o.sev === 'err' ? 'err' : 'info');
        const main = uiMountDoc.createElement('div');
        main.className = 'rcpi-row-main';
        const cat = uiMountDoc.createElement('span'); cat.className = 'rcpi-cat'; cat.textContent = r.o.label;
        const msg = uiMountDoc.createElement('span'); msg.className = 'rcpi-msg';
        msg.textContent = r.name + (r.o.text ? ' | ' + r.o.text.slice(0, 90) : '');
        main.appendChild(cat); main.appendChild(msg);
        r.o.flags.forEach(fl => {
          const d = uiMountDoc.createElement('div'); d.className = 'rcpi-muted'; d.textContent = '⚠ ' + fl.msg; main.appendChild(d);
        });
        const btn = uiMountDoc.createElement('button');
        btn.className = 'rcpi-locate-btn'; btn.textContent = 'Locate';
        btn.addEventListener('click', () => locate(r.img.closest('figure') || r.img, r.name || 'Image', r.o.sev));
        row.appendChild(main); row.appendChild(btn);
        list.appendChild(row);
      });
    }
    sel.addEventListener('change', drawList);
    drawList();
  }

  // ─── COPYRIGHT & H5P TAB ─────────────────────────────────────────────
  function renderCopyrightTab(bodyEl) {
    const session = S.loadAuditSession();
    bodyEl.innerHTML = `
      <div data-origin-summary></div>
      <div class="rcpi-sec-title">Recording and CSV export</div>
      <p class="rcpi-muted" style="margin:0 0 8px">
        ${session.active
          ? `Recording. ${session.rows.length} image(s) captured so far. Navigate through the pages you want audited — this page's images are captured automatically. Then Stop &amp; Export.`
          : (session.rows.length
              ? `${session.rows.length} row(s) from a previous session are stored but not exported.`
              : `Not recording. Start, then browse the course pages you want audited.`)}
      </p>
      <div class="rcpi-tab-toolbar" data-actions></div>
      <div data-issues></div>`;
    renderIssues(bodyEl.querySelector('[data-issues]'));
    const actions = bodyEl.querySelector('[data-actions]');
    try { renderOriginSummary(bodyEl.querySelector('[data-origin-summary]')); } catch (e) { console.error('[rcpi-audit] origin summary failed', e); }

    function draw() {
      const s = S.loadAuditSession();
      actions.innerHTML = '';
      if (s.active) {
        const stop = uiMountDoc.createElement('button');
        stop.className = 'rcpi-btn danger';
        stop.textContent = 'Stop & Export CSV';
        stop.addEventListener('click', async () => {
          const cur = S.loadAuditSession();
          cur.active = false;
          S.saveAuditSession(cur);
          stop.disabled = true;
          const hasLinkCheck = typeof S.checkSourceLink === 'function';
          // Link-alive check: one request per unique caption source URL (H5P content URLs are not source links).
          const urls = hasLinkCheck ? Array.from(new Set(cur.rows.filter(r => r.sourceUrl && r.basis !== '').map(r => r.sourceUrl))) : [];
          const status = new Map();
          if (urls.length) S.toast('Checking ' + urls.length + ' source link(s)...', uiMountDoc);
          let next = 0;
          const worker = async () => {
            while (next < urls.length) {
              const u = urls[next++];
              try { const res = await S.checkSourceLink(u); status.set(u, res.status + (res.reason ? ' (' + res.reason + ')' : '')); }
              catch (e) { status.set(u, 'uncertain (check failed)'); }
            }
          };
          await Promise.all([worker(), worker(), worker(), worker()]);
          const rows = [['Date', 'Where used', 'Image', 'Requires action', 'Source URL', 'Source link status', 'Basis', 'Attribution line used', 'Changed?', 'Flags', 'Page URL', 'Brightspace URL', 'Status', 'Page key', 'Occurrence']];
          const issueStore = S.loadIssues ? S.loadIssues() : {};
          cur.rows.forEach(r => rows.push([r.date, r.whereUsed, r.image, r.action || (r.basis === '' ? 'CHECK H5P IMAGE (no caption data)' : ''), r.sourceUrl, status.get(r.sourceUrl) || '', r.basis, r.attribution, r.changed, r.flags || '', r.pageUrl, r.brightspaceUrl || '', issueStatusLabel(issueStore, r), r.pageKey || S.topicKeyFromViewUrl(r.brightspaceUrl) || '', r.occ || 0]));
          S.downloadCsv(rows, 'copyright-audit', uiMountDoc);
          renderCopyrightTab(bodyEl);
        });
        actions.appendChild(stop);
      } else {
        const start = uiMountDoc.createElement('button');
        start.className = 'rcpi-btn';
        start.textContent = 'Start recording';
        start.addEventListener('click', () => {
          S.saveAuditSession({ active: true, rows: S.loadAuditSession().rows });
          appendThisPage();
          renderCopyrightTab(bodyEl);
        });
        const clear = uiMountDoc.createElement('button');
        clear.className = 'rcpi-btn sec';
        clear.textContent = 'Clear stored rows';
        clear.addEventListener('click', () => { S.saveAuditSession({ active: false, rows: [] }); renderCopyrightTab(bodyEl); });
        actions.appendChild(clear);
        actions.appendChild(start);
      }
    }
    draw();
  }


  // ─── COPYRIGHT ISSUES: tracking, highlight, CSV import ──────────────────
  // Needs RCPIShared >= 1.1.0. Issues are stored per image; each page load
  // re-reads this page's stored issues and resolves or reopens them.
  const HL_ATTR = 'data-rcpi-issue';
  let lastScan = new Map();
  let issuesHost = null;
  let issueFilter = 'open';
  const hlOn = () => { try { return localStorage.getItem('rcpi-issue-highlight') !== '0'; } catch (e) { return true; } };

  function issuePage() {
    const url = S.getBrightspaceUrl();
    const key = S.topicKeyFromViewUrl(url);
    if (!key) return null;
    const h1 = document.querySelector('h1');
    return { key, url, title: ((h1 && h1.textContent) || document.title || '').replace(/\s+/g, ' ').trim() };
  }
  function issueStatusLabel(store, r) {
    const key = r.pageKey || S.topicKeyFromViewUrl(r.brightspaceUrl);
    const i = key && store[key + '|' + r.image + '|' + (r.occ || 0)];
    return i ? (i.status === 'resolved' ? 'Resolved' : 'Open') : '';
  }
  function syncIssues(record) {
    if (typeof S.scanPageIssues !== 'function') return;
    const page = issuePage();
    if (!page) return;
    const scan = S.scanPageIssues(page.key);
    lastScan = new Map(scan.map(s => [s.id, s.img]));
    const store = S.loadIssues();
    if (S.syncPageIssues(store, page, scan, { record: !!record })) S.saveIssues(store);
    applyIssueHighlights(store);
    refreshIssues();
  }
  function refreshIssues() { if (issuesHost && issuesHost.isConnected) renderIssues(issuesHost); }
  function addH5pIssue(f, brightspaceUrl) {
    const key = S.topicKeyFromViewUrl(brightspaceUrl);
    if (!key) return;
    const store = S.loadIssues();
    const id = key + '|' + f.filename + '|0';
    if (store[id]) return;
    store[id] = { id, key, url: brightspaceUrl, pageTitle: (document.title || '').trim() + (f.title ? ' (H5P: ' + f.title + ')' : ' (H5P)'), file: f.filename, occ: 0, kind: 'h5p', label: 'H5P image',
      action: 'CHECK H5P IMAGE (no caption data)', flags: '', text: '', sourceUrl: f.sourceHint || '', sig: '', status: 'open', first: Date.now(), checked: Date.now(), h5p: true };
    S.saveIssues(store);
    refreshIssues();
  }
  function applyIssueHighlights(store) {
    S.collectImagesDeep(document).forEach(img => { const h = img.closest('figure') || img; h.removeAttribute(HL_ATTR); });
    if (!hlOn()) return;
    const page = issuePage();
    if (!page) return;
    Object.values(store || S.loadIssues()).forEach(i => {
      if (i.key !== page.key || i.status !== 'open') return;
      const img = lastScan.get(i.id);
      if (!img || !img.isConnected) return;
      const doc = img.ownerDocument;
      if (!doc.getElementById('rcpi-issue-css')) {
        const st = doc.createElement('style');
        st.id = 'rcpi-issue-css';
        st.textContent = '[' + HL_ATTR + ']{outline:3px dashed #b02a37 !important;outline-offset:3px;}';
        (doc.head || doc.documentElement).appendChild(st);
      }
      (img.closest('figure') || img).setAttribute(HL_ATTR, '1');
    });
  }

  function renderIssues(host) {
    issuesHost = host;
    if (typeof S.loadIssues !== 'function') { host.innerHTML = '<p class="rcpi-empty">Issue tracking needs the shared core 1.1.0 or later. Reload after the core updates.</p>'; return; }
    const esc = S.escapeHtml;
    const store = S.loadIssues();
    const all = Object.values(store);
    const open = all.filter(i => i.status === 'open').length;
    const cur = issuePage();
    const groups = new Map();
    all.filter(i => issueFilter === 'all' || i.status === issueFilter).forEach(i => { if (!groups.has(i.key)) groups.set(i.key, []); groups.get(i.key).push(i); });
    const order = [...groups.keys()].sort((x, y) => (cur && x === cur.key ? -1 : cur && y === cur.key ? 1 : 0));
    host.innerHTML = `
      <div class="rcpi-sec-title">Copyright issues (${open} open, ${all.length - open} resolved)</div>
      <p class="rcpi-muted" style="margin:0 0 6px">Re-checked each time you open a page. Fixed images resolve on their own; third party and H5P items need Resolve by hand once logged or checked.</p>
      <div class="rcpi-tab-toolbar">
        <select class="rcpi-textarea" style="width:auto;font:12px sans-serif" data-ifilter>
          <option value="open">Open</option><option value="resolved">Resolved</option><option value="all">All</option>
        </select>
        <label class="rcpi-set-row" style="margin:0"><input type="checkbox" data-hl> Highlight open issues on this page</label>
        <button class="rcpi-btn sec" data-import>Import CSV</button>
        <button class="rcpi-btn sec" data-clear-issues>Clear issues</button>
        <input type="file" accept=".csv,text/csv" data-file style="display:none">
      </div>
      <div class="rcpi-list" data-igroups></div>`;
    host.querySelector('[data-ifilter]').value = issueFilter;
    const cb = host.querySelector('[data-hl]');
    cb.checked = hlOn();
    const gEl = host.querySelector('[data-igroups]');
    if (!order.length) gEl.innerHTML = '<div class="rcpi-empty">' + (all.length ? 'Nothing in this view.' : 'No issues stored. Start recording and browse pages, or import a CSV.') + '</div>';
    order.forEach(key => {
      const list = groups.get(key);
      const here = cur && cur.key === key;
      const nOpen = list.filter(i => i.status === 'open').length;
      const g = uiMountDoc.createElement('div');
      g.innerHTML = `<div class="rcpi-row"><div class="rcpi-row-main"><span class="rcpi-cat">${here ? 'This page' : 'Page'}</span><span class="rcpi-msg"><b>${esc((list[0].pageTitle || key).slice(0, 70))}</b> | ${nOpen} open of ${list.length}</span></div>${here ? '' : `<button class="rcpi-btn sec" data-act="open" data-url="${esc(list[0].url || '')}">Open page</button>`}</div>`;
      list.forEach(i => {
        const r = uiMountDoc.createElement('div');
        r.className = 'rcpi-row rcpi-sev-' + (i.status === 'open' ? 'warn' : 'info');
        const canShow = here && lastScan.has(i.id);
        r.innerHTML = `<div class="rcpi-row-main"><span class="rcpi-cat">${esc(i.status === 'open' ? (i.label || 'Issue') : 'Resolved' + (i.note ? ': ' + i.note : ''))}</span><span class="rcpi-msg">${esc(i.file)}${i.action ? ' | ' + esc(i.action) : ''}${i.flags ? ' | ' + esc(i.flags.slice(0, 120)) : ''}</span></div>
          <div>${canShow ? `<button class="rcpi-btn sec" data-act="show" data-id="${esc(i.id)}">Show on page</button> ` : ''}<button class="rcpi-btn sec" data-act="${i.status === 'open' ? 'resolve' : 'reopen'}" data-id="${esc(i.id)}">${i.status === 'open' ? 'Resolve' : 'Reopen'}</button></div>`;
        g.appendChild(r);
      });
      gEl.appendChild(g);
    });
    host.querySelector('[data-ifilter]').addEventListener('change', e => { issueFilter = e.target.value; renderIssues(host); });
    cb.addEventListener('change', () => { try { localStorage.setItem('rcpi-issue-highlight', cb.checked ? '1' : '0'); } catch (e) {} applyIssueHighlights(); });
    host.querySelector('[data-clear-issues]').addEventListener('click', () => {
      if (!uiMountDoc.defaultView.confirm('Clear all ' + all.length + ' stored issues? Export a CSV first if you need them.')) return;
      S.saveIssues({}); applyIssueHighlights({}); renderIssues(host);
    });
    const file = host.querySelector('[data-file]');
    host.querySelector('[data-import]').addEventListener('click', () => file.click());
    file.addEventListener('change', () => {
      const f = file.files && file.files[0];
      if (!f) return;
      const rd = new FileReader();
      rd.onload = () => {
        const sess = S.loadAuditSession(), st = S.loadIssues();
        const res = S.importAuditCsv(String(rd.result || ''), st, sess);
        if (res.error) { S.toast('Import failed: ' + res.error, uiMountDoc); return; }
        S.saveIssues(st); S.saveAuditSession(sess);
        S.toast('Imported ' + res.added + ' new issue(s), ' + res.rows + ' row(s)' + (res.skipped ? ', ' + res.skipped + ' skipped' : ''), uiMountDoc);
        syncIssues(false);
      };
      rd.readAsText(f);
    });
    gEl.addEventListener('click', e => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const act = b.getAttribute('data-act'), id = b.getAttribute('data-id');
      if (act === 'open') { window.open(b.getAttribute('data-url'), '_blank'); return; }
      if (act === 'show') { const img = lastScan.get(id); if (img) locate(img, 'Issue: ' + ((S.loadIssues()[id] || {}).action || ''), 'warn'); return; }
      const st = S.loadIssues(), i = st[id];
      if (!i) return;
      if (act === 'resolve') Object.assign(i, { status: 'resolved', manual: true, resolvedAt: Date.now(), note: 'Resolved by hand' });
      else Object.assign(i, { status: 'open', manual: false, resolvedAt: 0, note: '' });
      S.saveIssues(st); applyIssueHighlights(st); renderIssues(host);
    });
  }

  function appendThisPage() {
    const session = S.loadAuditSession();
    if (!session.active) return;
    syncIssues(true);
    const seen = new Set(session.rows.map(r => r.pageUrl + '||' + r.image + '||' + (r.occ || 0)));
    const fresh = S.scanImagesForCopyright().filter(r => !seen.has(r.pageUrl + '||' + r.image + '||' + (r.occ || 0)));
    session.rows = session.rows.concat(fresh);
    S.saveAuditSession(session);

    // H5P images are cross-origin — fetched async, appended as they resolve.
    const iframes = Array.from(document.querySelectorAll('iframe[src*="h5p.com" i]'));
    if (!iframes.length) return;
    const pageUrl = location.href;
    const brightspaceUrl = S.getBrightspaceUrl();
    const dateStr = new Date().toISOString().slice(0, 10);
    iframes.forEach(async (iframe) => {
      let found;
      try { found = await S.scanH5PIframeForCopyright(iframe); } catch { found = []; }
      if (!found.length) return;
      const cur = S.loadAuditSession();
      if (!cur.active) return;
      const seen2 = new Set(cur.rows.map(r => r.pageUrl + '||' + r.image));
      found.forEach(f => {
        if (seen2.has(pageUrl + '||' + f.filename)) return;
        seen2.add(pageUrl + '||' + f.filename);
        cur.rows.push({ date: dateStr, whereUsed: (document.title || location.pathname) + (f.title ? ` (H5P: ${f.title})` : ' (H5P)'), image: f.filename, sourceUrl: f.sourceHint || '', basis: '', attribution: '', changed: '', pageUrl, brightspaceUrl, pageKey: S.topicKeyFromViewUrl(brightspaceUrl) || '', occ: 0 });
        addH5pIssue(f, brightspaceUrl);
      });
      S.saveAuditSession(cur);
      updateFabBadge();
    });
  }

  // ─── SETTINGS TAB ─────────────────────────────────────────────────────
  function renderSettingsTab(bodyEl) {
    bodyEl.innerHTML = `
      <label class="rcpi-set-row"><input type="checkbox" data-k="probeAutoRun"> Auto-run link/image check on page load (makes network requests)</label>
      <label class="rcpi-set-row"><input type="checkbox" data-k="citationsAutoRun"> Auto-run citation check on page load</label>
      <label class="rcpi-set-row"><input type="checkbox" data-k="a11yAutoRun"> Auto-run accessibility scan on page load</label>
      <label class="rcpi-set-row"><input type="checkbox" data-k="originBadges"> Show image origin badges on figures (this browser only, learners never see them)</label>
      <div class="rcpi-sec-title" style="margin-top:14px">Ignore domains for link check</div>
      <textarea class="rcpi-textarea" data-ignore rows="6"></textarea>
      <button class="rcpi-btn sec" data-save-ignore style="margin-top:6px">Save ignore list</button>
    `;
    Object.keys(DEFAULTS).forEach(k => {
      const cb = bodyEl.querySelector(`[data-k="${k}"]`);
      cb.checked = !!FEATURES[k];
      cb.addEventListener('change', () => { FEATURES[k] = cb.checked; saveSettings(FEATURES); if (k === 'originBadges') applyOriginBadges(); });
    });
    const ta = bodyEl.querySelector('[data-ignore]');
    ta.value = S.loadIgnoreDomains().join('\n');
    bodyEl.querySelector('[data-save-ignore]').addEventListener('click', () => {
      const list = ta.value.split('\n').map(s => s.trim()).filter(Boolean);
      S.saveIgnoreDomains(list);
      S.toast('Ignore list saved', uiMountDoc);
    });
  }

  // ─── SNIPPET LOCATOR TAB ────────────────────────────────────────────
  function renderLocateTab(bodyEl) {
    bodyEl.innerHTML = `
      <p class="rcpi-hint">Paste one or more HTML snippets — a clean copy of an element's source. Separate multiple snippets with a line containing just <code>---</code>. Locate finds each on the page and steps through them top to bottom.</p>
      <textarea class="rcpi-textarea" data-snippets rows="8"></textarea>
      <div class="rcpi-tab-toolbar" style="margin-top:8px;">
        <button class="rcpi-btn" data-run>Find &amp; Locate</button>
        <button class="rcpi-btn sec" data-save>Save snippets</button>
        <button class="rcpi-btn sec" data-next-page>Next page →</button>
      </div>
      <div class="rcpi-progress" data-status></div>
      <div class="rcpi-tab-toolbar" data-stepper style="display:none;">
        <button class="rcpi-btn sec" data-prev>◀ Prev</button>
        <span class="rcpi-muted" data-count></span>
        <button class="rcpi-btn sec" data-next>Next ▶</button>
      </div>
      <div class="rcpi-list" data-results></div>
    `;
    const ta = bodyEl.querySelector('[data-snippets]');
    ta.value = loadLocateSnippets().join('\n---\n');
    bodyEl.querySelector('[data-save]').addEventListener('click', () => {
      saveLocateSnippets(parseSnippets(ta.value));
      S.toast('Snippets saved', uiMountDoc);
    });

    let matches = [];
    let cursor = -1;
    const statusEl = bodyEl.querySelector('[data-status]');
    const stepperEl = bodyEl.querySelector('[data-stepper]');
    const countEl = bodyEl.querySelector('[data-count]');
    const resultsEl = bodyEl.querySelector('[data-results]');

    function goTo(i) {
      if (!matches.length) return;
      cursor = ((i % matches.length) + matches.length) % matches.length;
      locate(matches[cursor].el, `Match ${cursor + 1} of ${matches.length}`, 'warn');
      countEl.textContent = `${cursor + 1} / ${matches.length}`;
      resultsEl.querySelectorAll('.rcpi-row').forEach((r, ri) => r.classList.toggle('rcpi-row-active', ri === cursor));
    }

    function run() {
      const snippets = parseSnippets(ta.value);
      saveLocateSnippets(snippets);
      matches = findSnippetMatches(snippets);
      cursor = -1;
      if (!matches.length) {
        statusEl.textContent = snippets.length ? 'No matches found on this page.' : 'Paste at least one snippet.';
        stepperEl.style.display = 'none';
        resultsEl.innerHTML = '';
        return;
      }
      statusEl.textContent = `${matches.length} match${matches.length === 1 ? '' : 'es'} found, ordered top to bottom.`;
      stepperEl.style.display = 'flex';
      resultsEl.innerHTML = matches.map((m, i) => `
        <div class="rcpi-row">
          <div class="rcpi-row-main"><span class="rcpi-cat">#${i + 1}</span><span class="rcpi-msg">${S.escapeHtml(m.el.tagName.toLowerCase())}${m.el.id ? '#' + S.escapeHtml(m.el.id) : ''} — snippet ${m.snippetIndex + 1}</span></div>
          <button class="rcpi-locate-btn">Locate</button>
        </div>`).join('');
      resultsEl.querySelectorAll('.rcpi-locate-btn').forEach((btn, i) => btn.addEventListener('click', () => goTo(i)));
      goTo(0);
    }

    bodyEl.querySelector('[data-run]').addEventListener('click', run);
    bodyEl.querySelector('[data-prev]').addEventListener('click', () => goTo(cursor - 1));
    bodyEl.querySelector('[data-next]').addEventListener('click', () => goTo(cursor + 1));
    bodyEl.querySelector('[data-next-page]').addEventListener('click', () => {
      // Page nav is a real D2L navigation, not SPA-in-place — the panel
      // re-mounts fresh on the new page (Locate tab restored via the
      // shared shell's tab-persistence), so no re-run needed here.
      clickNextPageButton();
    });
  }

  // ─── SHELL / FAB BADGE ────────────────────────────────────────────────
  let shell = null;
  let keydownHandler = null;
  function updateFabBadge() {
    if (!shell) return;
    const errs = a11yResult ? a11yResult.issues.filter(i => i.severity === 'error').length : 0;
    const broken = probeResult ? probeResult.filter(r => r.klass === 'broken').length : 0;
    const n = errs + broken;
    shell.setBadge(n ? `<span class="rcpi-badge err">${n}</span>` : '');
  }

  // ─── BLOCK COMMENTS ─────────────────────────────────────────────────
  let comments = null;
  function startComments() {
    if (comments) comments.destroy();
    comments = null;
    if (!S.createBlockComments) return;
    comments = S.createBlockComments({
      uiDoc: uiMountDoc,
      getDoc: () => document,
      getPage: () => {
        const url = S.getBrightspaceUrl();
        const key = S.topicKeyFromViewUrl(url);
        if (!key) return null;
        const h1 = document.querySelector('h1');
        return { key, url, title: ((h1 && h1.textContent) || document.title || '').replace(/\s+/g, ' ').trim() };
      },
      canHover: true,
      locate: (el, label) => locate(el, label, 'warn'),
      reveal: () => {
        if (!shell) return;
        shell.setMinimized(false);
        const tab = uiMountDoc.querySelector('#rcpi-audit-panel .rcpi-shell-tab[data-tab="comments"]');
        if (tab) tab.click();
      },
    });
  }
  function addCommentButton(row, el, text) {
    if (!comments) return;
    const b = uiMountDoc.createElement('button');
    b.type = 'button';
    b.className = 'rcpi-locate-btn';
    b.textContent = '+ Comment';
    b.addEventListener('click', () => comments.addFor(el, text));
    row.appendChild(b);
  }

  function mount() {
    if (comments) { comments.destroy(); comments = null; }
    if (isExcludedPage()) { removePanel(); return; }
    startComments();
    injectAuditCss(uiMountDoc);
    // Results belong to the page they came from.
    a11yResult = null;
    probeResult = null;
    clearOutline();
    const tabs = [
      { id: 'a11y', label: 'Accessibility', render: renderA11yTab },
      { id: 'links', label: 'Links & URLs', render: renderLinksTab },
      { id: 'citations', label: 'Citations', render: renderCitationsTab },
      { id: 'copyright', label: 'Copyright & H5P', render: renderCopyrightTab },
      { id: 'locate', label: '📍 Locate', render: renderLocateTab },
      ...(comments ? [{ id: 'comments', label: '💬', render: el => comments.mount(el) }] : []),
      { id: 'settings', label: 'Settings', render: renderSettingsTab },
      ...S.CUSTOM_AUDIT_TABS, // expansion point — see shared core registerAuditTab()
    ];
    shell = S.createDockedShell({
      doc: uiMountDoc,
      side: 'right',
      idPrefix: 'rcpi-audit',
      title: '🔍 Audit Toolkit',
      minIcon: '⟩',
      width: 400,
      defaultMinimized: true,
      tabs
    });

    // Auto-run on load per settings (mirrors previous FAB auto-run behaviour,
    // now firing on mount since there's no click-to-open FAB any more).
    setTimeout(() => {
      try {
        if (FEATURES.a11yAutoRun) runA11yScan();
        applyOriginBadges();
        startBadgeTimer();
        appendThisPage(); // no-op if recording session isn't active
        syncIssues(false);
        updateFabBadge();
      } catch (e) {}
    }, 1000);
    // Lazy content and frames: check again once the page has settled.
    setTimeout(() => { try { syncIssues(S.loadAuditSession().active); } catch (e) {} }, 6000);

    if (keydownHandler) uiMountDoc.removeEventListener('keydown', keydownHandler);
    keydownHandler = (e) => {
      if (e.altKey && e.shiftKey && e.key.toLowerCase() === 'e') shell.setMinimized(false);
    };
    uiMountDoc.addEventListener('keydown', keydownHandler);
  }

  function injectAuditCss(doc) {
    if (doc.getElementById('rcpi-audit-css')) return;
    const s = doc.createElement('style');
    s.id = 'rcpi-audit-css';
    // Same button/spacing/colour tokens as the Edit Toolkit's .bb-btn family
    // (own class names to avoid any risk of colliding with bb- classes if
    // both scripts are ever present in the same top document).
    s.textContent = `
      #rcpi-audit-panel .rcpi-shell-tabs { flex-wrap: wrap; }
      .rcpi-tab-toolbar { display: flex; gap: 6px; margin-bottom: 10px; flex-wrap: wrap; }
      .rcpi-btn {
        padding: 3px 8px; border-radius: 4px; border: 1px solid;
        cursor: pointer; font-size: 11px; white-space: nowrap;
        background: #002d72; color: #fff; border-color: #002d72;
      }
      .rcpi-btn:hover { background: #0040a0; }
      .rcpi-btn.sec { background: #fff; color: #6e7477; border-color: #cdd5dc; }
      .rcpi-btn.sec:hover { background: #f8f9fa; }
      .rcpi-btn.danger { background: #dc3545; border-color: #dc3545; }
      .rcpi-sum-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 10px; }
      .rcpi-badge { border-radius: 10px; padding: 2px 8px; font-size: 11px; font-weight: 700; color: #fff; }
      .rcpi-badge.err { background: #dc3545; }
      .rcpi-badge.warn { background: #fd7e14; }
      .rcpi-badge.info { background: #33607a; }
      .rcpi-badge.ok { background: #198754; }
      .rcpi-muted { color: #6e7477; font-size: 11px; }
      .rcpi-sec-title { font-weight: 700; margin: 14px 0 4px; padding-top: 10px; border-top: 1px solid #e5e9f0; font-size: 13px; color: #002d72; }
      .rcpi-sec-title:first-child { margin-top: 0; padding-top: 0; border-top: 0; }
      .rcpi-empty { color: #6e7477; font-size: 12px; padding: 6px 0; }
      .rcpi-row {
        display: flex; align-items: flex-start; gap: 6px;
        padding: 4px 2px; border-bottom: 1px solid #f1f5fb; font-size: 12px;
      }
      .rcpi-row-main { flex: 1; min-width: 0; }
      .rcpi-sev-dot { display: none; } /* colour now carried by rcpi-cat text colour, matches .bb-audit-icon */
      .rcpi-sev-error .rcpi-cat, .rcpi-sev-err .rcpi-cat { color: #dc3545; }
      .rcpi-sev-warn  .rcpi-cat { color: #fd7e14; }
      .rcpi-sev-info  .rcpi-cat { color: #33607a; }
      .rcpi-cat { font-weight: 700; font-size: 11px; margin-right: 4px; }
      .rcpi-msg { font-size: 13px; color: #1b2733; word-break: break-word; }
      .rcpi-locate-btn {
        flex: 0 0 auto; background: #fff; border: 1px solid #cdd5dc; color: #6e7477;
        border-radius: 4px; padding: 3px 8px; font-size: 11px; cursor: pointer;
      }
      .rcpi-locate-btn:hover { background: #f8f9fa; }
      .rcpi-locate-btn:disabled { opacity: .4; cursor: default; }
      .rcpi-row-active { background: #eef3fb; }
      .rcpi-progress { font-size: 12px; color: #6e7477; margin-bottom: 6px; }
      .rcpi-set-row { display: block; font-size: 13px; margin-bottom: 8px; }
      .rcpi-textarea { width: 100%; box-sizing: border-box; font: 12px monospace; border: 1px solid #cdd5dc; border-radius: 4px; padding: 6px; }
      .rcpi-checking { color: #6e7477; font-style: italic; }
      .rcpi-how { font-size: 12px; color: #1b2733; margin: 2px 0; }
    `;
    doc.head.appendChild(s);
  }

  // Unit pages "mostly work" because they tend to be reached via a real
  // navigation (reload/URL bar); lesson and folder pages are reached via
  // D2L's client-side routing between content types, which changes
  // location.pathname without a document load — Tampermonkey never
  // re-runs the script, so the panel and its captured references go
  // stale. Poll for a pathname change and remount instead of relying on
  // a full reload.
  const pathKey = () => location.pathname + '|' + (function () { try { return uiMountDoc.location.pathname; } catch (e) { return ''; } })();
  let lastPath = pathKey();
  setInterval(() => {
    if (pathKey() === lastPath) return;
    lastPath = pathKey();
    if (computeIsViewPath()) {
      try { mount(); } catch (e) { console.error('[rcpi-audit] remount on nav failed', e); }
    }
  }, 800);

  mount();
})();