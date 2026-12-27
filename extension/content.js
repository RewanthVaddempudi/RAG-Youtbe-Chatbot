const BACKEND_URL = "https://rag-youtbe-chatbot.onrender.com";
const STORAGE_KEY = "yt_rag_panel_prefs";

let hostEl = null;
let shadow = null;
let currentVideoId = null;
let uiReady = false;
let isBusy = false;
let isDragging = false;
let isResizing = false;
const transcriptCache = {};

async function fetchTranscriptFromYouTube(videoId) {
  if (transcriptCache[videoId]) return transcriptCache[videoId];

  // Fetch the watch page from the user's own browser/IP (avoids cloud IP blocks)
  const pageRes = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
    credentials: "include",
  });
  const html = await pageRes.text();

  const marker = '"captionTracks":';
  const startIdx = html.indexOf(marker);
  if (startIdx === -1) {
    throw new Error("No captions available for this video.");
  }

  // Extract the JSON array after "captionTracks":
  const arrStart = html.indexOf("[", startIdx + marker.length);
  if (arrStart === -1) {
    throw new Error("Could not parse video caption tracks.");
  }

  let depth = 0;
  let arrEnd = -1;
  let inString = false;
  let escaped = false;
  for (let i = arrStart; i < html.length; i++) {
    const ch = html[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) {
          arrEnd = i + 1;
          break;
        }
      }
    }
  }

  if (arrEnd === -1) {
    throw new Error("Incomplete caption track metadata.");
  }

  const tracks = JSON.parse(html.slice(arrStart, arrEnd));
  if (!Array.isArray(tracks) || tracks.length === 0) {
    throw new Error("No caption tracks found for this video.");
  }

  // Prefer manual English, then auto English, then first available track
  const track =
    tracks.find((t) => t.languageCode === "en" && t.kind !== "asr") ||
    tracks.find((t) => t.languageCode === "en") ||
    tracks.find((t) => (t.languageCode || "").startsWith("en")) ||
    tracks[0];

  if (!track?.baseUrl) {
    throw new Error("Caption URL missing for this video.");
  }

  const capUrl = track.baseUrl.includes("fmt=")
    ? track.baseUrl
    : `${track.baseUrl}&fmt=json3`;
  const capRes = await fetch(capUrl, { credentials: "include" });
  const raw = await capRes.text();

  let transcript = "";
  if (raw.trim().startsWith("{")) {
    const data = JSON.parse(raw);
    transcript = (data.events || [])
      .map((ev) => (ev.segs || []).map((s) => s.utf8 || "").join(""))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  } else {
    const doc = new DOMParser().parseFromString(raw, "text/xml");
    transcript = Array.from(doc.querySelectorAll("text"))
      .map((n) => n.textContent || "")
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }

  if (!transcript) {
    throw new Error("Video transcript was empty.");
  }

  transcriptCache[videoId] = transcript;
  return transcript;
}

// Register keyboard guard IMMEDIATELY at document_start (before YouTube's scripts)
// so our capture-phase listener ALWAYS fires before YouTube's shortcut handlers.
for (const eventName of ["keydown", "keyup", "keypress"]) {
  window.addEventListener(
    eventName,
    (e) => {
      if (!shadow) return;
      const active = shadow.activeElement;
      if (
        active &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.isContentEditable)
      ) {
        e.stopImmediatePropagation();
      }
    },
    true
  );
}

function getVideoIdFromUrl() {
  const url = new URL(window.location.href);
  if (url.pathname === "/watch") {
    return url.searchParams.get("v");
  }
  const shortsMatch = url.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{11})/);
  return shortsMatch ? shortsMatch[1] : null;
}

async function loadPrefs() {
  try {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    return data[STORAGE_KEY] || {};
  } catch {
    return {};
  }
}

async function savePrefs(partial) {
  try {
    const current = await loadPrefs();
    await chrome.storage.local.set({ [STORAGE_KEY]: { ...current, ...partial } });
  } catch {
    // Ignore storage errors if extension reloads
  }
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(value, max));
}

