import { Crepe } from '@milkdown/crepe';
import { replaceAll } from '@milkdown/kit/utils';

const { clipboard, ipcRenderer, webUtils } = require('electron');
const path = require('node:path');

const dropOverlay = document.getElementById('dropOverlay');
const fileList = document.getElementById('fileList');
const historyList = document.getElementById('historyList');
const historyGroup = document.getElementById('historyGroup');
const historyCountBadge = document.getElementById('historyCountBadge');
const editorHost = document.getElementById('editorHost');
const workspace = document.querySelector('.workspace');
const sidebar = document.querySelector('.sidebar');
const sidebarResizer = document.getElementById('sidebarResizer');
const copyBasecampBtn = document.getElementById('copyBasecampBtn');
const copyBasecampLabel = document.getElementById('copyBasecampLabel');

const MAX_RECENT_FILES = 50;
const SESSION_STORAGE_KEY = 'md-reader:session-v1';
const SIDEBAR_WIDTH_STORAGE_KEY = 'md-reader:sidebar-width-v1';
const SESSION_SAVE_DEBOUNCE_MS = 180;
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 520;
const SIDEBAR_DEFAULT_WIDTH = 280;
const COPY_BUTTON_RESET_MS = 1600;
const COPY_BUTTON_MIN_SPINNER_MS = 220;

let docs = [];
let recentFiles = [];
let activeDocId = null;
let untitledCount = 1;

let historyPulseTimer = null;
let editorSyncToken = 0;
let fileDragDepth = 0;
let sessionPersistTimer = null;
let blockHandleDragGuardAttached = false;
let copyButtonResetTimer = null;
let copyInFlight = false;

let crepeInstance = null;
let editorReadyPromise = null;

const INITIAL_CONTENT = `# MD Reader\n\nDrop a Markdown file into this window or use **Cmd/Ctrl + O**.\n\n## Quick Start\n\n- Open files from dialog or drag-and-drop\n- Switch files from the left sidebar\n- Close files from the sidebar ` + '`x`' + `\n- Save with **Ctrl/Cmd + S**`;
const PIN_ICON_OUTLINE_SVG = `
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.8"></circle>
    <path
      d="M9.35 8.4h5.3l-1 2.65 1.45 1.15v.65H12.7V16.9h-1.4v-4.05H8.9v-.65l1.45-1.15z"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    ></path>
  </svg>
`;
const PIN_ICON_FILLED_SVG = `
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <circle cx="12" cy="12" r="9" fill="currentColor"></circle>
    <path
      d="M9.35 8.4h5.3l-1 2.65 1.45 1.15v.65H12.7V16.9h-1.4v-4.05H8.9v-.65l1.45-1.15z"
      fill="none"
      stroke="white"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    ></path>
  </svg>
`;
const CLOSE_ICON_SVG = `
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path
      d="M8 8l8 8M16 8l-8 8"
      fill="none"
      stroke="currentColor"
      stroke-width="1.85"
      stroke-linecap="round"
      stroke-linejoin="round"
    ></path>
  </svg>
`;

function sleep(ms) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function nextFrame() {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

function canonicalPath(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return null;
  }

  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function createDoc({ filePath = null, content = '', isDirty = false } = {}) {
  return {
    id: `${Date.now()}-${Math.random().toString(16).slice(2, 9)}`,
    filePath: filePath ? path.resolve(filePath) : null,
    fileKey: canonicalPath(filePath),
    content,
    isDirty,
    isPinned: false,
    pinnedAt: null,
    untitledIndex: filePath ? null : untitledCount++
  };
}

function getActiveDoc() {
  return docs.find((doc) => doc.id === activeDocId) || null;
}

function docDisplayName(doc) {
  if (doc.filePath) {
    return path.basename(doc.filePath);
  }

  return `untitled-${doc.untitledIndex}.md`;
}

function touchRecentFile(filePath) {
  const fileKey = canonicalPath(filePath);
  if (!fileKey) {
    return;
  }

  const resolvedPath = path.resolve(filePath);
  recentFiles = recentFiles.filter((item) => item.fileKey !== fileKey);
  recentFiles.unshift({ filePath: resolvedPath, fileKey });

  if (recentFiles.length > MAX_RECENT_FILES) {
    recentFiles.length = MAX_RECENT_FILES;
  }
}

function serializeSessionState() {
  return {
    version: 1,
    docs: docs.map((doc) => ({
      id: doc.id,
      filePath: doc.filePath,
      content: doc.content,
      isDirty: doc.isDirty,
      isPinned: doc.isPinned,
      pinnedAt: doc.pinnedAt,
      untitledIndex: doc.untitledIndex
    })),
    recentFiles: recentFiles.map((item) => item.filePath),
    activeDocId,
    untitledCount
  };
}

function persistSessionNow() {
  try {
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(serializeSessionState()));
  } catch {
    // Ignore storage quota and serialization errors.
  }
}