function applyWidgetLayout(widget, prefs) {
  if (prefs.width) widget.style.width = `${clamp(prefs.width, 300, window.innerWidth - 16)}px`;
  if (prefs.height) widget.style.height = `${clamp(prefs.height, 300, window.innerHeight - 16)}px`;

  if (typeof prefs.left === "number" && typeof prefs.top === "number") {
    const maxLeft = Math.max(8, window.innerWidth - widget.offsetWidth - 8);
    const maxTop = Math.max(8, window.innerHeight - widget.offsetHeight - 8);
    widget.style.left = `${clamp(prefs.left, 8, maxLeft)}px`;
    widget.style.top = `${clamp(prefs.top, 8, maxTop)}px`;
    widget.style.right = "auto";
  }
}

function resetWidgetLayout(widget) {
  widget.style.width = "390px";
  widget.style.height = "520px";
  widget.style.left = "auto";
  widget.style.top = "74px";
  widget.style.right = "20px";
  savePrefs({ left: null, top: null, width: 390, height: 520, minimized: false });
}

function setStatusDot(status) {
  if (!shadow) return;
  const dots = [
    shadow.getElementById("rag-status-dot"),
    shadow.getElementById("rag-pill-dot"),
  ];
  const label = shadow.getElementById("rag-status-text");

  for (const dot of dots) {
    if (!dot) continue;
    dot.classList.remove("online", "offline");
    if (status === "online") {
      dot.classList.add("online");
      dot.title = "Backend connected";
    } else if (status === "offline") {
      dot.classList.add("offline");
      dot.title = "Backend offline — run python backend.py";
    }
  }

  if (label) {
    label.textContent = status === "online" ? "Online" : status === "offline" ? "Offline" : "Checking";
  }
}

async function checkBackendHealth() {
  try {
    const res = await fetch(`${BACKEND_URL}/health`);
    setStatusDot(res.ok ? "online" : "offline");
    return res.ok;
  } catch {
    setStatusDot("offline");
    return false;
  }
}

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderInlineMarkdown(escaped) {
  return escaped
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
}

function renderMarkdown(rawText) {
  const lines = escapeHtml(rawText).split(/\r?\n/);
  let html = "";
  let inList = null; // "ul" | "ol" | null

  const closeList = () => {
    if (inList) {
      html += `</${inList}>`;
      inList = null;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      closeList();
      continue;
    }

    const headingMatch = line.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      closeList();
      const level = headingMatch[1].length;
      html += `<h${level}>${renderInlineMarkdown(headingMatch[2])}</h${level}>`;
      continue;
    }

    const ulMatch = line.match(/^[-*•]\s+(.*)$/);
    if (ulMatch) {
      if (inList !== "ul") {
        closeList();
        html += "<ul>";
        inList = "ul";
      }
      html += `<li>${renderInlineMarkdown(ulMatch[1])}</li>`;
      continue;
    }

    const olMatch = line.match(/^\d+\.\s+(.*)$/);
    if (olMatch) {
      if (inList !== "ol") {
        closeList();
        html += "<ol>";
        inList = "ol";
      }
      html += `<li>${renderInlineMarkdown(olMatch[1])}</li>`;
      continue;
    }

    closeList();
    html += `<p>${renderInlineMarkdown(line)}</p>`;
  }

  closeList();
  return html || `<p>${escapeHtml(rawText)}</p>`;
}

function scrollToBottom() {
  const messages = shadow.getElementById("rag-messages");
  messages.scrollTop = messages.scrollHeight;
}

function appendUserMessage(text) {
  const messages = shadow.getElementById("rag-messages");
  const el = document.createElement("div");
  el.className = "rag-msg rag-msg-user";
  el.textContent = text;
  messages.appendChild(el);
  scrollToBottom();
  return el;
}

function appendBotMessage(text, { raw = false, meta = "" } = {}) {
  const messages = shadow.getElementById("rag-messages");
  const el = document.createElement("div");
  el.className = "rag-msg rag-msg-bot";

  const content = document.createElement("div");
  content.innerHTML = raw ? escapeHtml(text) : renderMarkdown(text);
  el.appendChild(content);

  if (!raw && text.trim()) {
    const footer = document.createElement("div");
    footer.className = "rag-msg-meta";

    if (meta) {
      const span = document.createElement("span");
      span.textContent = meta;
      footer.appendChild(span);
    }

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "rag-copy-btn";
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.textContent = "Copied!";
        setTimeout(() => (copyBtn.textContent = "Copy"), 1400);
      } catch {
        copyBtn.textContent = "Failed";
      }
    });
    footer.appendChild(copyBtn);
    el.appendChild(footer);
  }

  messages.appendChild(el);
  scrollToBottom();
  return el;
}