function schedulePersistSession() {
  if (sessionPersistTimer) {
    clearTimeout(sessionPersistTimer);
  }

  sessionPersistTimer = setTimeout(() => {
    sessionPersistTimer = null;
    persistSessionNow();
  }, SESSION_SAVE_DEBOUNCE_MS);
}

function restoreSessionState() {
  let parsed = null;

  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) {
      return false;
    }

    parsed = JSON.parse(raw);
  } catch {
    localStorage.removeItem(SESSION_STORAGE_KEY);
    return false;
  }

  if (!parsed || !Array.isArray(parsed.docs) || parsed.docs.length === 0) {
    return false;
  }

  const restoredDocs = [];
  const seenIds = new Set();
  let maxUntitledIndex = 0;

  for (const entry of parsed.docs) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }

    const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : null;
    if (!id || seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);

    const hasFilePath = typeof entry.filePath === 'string' && entry.filePath.length > 0;
    const resolvedPath = hasFilePath ? path.resolve(entry.filePath) : null;

    let untitledIndex = null;
    if (!resolvedPath) {
      const restoredIndex = Number.isInteger(entry.untitledIndex) && entry.untitledIndex > 0 ? entry.untitledIndex : maxUntitledIndex + 1;
      untitledIndex = restoredIndex;
      maxUntitledIndex = Math.max(maxUntitledIndex, restoredIndex);
    }

    restoredDocs.push({
      id,
      filePath: resolvedPath,
      fileKey: canonicalPath(resolvedPath),
      content: typeof entry.content === 'string' ? entry.content : '',
      isDirty: Boolean(entry.isDirty),
      isPinned: Boolean(entry.isPinned),
      pinnedAt: Number.isFinite(entry.pinnedAt) ? Number(entry.pinnedAt) : null,
      untitledIndex
    });
  }

  if (restoredDocs.length === 0) {
    return false;
  }

  const restoredRecent = [];
  if (Array.isArray(parsed.recentFiles)) {
    for (const item of parsed.recentFiles) {
      const filePath = typeof item === 'string' ? item : item?.filePath;
      const fileKey = canonicalPath(filePath);
      if (!fileKey) {
        continue;
      }

      const resolvedPath = path.resolve(filePath);
      if (restoredRecent.some((recent) => recent.fileKey === fileKey)) {
        continue;
      }

      restoredRecent.push({ filePath: resolvedPath, fileKey });
      if (restoredRecent.length >= MAX_RECENT_FILES) {
        break;
      }
    }
  }

  docs = restoredDocs;
  recentFiles = restoredRecent;

  const preferredActiveId = typeof parsed.activeDocId === 'string' ? parsed.activeDocId : null;
  activeDocId = docs.some((doc) => doc.id === preferredActiveId) ? preferredActiveId : docs[0].id;

  const persistedUntitledCount =
    Number.isInteger(parsed.untitledCount) && parsed.untitledCount > 0 ? parsed.untitledCount : 1;
  untitledCount = Math.max(persistedUntitledCount, maxUntitledIndex + 1, 1);

  return true;
}

function pulseHistoryArrival() {
  if (!historyGroup) {
    return;
  }

  historyGroup.classList.remove('arrived');
  void historyGroup.offsetWidth;
  historyGroup.classList.add('arrived');

  if (historyPulseTimer) {
    clearTimeout(historyPulseTimer);
  }

  historyPulseTimer = setTimeout(() => {
    historyGroup.classList.remove('arrived');
    historyPulseTimer = null;
  }, 460);
}

function animateClosedFileToHistory(fileName, sourceRect) {
  const target = historyGroup?.querySelector('summary');
  if (!target || !sourceRect) {
    pulseHistoryArrival();
    return;
  }

  const targetRect = target.getBoundingClientRect();
  const ghost = document.createElement('div');
  ghost.className = 'file-fly-ghost';
  ghost.textContent = fileName;
  ghost.style.left = `${sourceRect.left}px`;
  ghost.style.top = `${sourceRect.top}px`;
  ghost.style.width = `${Math.min(sourceRect.width, 220)}px`;

  document.body.appendChild(ghost);

  const fromCenterX = sourceRect.left + sourceRect.width * 0.5;
  const fromCenterY = sourceRect.top + sourceRect.height * 0.5;
  const toCenterX = targetRect.left + targetRect.width * 0.5;
  const toCenterY = targetRect.top + targetRect.height * 0.5;

  const deltaX = toCenterX - fromCenterX;
  const deltaY = toCenterY - fromCenterY;

  const animation = ghost.animate(
    [
      { transform: 'translate(0, 0) scale(1)', opacity: 1 },
      { transform: `translate(${deltaX}px, ${deltaY}px) scale(0.84)`, opacity: 0.2 }
    ],
    { duration: 430, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', fill: 'forwards' }
  );

  animation.onfinish = () => {
    ghost.remove();
    pulseHistoryArrival();
  };
}

function clampSidebarWidth(width) {
  if (!Number.isFinite(width)) {
    return SIDEBAR_DEFAULT_WIDTH;
  }

  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, width));
}

function applySidebarWidth(width) {
  if (!workspace) {
    return SIDEBAR_DEFAULT_WIDTH;
  }

  const clamped = clampSidebarWidth(width);
  workspace.style.setProperty('--sidebar-width', `${clamped}px`);
  return clamped;
}

function persistSidebarWidth(width) {
  try {
    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clampSidebarWidth(width)));
  } catch {
    // Ignore storage errors.
  }
}

function restoreSidebarWidth() {
  let width = SIDEBAR_DEFAULT_WIDTH;

  try {
    const raw = localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) {
        width = parsed;
      }
    }
  } catch {
    // Ignore storage errors.
  }

  applySidebarWidth(width);
}

function initSidebarResizer() {
  if (!workspace || !sidebar || !sidebarResizer) {
    return;
  }

  let activePointerId = null;
  let startX = 0;
  let startWidth = SIDEBAR_DEFAULT_WIDTH;

  const finishResize = (event) => {
    if (activePointerId !== event.pointerId) {
      return;
    }

    const finalWidth = sidebar.getBoundingClientRect().width;
    persistSidebarWidth(finalWidth);

    activePointerId = null;
    document.body.classList.remove('resizing-sidebar');
    sidebarResizer.classList.remove('dragging');

    try {
      sidebarResizer.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore if pointer capture is already released.
    }
  };

  sidebarResizer.addEventListener('pointerdown', (event) => {
    if (window.matchMedia('(max-width: 860px)').matches) {
      return;
    }

    event.preventDefault();
    activePointerId = event.pointerId;
    startX = event.clientX;
    startWidth = sidebar.getBoundingClientRect().width;
    sidebarResizer.classList.add('dragging');
    document.body.classList.add('resizing-sidebar');
    sidebarResizer.setPointerCapture(event.pointerId);
  });

  sidebarResizer.addEventListener('pointermove', (event) => {
    if (activePointerId !== event.pointerId) {
      return;
    }

    const deltaX = event.clientX - startX;
    applySidebarWidth(startWidth + deltaX);
  });

  sidebarResizer.addEventListener('pointerup', finishResize);
  sidebarResizer.addEventListener('pointercancel', finishResize);
}

function getSidebarDocGroups() {
  return {
    pinnedDocs: docs.filter((doc) => doc.isPinned).sort((a, b) => (b.pinnedAt || 0) - (a.pinnedAt || 0)),
    unpinnedDocs: docs.filter((doc) => !doc.isPinned)
  };
}

function togglePin(docId) {
  const doc = docs.find((item) => item.id === docId);
  if (!doc) {
    return;
  }

  if (doc.isPinned) {
    doc.isPinned = false;
    doc.pinnedAt = null;
  } else {
    doc.isPinned = true;
    doc.pinnedAt = Date.now();
  }

  updateWindowInfo();
}

function renderFileList() {
  fileList.innerHTML = '';

  const { pinnedDocs, unpinnedDocs } = getSidebarDocGroups();
  const orderedDocs = [...pinnedDocs, ...unpinnedDocs];

  for (const doc of orderedDocs) {
    const item = document.createElement('li');
    item.className = 'file-item';
    item.dataset.docId = doc.id;

    if (doc.isPinned) {
      item.classList.add('pinned');
    }

    if (doc.id === activeDocId) {
      item.classList.add('active');
    }

    const selectBtn = document.createElement('button');
    selectBtn.type = 'button';
    selectBtn.className = 'file-open';
    selectBtn.title = doc.filePath || docDisplayName(doc);
    selectBtn.addEventListener('click', () => {
      void activateDoc(doc.id);
    });

    const label = document.createElement('span');
    label.className = 'file-name';
    label.textContent = docDisplayName(doc);

    const marker = document.createElement('span');
    marker.className = 'file-marker';
    marker.textContent = doc.isDirty ? '*' : '';

    selectBtn.appendChild(label);
    selectBtn.appendChild(marker);

    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'file-pin';
    pinBtn.innerHTML = doc.isPinned ? PIN_ICON_FILLED_SVG : PIN_ICON_OUTLINE_SVG;
    pinBtn.setAttribute('aria-label', doc.isPinned ? `Unpin ${docDisplayName(doc)}` : `Pin ${docDisplayName(doc)}`);
    pinBtn.title = doc.isPinned ? 'Unpin from top' : 'Pin to top';

    if (doc.isPinned) {
      pinBtn.classList.add('pinned');
    }

    pinBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      togglePin(doc.id);
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'file-close';
    closeBtn.innerHTML = CLOSE_ICON_SVG;
    closeBtn.setAttribute('aria-label', `Close ${docDisplayName(doc)}`);
    closeBtn.title = `Close ${docDisplayName(doc)}`;
    closeBtn.addEventListener('click', async (event) => {
      event.stopPropagation();
      await closeDoc(doc.id, item);
    });

    item.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      ipcRenderer.send('sidebar:showContextMenu', {
        kind: 'open-doc',
        docId: doc.id,
        filePath: doc.filePath,
        isPinned: doc.isPinned
      });
    });

    item.appendChild(selectBtn);
    item.appendChild(pinBtn);
    item.appendChild(closeBtn);
    fileList.appendChild(item);

    if (doc.isPinned && unpinnedDocs.length > 0 && doc.id === pinnedDocs[pinnedDocs.length - 1]?.id) {
      const separator = document.createElement('li');
      separator.className = 'file-separator';
      separator.setAttribute('aria-hidden', 'true');
      fileList.appendChild(separator);
    }
  }
}