function createLoadingMessage(labelText) {
  const messages = shadow.getElementById("rag-messages");
  const el = document.createElement("div");
  el.className = "rag-msg rag-msg-bot";

  const start = Date.now();
  el.innerHTML = `
    <div class="rag-typing">
      <span class="rag-dots"><span></span><span></span><span></span></span>
      <span class="rag-loading-text">${escapeHtml(labelText)}</span>
    </div>
  `;
  messages.appendChild(el);
  scrollToBottom();

  const textSpan = el.querySelector(".rag-loading-text");
  const timer = setInterval(() => {
    const secs = Math.floor((Date.now() - start) / 1000);
    textSpan.textContent = `${labelText} (${secs}s)`;
  }, 1000);

  return {
    el,
    stop() {
      clearInterval(timer);
      return ((Date.now() - start) / 1000).toFixed(1);
    },
    fail(message) {
      clearInterval(timer);
      el.classList.add("rag-msg-error");
      el.textContent = message;
      scrollToBottom();
    },
    replace(markdownText, meta) {
      clearInterval(timer);
      el.remove();
      appendBotMessage(markdownText, { meta });
    },
  };
}

function setBusy(busy) {
  isBusy = busy;
  shadow.getElementById("rag-send-btn").disabled = busy;
  shadow.getElementById("rag-input").disabled = busy;
  for (const chip of shadow.querySelectorAll(".rag-chip")) {
    chip.disabled = busy;
  }
}

function setMinimized(minimized) {
  const widget = shadow.getElementById("rag-widget");
  const pill = shadow.getElementById("rag-pill");
  widget.classList.toggle("hidden", minimized);
  pill.classList.toggle("hidden", !minimized);
}

function enableDrag(widget, header) {
  let startX = 0;
  let startY = 0;
  let startLeft = 0;
  let startTop = 0;

  header.addEventListener("mousedown", (e) => {
    if (e.target.closest("button")) return;
    isDragging = true;
    const rect = widget.getBoundingClientRect();
    startX = e.clientX;
    startY = e.clientY;
    startLeft = rect.left;
    startTop = rect.top;
    widget.style.left = `${rect.left}px`;
    widget.style.top = `${rect.top}px`;
    widget.style.right = "auto";
    e.preventDefault();
    e.stopImmediatePropagation();
  });

  window.addEventListener(
    "mousemove",
    (e) => {
      if (!isDragging) return;
      const maxLeft = Math.max(8, window.innerWidth - widget.offsetWidth - 8);
      const maxTop = Math.max(8, window.innerHeight - widget.offsetHeight - 8);
      const nextLeft = clamp(startLeft + (e.clientX - startX), 8, maxLeft);
      const nextTop = clamp(startTop + (e.clientY - startY), 8, maxTop);
      widget.style.left = `${nextLeft}px`;
      widget.style.top = `${nextTop}px`;
      e.stopImmediatePropagation();
    },
    true
  );

  window.addEventListener(
    "mouseup",
    (e) => {
      if (!isDragging) return;
      isDragging = false;
      const rect = widget.getBoundingClientRect();
      savePrefs({ left: Math.round(rect.left), top: Math.round(rect.top) });
      e.stopImmediatePropagation();
    },
    true
  );
}

function enableResize(widget, handle) {
  let startX = 0;
  let startY = 0;
  let startWidth = 0;
  let startHeight = 0;

  handle.addEventListener("mousedown", (e) => {
    isResizing = true;
    const rect = widget.getBoundingClientRect();
    startX = e.clientX;
    startY = e.clientY;
    startWidth = rect.width;
    startHeight = rect.height;
    widget.style.left = `${rect.left}px`;
    widget.style.top = `${rect.top}px`;
    widget.style.right = "auto";
    e.preventDefault();
    e.stopImmediatePropagation();
  });

  window.addEventListener(
    "mousemove",
    (e) => {
      if (!isResizing) return;
      const maxWidth = window.innerWidth - widget.getBoundingClientRect().left - 8;
      const maxHeight = window.innerHeight - widget.getBoundingClientRect().top - 8;
      const nextWidth = clamp(startWidth + (e.clientX - startX), 300, Math.max(300, maxWidth));
      const nextHeight = clamp(startHeight + (e.clientY - startY), 300, Math.max(300, maxHeight));
      widget.style.width = `${nextWidth}px`;
      widget.style.height = `${nextHeight}px`;
      e.stopImmediatePropagation();
    },
    true
  );

  window.addEventListener(
    "mouseup",
    (e) => {
      if (!isResizing) return;
      isResizing = false;
      const rect = widget.getBoundingClientRect();
      savePrefs({ width: Math.round(rect.width), height: Math.round(rect.height) });
      e.stopImmediatePropagation();
    },
    true
  );
}