function renderHistoryList() {
  historyList.innerHTML = '';

  const openKeys = new Set(docs.map((doc) => doc.fileKey).filter(Boolean));
  const previousFiles = recentFiles.filter((item) => !openKeys.has(item.fileKey));

  if (historyCountBadge) {
    historyCountBadge.textContent = String(previousFiles.length);
  }

  if (previousFiles.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'history-empty';
    empty.textContent = 'No previous files yet';
    historyList.appendChild(empty);
    return;
  }

  for (const item of previousFiles) {
    const entry = document.createElement('li');
    entry.className = 'history-item';

    const openHistoryBtn = document.createElement('button');
    openHistoryBtn.type = 'button';
    openHistoryBtn.className = 'history-open';
    openHistoryBtn.title = item.filePath;
    openHistoryBtn.textContent = path.basename(item.filePath);
    openHistoryBtn.addEventListener('click', async () => {
      await openFileFromPath(item.filePath);
    });

    entry.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      ipcRenderer.send('sidebar:showContextMenu', {
        kind: 'history-file',
        filePath: item.filePath
      });
    });

    entry.appendChild(openHistoryBtn);
    historyList.appendChild(entry);
  }
}

function setCopyButtonState(state) {
  if (!copyBasecampBtn || !copyBasecampLabel) {
    return;
  }

  const active = getActiveDoc();
  const isDisabled = !active || state === 'copying';

  copyBasecampBtn.dataset.state = state;
  copyBasecampBtn.disabled = isDisabled;
  copyBasecampBtn.setAttribute('aria-busy', state === 'copying' ? 'true' : 'false');

  if (state === 'copying') {
    copyBasecampLabel.textContent = 'Converting...';
    return;
  }

  if (state === 'copied') {
    copyBasecampLabel.textContent = 'Copied HTML';
    return;
  }

  copyBasecampLabel.textContent = 'Copy for Basecamp';
}

function updateWindowInfo() {
  const active = getActiveDoc();
  const name = active ? docDisplayName(active) : 'untitled.md';

  document.title = `${name}${active && active.isDirty ? ' *' : ''} - MD Reader`;

  renderFileList();
  renderHistoryList();
  if (!copyInFlight) {
    setCopyButtonState('idle');
  }
  schedulePersistSession();
}

function attachBlockHandleDragGuard() {
  if (blockHandleDragGuardAttached) {
    return;
  }

  editorHost.addEventListener('dragstart', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }

    if (target.closest('.milkdown-block-handle')) {
      event.preventDefault();
    }
  });

  blockHandleDragGuardAttached = true;
}

async function ensureEditor() {
  if (editorReadyPromise) {
    return editorReadyPromise;
  }

  editorReadyPromise = (async () => {
    attachBlockHandleDragGuard();

    crepeInstance = new Crepe({
      root: editorHost,
      defaultValue: '',
      features: {
        [Crepe.Feature.BlockEdit]: {
          blockHandle: {
            getOffset: () => 0
          }
        },
        [Crepe.Feature.Cursor]: false
      }
    });

    crepeInstance.on((api) => {
      api.markdownUpdated((_ctx, markdown) => {
        const active = getActiveDoc();
        if (!active) {
          return;
        }

        if (markdown === active.content) {
          return;
        }

        active.content = markdown;
        if (!active.isDirty) {
          active.isDirty = true;
        }

        updateWindowInfo();
      });
    });

    await crepeInstance.create();
    return crepeInstance;
  })();

  return editorReadyPromise;
}

function getCurrentMarkdown() {
  const active = getActiveDoc();
  if (!crepeInstance || !active) {
    return active ? active.content : '';
  }

  try {
    return crepeInstance.getMarkdown();
  } catch {
    return active.content;
  }
}

function markdownToPlainText(markdown) {
  return (markdown || '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function getVisiblePlainText() {
  const editorRoot = editorHost.querySelector('.ProseMirror');
  if (editorRoot && typeof editorRoot.innerText === 'string') {
    const visibleText = editorRoot.innerText.replace(/\n{3,}/g, '\n\n').trim();
    if (visibleText) {
      return visibleText;
    }
  }

  return markdownToPlainText(getCurrentMarkdown());
}

function plainTextToHtml(text) {
  const source = (text || '').trim();
  if (!source) {
    return '<p><br></p>';
  }

  return source
    .split(/\n{2,}/)
    .map((paragraph) => {
      const escaped = paragraph
        .split('\n')
        .map((line) => {
          const span = document.createElement('span');
          span.textContent = line;
          return span.innerHTML;
        })
        .join('<br>');
      return `<p>${escaped || '<br>'}</p>`;
    })
    .join('');
}

function tableToPreBlock(tableElement, targetDocument) {
  const rows = [];
  for (const tr of tableElement.querySelectorAll('tr')) {
    const cells = [];
    for (const cell of tr.querySelectorAll('th, td')) {
      cells.push((cell.textContent || '').trim());
    }
    rows.push(cells);
  }

  if (rows.length === 0) {
    return null;
  }

  const colCount = Math.max(...rows.map((r) => r.length));
  const colWidths = [];
  for (let c = 0; c < colCount; c++) {
    colWidths[c] = Math.max(...rows.map((r) => (r[c] || '').length), 1);
  }

  const lines = [];
  rows.forEach((row, i) => {
    const padded = row.map((cell, c) => cell.padEnd(colWidths[c]));
    lines.push(padded.join('  │  '));
    if (i === 0) {
      lines.push(colWidths.map((w) => '─'.repeat(w)).join('──┼──'));
    }
  });

  const pre = targetDocument.createElement('pre');
  pre.textContent = lines.join('\n');
  return pre;
}

function sanitizeClipboardNode(node, targetDocument) {
  if (node.nodeType === Node.TEXT_NODE) {
    return targetDocument.createTextNode(node.textContent || '');
  }

  if (node.nodeType !== Node.ELEMENT_NODE) {
    return null;
  }

  const element = /** @type {HTMLElement} */ (node);
  const tagName = element.tagName.toUpperCase();

  if (tagName === 'BR' && element.classList.contains('ProseMirror-trailingBreak')) {
    return null;
  }

  if (tagName === 'INPUT' && element.getAttribute('type') === 'checkbox') {
    return targetDocument.createTextNode(element.checked ? '☑ ' : '☐ ');
  }

  if (tagName === 'TABLE') {
    return tableToPreBlock(element, targetDocument);
  }

  if (tagName === 'SPAN' || tagName === 'DIV' || tagName === 'SECTION' || tagName === 'LABEL') {
    const fragment = targetDocument.createDocumentFragment();
    for (const child of Array.from(element.childNodes)) {
      const sanitizedChild = sanitizeClipboardNode(child, targetDocument);
      if (sanitizedChild) {
        fragment.appendChild(sanitizedChild);
      }
    }
    return fragment;
  }

  const mappedTagName =
    tagName === 'B' ? 'strong' :
    tagName === 'I' ? 'em' :
    tagName === 'S' ? 'del' :
    tagName === 'STRONG' ? 'strong' :
    tagName === 'EM' ? 'em' :
    tagName === 'DEL' ? 'del' :
    tagName === 'A' ? 'a' :
    tagName === 'CODE' ? 'code' :
    tagName === 'PRE' ? 'pre' :
    tagName === 'BLOCKQUOTE' ? 'blockquote' :
    tagName === 'UL' ? 'ul' :
    tagName === 'OL' ? 'ol' :
    tagName === 'LI' ? 'li' :
    tagName === 'P' ? '__br_block__' :
    tagName === 'BR' ? 'br' :
    tagName === 'H1' ? 'h1' :
    tagName === 'H2' ? 'h1' :
    tagName === 'H3' ? '__bold_br__' :
    tagName === 'H4' ? '__bold_br__' :
    tagName === 'H5' ? '__bold_br__' :
    tagName === 'H6' ? '__bold_br__' :
    tagName === 'HR' ? 'hr' :
    tagName === 'IMG' ? 'img' :
    null;

  if (!mappedTagName) {
    const fragment = targetDocument.createDocumentFragment();
    for (const child of Array.from(element.childNodes)) {
      const sanitizedChild = sanitizeClipboardNode(child, targetDocument);
      if (sanitizedChild) {
        fragment.appendChild(sanitizedChild);
      }
    }
    return fragment;
  }

  if (mappedTagName === '__bold_br__') {
    const fragment = targetDocument.createDocumentFragment();
    const strong = targetDocument.createElement('strong');
    for (const child of Array.from(element.childNodes)) {
      const sanitizedChild = sanitizeClipboardNode(child, targetDocument);
      if (sanitizedChild) {
        strong.appendChild(sanitizedChild);
      }
    }
    fragment.appendChild(strong);
    fragment.appendChild(targetDocument.createElement('br'));
    return fragment;
  }

  if (mappedTagName === '__br_block__') {
    const fragment = targetDocument.createDocumentFragment();
    for (const child of Array.from(element.childNodes)) {
      const sanitizedChild = sanitizeClipboardNode(child, targetDocument);
      if (sanitizedChild) {
        fragment.appendChild(sanitizedChild);
      }
    }
    if (fragment.childNodes.length === 0) {
      return null;
    }
    fragment.appendChild(targetDocument.createElement('br'));
    return fragment;
  }

  const cleanElement = targetDocument.createElement(mappedTagName);

  if (mappedTagName === 'a') {
    const href = element.getAttribute('href');
    if (href) {
      cleanElement.setAttribute('href', href);
    }
  }

  if (mappedTagName === 'img') {
    const src = element.getAttribute('src');
    if (!src) {
      return null;
    }
    cleanElement.setAttribute('src', src);
    const alt = element.getAttribute('alt');
    if (alt) {
      cleanElement.setAttribute('alt', alt);
    }
    return cleanElement;
  }

  for (const child of Array.from(element.childNodes)) {
    const sanitizedChild = sanitizeClipboardNode(child, targetDocument);
    if (sanitizedChild) {
      cleanElement.appendChild(sanitizedChild);
    }
  }

  if (cleanElement.childNodes.length === 0) {
    if (mappedTagName === 'li' || mappedTagName === 'blockquote') {
      cleanElement.appendChild(targetDocument.createElement('br'));
    }
  }

  if (mappedTagName === 'li') {
    // Strip leading list-marker text (e.g. "1." or "2.") that Milkdown keeps
    // inside the <li> — Basecamp's <ol> already numbers them.
    const first = cleanElement.firstChild;
    if (first && first.nodeType === Node.TEXT_NODE) {
      first.textContent = first.textContent.replace(/^\s*\d+\.\s*/, '');
      if (!first.textContent) {
        cleanElement.removeChild(first);
      }
    }
    // Remove trailing <br> inside <li> — the list item itself provides spacing.
    const last = cleanElement.lastChild;
    if (last && last.nodeName === 'BR') {
      cleanElement.removeChild(last);
    }
  }

  return cleanElement;
}

function buildBasecampHtml() {
  const editorRoot = editorHost.querySelector('.ProseMirror');
  const targetDocument = document.implementation.createHTMLDocument('');
  const container = targetDocument.createElement('div');

  if (editorRoot) {
    for (const child of Array.from(editorRoot.childNodes)) {
      const sanitizedChild = sanitizeClipboardNode(child, targetDocument);
      if (sanitizedChild) {
        container.appendChild(sanitizedChild);
      }
    }
  }

  let html = container.innerHTML.trim();
  // Add extra line break above titles, but not the very first element.
  html = html.replace(/<h1>/g, '<br><h1>');
  if (html.startsWith('<br>')) {
    html = html.slice(4);
  }
  return html || plainTextToHtml(markdownToPlainText(getCurrentMarkdown()));
}

async function copyForBasecamp() {
  const active = getActiveDoc();
  if (!active || copyInFlight) {
    return;
  }

  copyInFlight = true;
  if (copyButtonResetTimer) {
    window.clearTimeout(copyButtonResetTimer);
    copyButtonResetTimer = null;
  }

  setCopyButtonState('copying');
  const startTime = performance.now();

  try {
    persistActiveDocContent();
    await nextFrame();

    const html = buildBasecampHtml();
    const text = getVisiblePlainText();
    clipboard.write({ html, text });

    const elapsed = performance.now() - startTime;
    if (elapsed < COPY_BUTTON_MIN_SPINNER_MS) {
      await sleep(COPY_BUTTON_MIN_SPINNER_MS - elapsed);
    }

    setCopyButtonState('copied');
    copyButtonResetTimer = window.setTimeout(() => {
      copyButtonResetTimer = null;
      copyInFlight = false;
      setCopyButtonState('idle');
    }, COPY_BUTTON_RESET_MS);
    return;
  } catch (error) {
    window.alert(`Copy failed: ${error.message || String(error)}`);
  }

  copyInFlight = false;
  setCopyButtonState('idle');
}

function persistActiveDocContent() {
  const active = getActiveDoc();
  if (!active || !crepeInstance) {
    return;
  }

  const markdown = getCurrentMarkdown();
  if (markdown === active.content) {
    return;
  }

  active.content = markdown;
  if (!active.isDirty) {
    active.isDirty = true;
  }
}

async function setEditorMarkdown(markdown) {
  const editor = await ensureEditor();
  const value = typeof markdown === 'string' ? markdown : '';
  editor.editor.action(replaceAll(value, true));
}

async function syncActiveDocToEditor() {
  const syncToken = ++editorSyncToken;
  const active = getActiveDoc();
  const content = active ? active.content : '';

  try {
    await setEditorMarkdown(content);
  } catch (error) {
    window.alert(`Editor failed to load: ${error.message || String(error)}`);
    return;
  }

  if (syncToken !== editorSyncToken) {
    return;
  }

  updateWindowInfo();
}

async function activateDoc(docId) {
  if (docId === activeDocId) {
    return;
  }

  if (!docs.some((doc) => doc.id === docId)) {
    return;
  }

  persistActiveDocContent();
  activeDocId = docId;
  updateWindowInfo();
  await syncActiveDocToEditor();
}

function addDoc(doc, { makeActive = true } = {}) {
  docs.push(doc);

  if (makeActive) {
    persistActiveDocContent();
    activeDocId = doc.id;
    updateWindowInfo();
    void syncActiveDocToEditor();
    return;
  }

  updateWindowInfo();
}

async function confirmCloseDoc(doc) {
  if (!doc || !doc.isDirty) {
    return true;
  }

  return window.confirm(`"${docDisplayName(doc)}" has unsaved changes. Close without saving?`);
}

async function closeDoc(docId, sourceElement = null) {
  const index = docs.findIndex((doc) => doc.id === docId);
  if (index === -1) {
    return;
  }

  const doc = docs[index];
  const fileName = docDisplayName(doc);
  const sourceRect = sourceElement?.getBoundingClientRect ? sourceElement.getBoundingClientRect() : null;
  const shouldAnimateToHistory = Boolean(doc.filePath);

  if (doc.id === activeDocId) {
    persistActiveDocContent();
  }

  const canClose = await confirmCloseDoc(doc);
  if (!canClose) {
    return;
  }

  if (doc.filePath) {
    touchRecentFile(doc.filePath);
  }

  const wasActive = doc.id === activeDocId;
  docs.splice(index, 1);

  if (docs.length === 0) {
    const fallback = createDoc({ content: '' });
    docs.push(fallback);
    activeDocId = fallback.id;
    updateWindowInfo();
    await syncActiveDocToEditor();

    if (shouldAnimateToHistory) {
      requestAnimationFrame(() => {
        animateClosedFileToHistory(fileName, sourceRect);
      });
    }
    return;
  }

  if (wasActive) {
    const fallback = docs[Math.min(index, docs.length - 1)] || docs[0];
    activeDocId = fallback.id;
    updateWindowInfo();
    await syncActiveDocToEditor();
  } else {
    updateWindowInfo();
  }

  if (shouldAnimateToHistory) {
    requestAnimationFrame(() => {
      animateClosedFileToHistory(fileName, sourceRect);
    });
  }
}

function dedupeOpenDocsByPath(activeDoc) {
  if (!activeDoc || !activeDoc.fileKey) {
    return;
  }

  docs = docs.filter((doc) => doc.id === activeDoc.id || doc.fileKey !== activeDoc.fileKey);
}

async function openFileResult(result) {
  if (!result.ok) {
    if (!result.canceled) {
      window.alert(`Open failed: ${result.error || 'Unknown error'}`);
    }
    return false;
  }

  const incomingFilePath = path.resolve(result.filePath);
  const incomingKey = canonicalPath(incomingFilePath);
  touchRecentFile(incomingFilePath);

  const existing = docs.find((doc) => doc.fileKey && doc.fileKey === incomingKey);

  if (existing) {
    await activateDoc(existing.id);
    return true;
  }

  persistActiveDocContent();

  const openedDoc = createDoc({
    filePath: incomingFilePath,
    content: result.content,
    isDirty: false
  });

  docs.push(openedDoc);
  activeDocId = openedDoc.id;
  updateWindowInfo();
  await syncActiveDocToEditor();
  return true;
}

async function openFileFromPath(filePath) {
  const resolvedKey = canonicalPath(filePath);
  if (!resolvedKey) {
    window.alert('Open failed: Invalid file path.');
    return;
  }

  const existing = docs.find((doc) => doc.fileKey && doc.fileKey === resolvedKey);
  if (existing) {
    touchRecentFile(existing.filePath || filePath);
    await activateDoc(existing.id);
    return;
  }

  const result = await ipcRenderer.invoke('file:openPath', path.resolve(filePath));
  await openFileResult(result);
}

function newFile() {
  persistActiveDocContent();
  const doc = createDoc({ content: '' });
  docs.push(doc);
  activeDocId = doc.id;
  updateWindowInfo();
  void syncActiveDocToEditor();
}

async function openFile() {
  const result = await ipcRenderer.invoke('file:open');
  await openFileResult(result);
}

async function saveFile(saveAs = false) {
  const active = getActiveDoc();
  if (!active) {
    return false;
  }

  persistActiveDocContent();

  const result = await ipcRenderer.invoke('file:save', {
    filePath: active.filePath,
    content: active.content,
    saveAs
  });

  if (!result.ok) {
    if (!result.canceled) {
      window.alert(`Save failed: ${result.error || 'Unknown error'}`);
    }
    return false;
  }

  active.filePath = path.resolve(result.filePath);
  active.fileKey = canonicalPath(active.filePath);
  active.isDirty = false;
  touchRecentFile(active.filePath);

  dedupeOpenDocsByPath(active);
  updateWindowInfo();
  return true;
}

async function checkForUpdates() {
  const result = await ipcRenderer.invoke('app:checkForUpdates');

  if (!result || !result.ok) {
    window.alert('Update check failed.');
    return;
  }

  window.alert(`MD Reader ${result.version}\n\n${result.message}`);
}

function hasFilePayload(event) {
  const dt = event.dataTransfer;
  if (!dt) {
    return false;
  }

  if (dt.types && dt.types.length > 0) {
    const types = Array.from(dt.types);
    if (types.includes('Files')) {
      return true;
    }
  }

  if (dt.items && dt.items.length > 0) {
    return Array.from(dt.items).some((item) => item.kind === 'file');
  }

  if (dt.files && dt.files.length > 0) {
    return true;
  }

  return false;
}

function showDropOverlay() {
  dropOverlay.hidden = false;
}

function hideDropOverlay() {
  dropOverlay.hidden = true;
}

function filePathFromDropEvent(event) {
  const files = Array.from(event.dataTransfer?.files || []);

  if (files.length > 0) {
    for (const file of files) {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        const resolved = webUtils.getPathForFile(file);
        if (resolved) {
          return resolved;
        }
      }

      if (typeof file.path === 'string' && file.path.length > 0) {
        return file.path;
      }
    }
  }

  const uriList = event.dataTransfer?.getData('text/uri-list') || '';
  const firstUri = uriList
    .split('\n')
    .map((value) => value.trim())
    .find((value) => value.startsWith('file://'));

  if (!firstUri) {
    return null;
  }

  try {
    return decodeURIComponent(new URL(firstUri).pathname);
  } catch {
    return null;
  }
}