async function handleAsk(question) {
  if (!question.trim() || isBusy || !currentVideoId) return;

  appendUserMessage(question.trim());
  const loader = createLoadingMessage("Searching transcript");
  setBusy(true);

  try {
    const transcript = await fetchTranscriptFromYouTube(currentVideoId);
    const res = await fetch(`${BACKEND_URL}/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: window.location.href,
        question: question.trim(),
        transcript,
      }),
    });
    const rawText = await res.text();
    let data = {};
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error(rawText || `Server error (${res.status})`);
    }
    if (!res.ok) {
      throw new Error(data.detail || `Server error (${res.status})`);
    }
    const elapsed = loader.stop();
    loader.replace(data.answer, `${elapsed}s`);
    setStatusDot("online");
  } catch (err) {
    loader.fail(
      err.message === "Failed to fetch"
        ? "Cannot reach backend server."
        : `Error: ${err.message}`
    );
    setStatusDot("offline");
  } finally {
    setBusy(false);
  }
}

async function handleSummarize() {
  if (isBusy || !currentVideoId) return;

  appendUserMessage("Summarize this video");
  const loader = createLoadingMessage("Summarizing transcript");
  setBusy(true);

  try {
    const transcript = await fetchTranscriptFromYouTube(currentVideoId);
    const res = await fetch(`${BACKEND_URL}/summarize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: window.location.href,
        transcript,
      }),
    });
    const rawText = await res.text();
    let data = {};
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error(rawText || `Server error (${res.status})`);
    }
    if (!res.ok) {
      throw new Error(data.detail || `Server error (${res.status})`);
    }
    const elapsed = loader.stop();
    const meta = data.cached ? `Cached · ${elapsed}s` : `${elapsed}s`;
    loader.replace(data.summary, meta);
    setStatusDot("online");
  } catch (err) {
    loader.fail(
      err.message === "Failed to fetch"
        ? "Cannot reach backend server."
        : `Error: ${err.message}`
    );
    setStatusDot("offline");
  } finally {
    setBusy(false);
  }
}

function showWelcomeMessage(videoId) {
  const messages = shadow.getElementById("rag-messages");
  messages.innerHTML = "";
  appendBotMessage(
    `Ready to help with this video (\`${videoId}\`). Ask a question below or pick a quick action.`,
    { meta: "" }
  );
  // Hide the copy button on the welcome message
  const lastMeta = messages.querySelector(".rag-msg-meta");
  if (lastMeta) lastMeta.remove();
}