window.addEventListener('dragenter', (event) => {
  if (!hasFilePayload(event)) {
    return;
  }

  event.preventDefault();
  fileDragDepth += 1;
  showDropOverlay();
});

window.addEventListener('dragover', (event) => {
  if (!hasFilePayload(event)) {
    return;
  }

  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  showDropOverlay();
});

window.addEventListener('dragleave', (event) => {
  if (dropOverlay.hidden) {
    return;
  }

  event.preventDefault();
  fileDragDepth = Math.max(0, fileDragDepth - 1);
  if (fileDragDepth === 0) {
    hideDropOverlay();
  }
});

window.addEventListener('dragend', () => {
  fileDragDepth = 0;
  hideDropOverlay();
});

window.addEventListener('drop', async (event) => {
  event.preventDefault();
  fileDragDepth = 0;
  hideDropOverlay();

  const filePath = filePathFromDropEvent(event);
  if (!filePath) {
    return;
  }

  await openFileFromPath(filePath);
});

window.addEventListener('blur', () => {
  fileDragDepth = 0;
  hideDropOverlay();
});

ipcRenderer.on('file:open-request', async (_event, filePath) => {
  await openFileFromPath(filePath);
});

ipcRenderer.on('app:command', (_event, command) => {
  if (command === 'new-file') {
    newFile();
    return;
  }

  if (command === 'open-file') {
    void openFile();
    return;
  }

  if (command === 'save-file') {
    void saveFile(false);
    return;
  }

  if (command === 'save-file-as') {
    void saveFile(true);
    return;
  }

  if (command === 'check-updates') {
    void checkForUpdates();
  }
});