async function ensureUI() {
  if (uiReady) return;

  hostEl = document.createElement("div");
  hostEl.id = "yt-rag-extension-host";
  shadow = hostEl.attachShadow({ mode: "open" });

  const [html, css, prefs] = await Promise.all([
    fetch(chrome.runtime.getURL("panel.html")).then((r) => r.text()),
    fetch(chrome.runtime.getURL("styles.css")).then((r) => r.text()),
    loadPrefs(),
  ]);

  const styleEl = document.createElement("style");
  styleEl.textContent = css;
  shadow.appendChild(styleEl);

  const wrapper = document.createElement("div");
  wrapper.innerHTML = html;
  shadow.appendChild(wrapper);

  document.body.appendChild(hostEl);

  const widget = shadow.getElementById("rag-widget");
  const header = shadow.getElementById("rag-header");
  const resizeHandle = shadow.getElementById("rag-resize-handle");
  const minimizeBtn = shadow.getElementById("rag-minimize-btn");
  const closeBtn = shadow.getElementById("rag-close-btn");
  const resetBtn = shadow.getElementById("rag-reset-btn");
  const clearBtn = shadow.getElementById("rag-clear-btn");
  const pill = shadow.getElementById("rag-pill");
  const form = shadow.getElementById("rag-form");
  const input = shadow.getElementById("rag-input");
  const summarizeBtn = shadow.getElementById("rag-summarize-btn");

  applyWidgetLayout(widget, prefs);
  setMinimized(Boolean(prefs.minimized));

  enableDrag(widget, header);
  enableResize(widget, resizeHandle);

  minimizeBtn.addEventListener("click", () => {
    setMinimized(true);
    savePrefs({ minimized: true });
  });

  pill.addEventListener("click", () => {
    setMinimized(false);
    savePrefs({ minimized: false });
  });

  closeBtn.addEventListener("click", () => {
    hostEl.style.display = "none";
  });

  resetBtn.addEventListener("click", () => {
    resetWidgetLayout(widget);
    setMinimized(false);
  });

  clearBtn.addEventListener("click", () => {
    if (currentVideoId) showWelcomeMessage(currentVideoId);
  });

  summarizeBtn.addEventListener("click", () => handleSummarize());

  for (const chip of shadow.querySelectorAll(".rag-chip[data-question]")) {
    chip.addEventListener("click", () => handleAsk(chip.dataset.question));
  }

  // Keep hover, scroll, and drag events from triggering YouTube's background previews.
  // Safe to stop in capture phase because our own buttons don't rely on these events
  // (drag/resize mousemove handlers are registered earlier on window capture).
  const hoverAndScrollEvents = [
    "mouseover",
    "mouseout",
    "mouseenter",
    "mouseleave",
    "mousemove",
    "pointerover",
    "pointerout",
    "pointerenter",
    "pointerleave",
    "pointermove",
    "wheel",
  ];
  for (const eventName of hoverAndScrollEvents) {
    window.addEventListener(
      eventName,
      (e) => {
        if (isDragging || isResizing) {
          e.stopImmediatePropagation();
          return;
        }
        const path = e.composedPath();
        if (path.includes(widget) || path.includes(pill)) {
          e.stopImmediatePropagation();
        }
      },
      true
    );
  }

  // Block clicks/mousedown from bubbling out to YouTube while still letting
  // our own buttons, input focus, drag header, and resize handle work normally.
  for (const eventName of ["mousedown", "pointerdown", "mouseup", "pointerup", "click", "dblclick", "contextmenu"]) {
    hostEl.addEventListener(eventName, (e) => {
      e.stopPropagation();
    });
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const q = input.value;
    input.value = "";
    handleAsk(q);
  });

  uiReady = true;
}

async function syncWithCurrentPage() {
  const videoId = getVideoIdFromUrl();

  if (!videoId) {
    currentVideoId = null;
    if (hostEl) hostEl.style.display = "none";
    return;
  }

  await ensureUI();
  hostEl.style.display = "block";

  if (videoId !== currentVideoId) {
    currentVideoId = videoId;
    shadow.getElementById("rag-video-id").textContent = `ID: ${videoId}`;
    showWelcomeMessage(videoId);

    const prefs = await loadPrefs();
    setMinimized(Boolean(prefs.minimized));
    checkBackendHealth();
  }
}

// Allow toolbar popup to reopen or reset the floating panel
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "SHOW_PANEL") {
    ensureUI().then(() => {
      hostEl.style.display = "block";
      setMinimized(false);
      savePrefs({ minimized: false });
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === "RESET_LAYOUT") {
    ensureUI().then(() => {
      const widget = shadow.getElementById("rag-widget");
      hostEl.style.display = "block";
      resetWidgetLayout(widget);
      setMinimized(false);
      sendResponse({ ok: true });
    });
    return true;
  }
});

// Handle initial load (safe with run_at: document_start) + YouTube SPA navigation
function startExtension() {
  syncWithCurrentPage();
  window.addEventListener("yt-navigate-finish", syncWithCurrentPage);

  let lastUrl = window.location.href;
  setInterval(() => {
    if (window.location.href !== lastUrl) {
      lastUrl = window.location.href;
      syncWithCurrentPage();
    }
  }, 800);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", startExtension, { once: true });
} else {
  startExtension();
}