ipcRenderer.on('sidebar:context-command', async (_event, payload) => {
  if (!payload || typeof payload !== 'object' || typeof payload.command !== 'string') {
    return;
  }

  if (payload.command === 'activate-doc' && typeof payload.docId === 'string') {
    await activateDoc(payload.docId);
    return;
  }

  if (payload.command === 'toggle-pin' && typeof payload.docId === 'string') {
    togglePin(payload.docId);
    return;
  }

  if (payload.command === 'close-doc' && typeof payload.docId === 'string') {
    const sourceElement = fileList.querySelector(`[data-doc-id="${payload.docId}"]`);
    await closeDoc(payload.docId, sourceElement);
    return;
  }

  if (payload.command === 'copy-basecamp-doc' && typeof payload.docId === 'string') {
    if (payload.docId !== activeDocId) {
      await activateDoc(payload.docId);
    }
    await copyForBasecamp();
    return;
  }

  if (payload.command === 'open-history-file' && typeof payload.filePath === 'string') {
    await openFileFromPath(payload.filePath);
  }
});

if (copyBasecampBtn) {
  copyBasecampBtn.addEventListener('click', () => {
    void copyForBasecamp();
  });
}

if (historyGroup) {
  historyGroup.open = false;
}

window.addEventListener('beforeunload', (event) => {
  persistActiveDocContent();
  persistSessionNow();
});

if (!restoreSessionState()) {
  addDoc(createDoc({ content: INITIAL_CONTENT }), { makeActive: true });
} else {
  updateWindowInfo();
  void syncActiveDocToEditor();
}

restoreSidebarWidth();
initSidebarResizer();
hideDropOverlay();
