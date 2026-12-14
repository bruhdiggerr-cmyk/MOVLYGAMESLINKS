const WORKER_URL = "https://super-darkness-c439.bruhdiggerr.workers.dev/";
const STORAGE_KEY = "movlylinks_school_filter";

const FILTER_NAMES = {
  goguardian: "GoGuardian",
  lightspeed: "Lightspeed",
  securly: "Securly",
  linewize: "Linewize",
  cisco_umbrella: "Cisco Umbrella",
  all: "Check All",
};

const listEl = document.getElementById("list");
const statusEl = document.getElementById("status");
const searchEl = document.getElementById("search");
const scanAllBtn = document.getElementById("scan-all-btn");
const activeFilterLabel = document.getElementById("active-filter-label");
const changeFilterBtn = document.getElementById("change-filter-btn");
const modalBackdrop = document.getElementById("filter-modal-backdrop");
const saveFilterBtn = document.getElementById("save-filter-btn");

let allLinks = [];
let selectedFilter = localStorage.getItem(STORAGE_KEY) || "";
const checkResultsCache = new Map();
let isScanningAll = false;

function updateFilterUI() {
  const effective = selectedFilter || "all";
  activeFilterLabel.textContent = "Filter: " + (FILTER_NAMES[effective] || effective);
}

function openFilterModal() {
  const current = selectedFilter || "all";
  const radios = document.querySelectorAll('input[name="schoolFilter"]');
  for (const r of radios) {
    r.checked = r.value === current;
  }
  modalBackdrop.classList.remove("hidden");
}

function closeFilterModal() {
  modalBackdrop.classList.add("hidden");
}

function initSchoolFilterOverlay() {
  updateFilterUI();
  if (!selectedFilter || !FILTER_NAMES[selectedFilter]) {
    openFilterModal();
  } else {
    closeFilterModal();
  }
}

function handleSaveFilter(e) {
  if (e && typeof e.preventDefault === "function") {
    e.preventDefault();
  }
  const chosen = document.querySelector('input[name="schoolFilter"]:checked');
  selectedFilter = (chosen && chosen.value) ? chosen.value : "all";
  try {
    localStorage.setItem(STORAGE_KEY, selectedFilter);
  } catch (_) {}
  updateFilterUI();
  closeFilterModal();
}

if (saveFilterBtn) {
  saveFilterBtn.onclick = handleSaveFilter;
  saveFilterBtn.addEventListener("click", handleSaveFilter);
}

if (modalBackdrop) {
  modalBackdrop.addEventListener("click", (e) => {
    if (e.target === modalBackdrop) {
      handleSaveFilter(e);
    }
  });
}

changeFilterBtn.addEventListener("click", () => {
  openFilterModal();
});

function parseLinksText(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function normalizeStatusBadge(rawStatus) {
  const s = String(rawStatus || "unknown").toLowerCase();
  if (s === "unblocked" || s === "allowed") {
    return { label: "Unblocked", cls: "badge badge-unblocked" };
  }
  if (s === "blocked") {
    return { label: "Blocked", cls: "badge badge-blocked" };
  }
  return { label: "Uncategorized/Unknown", cls: "badge badge-unknown" };
}

function formatResultDetails(data, filterKey) {
  const parts = [];
  const perFilterEntry = data && data.perFilter && filterKey !== "all" ? data.perFilter[filterKey] : null;
  const category = (perFilterEntry && perFilterEntry.category) || data.category || "Uncategorized";
  parts.push("Category: " + category);

  if (filterKey === "all" && data.perFilter) {
    const summaryItems = Object.entries(data.perFilter).map(([k, v]) => {
      const name = FILTER_NAMES[k] || k;
      const st = normalizeStatusBadge(v.status).label;
      return `${name}: ${st} (${v.category || "Uncategorized"})`;
    });
    if (summaryItems.length > 0) {
      parts.push(summaryItems.join(" | "));
    }
  }

  const reason = (perFilterEntry && perFilterEntry.reason) || data.reason;
  if (reason) {
    parts.push("Details: " + reason);
  }

  return parts.join(" • ");
}

function applyResultToRow(url, resultPayload, filterKey) {
  const safeId = encodeURIComponent(url);
  const badgeEl = document.querySelector(`[data-badge-for="${safeId}"]`);
  const detailEl = document.querySelector(`[data-detail-for="${safeId}"]`);
  if (!badgeEl || !detailEl) return;

  const entry = resultPayload && resultPayload.perFilter && filterKey !== "all"
    ? resultPayload.perFilter[filterKey]
    : null;
  const statusVal = (entry && entry.status) || resultPayload.status || "unknown";
  const badgeInfo = normalizeStatusBadge(statusVal);

  badgeEl.className = badgeInfo.cls;
  badgeEl.textContent = badgeInfo.label;
  detailEl.textContent = formatResultDetails(resultPayload, filterKey);
}

async function checkSingleLink(url, triggerBtn = null) {
  const activeFilter = selectedFilter || "all";

  if (!WORKER_URL || WORKER_URL === "YOUR_CLOUDFLARE_WORKER_URL") {
    const safeId = encodeURIComponent(url);
    const detailEl = document.querySelector(`[data-detail-for="${safeId}"]`);
    if (detailEl) {
      detailEl.textContent = "Set WORKER_URL at the top of app.js to your deployed Cloudflare Worker URL.";
    }
    return null;
  }

  const safeId = encodeURIComponent(url);
  const badgeEl = document.querySelector(`[data-badge-for="${safeId}"]`);
  const detailEl = document.querySelector(`[data-detail-for="${safeId}"]`);

  if (triggerBtn) triggerBtn.disabled = true;
  if (badgeEl) {
    badgeEl.className = "badge";
    badgeEl.textContent = "Checking...";
  }
  if (detailEl) {
    detailEl.textContent = "Querying Worker (" + (FILTER_NAMES[activeFilter] || activeFilter) + ")...";
  }

  try {
    const endpoint = new URL(WORKER_URL);
    endpoint.searchParams.set("url", url);
    endpoint.searchParams.set("filter", activeFilter);

    const resp = await fetch(endpoint.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
    });

    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(data.error || "HTTP " + resp.status);
    }

    checkResultsCache.set(url, { data, filterKey: activeFilter });
    applyResultToRow(url, data, activeFilter);
    return data;
  } catch (err) {
    if (badgeEl) {
      badgeEl.className = "badge badge-unknown";
      badgeEl.textContent = "Uncategorized/Unknown";
    }
    if (detailEl) {
      detailEl.textContent = "Check error: " + (err && err.message ? err.message : String(err));
    }
    return null;
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

async function scanAllLinks() {
  if (isScanningAll) return;
  const q = searchEl.value.trim().toLowerCase();
  const targets = q
    ? allLinks.filter((url) => url.toLowerCase().includes(q))
    : allLinks;

  if (targets.length === 0) return;

  isScanningAll = true;
  scanAllBtn.disabled = true;
  const origLabel = scanAllBtn.textContent;

  const concurrency = 4;
  let index = 0;
  let completed = 0;

  async function workerSlot() {
    while (index < targets.length) {
      const currentIdx = index++;
      const url = targets[currentIdx];
      scanAllBtn.textContent = `Scanning (${completed}/${targets.length})...`;
      await checkSingleLink(url);
      completed++;
      scanAllBtn.textContent = `Scanning (${completed}/${targets.length})...`;
    }
  }

  const runners = Array.from({ length: Math.min(concurrency, targets.length) }, () => workerSlot());
  await Promise.all(runners);

  scanAllBtn.textContent = origLabel;
  scanAllBtn.disabled = false;
  isScanningAll = false;
}

scanAllBtn.addEventListener("click", () => {
  scanAllLinks();
});

function renderLinks(filterText) {
  const q = filterText.trim().toLowerCase();
  const filtered = q
    ? allLinks.filter((url) => url.toLowerCase().includes(q))
    : allLinks;

  listEl.textContent = "";
  const frag = document.createDocumentFragment();

  for (const url of filtered) {
    const safeId = encodeURIComponent(url);
    const li = document.createElement("li");

    const row = document.createElement("div");
    row.className = "link-row";

    const a = document.createElement("a");
    a.className = "link-url";
    a.href = url;
    a.textContent = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";

    const actions = document.createElement("div");
    actions.className = "link-actions";

    const badge = document.createElement("span");
    badge.className = "badge";
    badge.setAttribute("data-badge-for", safeId);
    badge.textContent = "Unchecked";

    const checkBtn = document.createElement("button");
    checkBtn.type = "button";
    checkBtn.textContent = "Check Link";
    checkBtn.addEventListener("click", () => checkSingleLink(url, checkBtn));

    actions.appendChild(badge);
    actions.appendChild(checkBtn);

    row.appendChild(a);
    row.appendChild(actions);

    const detail = document.createElement("div");
    detail.className = "check-detail";
    detail.setAttribute("data-detail-for", safeId);

    li.appendChild(row);
    li.appendChild(detail);
    frag.appendChild(li);

    const cached = checkResultsCache.get(url);
    if (cached) {
      applyResultToRow(url, cached.data, selectedFilter || "all");
    }
  }

  listEl.appendChild(frag);
  statusEl.textContent = filtered.length + " of " + allLinks.length + " links";
}

searchEl.addEventListener("input", () => {
  renderLinks(searchEl.value);
});

function loadViaXHR(url) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url, true);
    xhr.onload = () => {
      if ((xhr.status >= 200 && xhr.status < 300) || (xhr.status === 0 && xhr.responseText)) {
        resolve(xhr.responseText);
      } else {
        reject(new Error("XHR " + xhr.status));
      }
    };
    xhr.onerror = () => reject(new Error("XHR network error"));
    xhr.send();
  });
}

async function loadLinks() {
  const txtUrl = new URL("links.txt", window.location.href);
  txtUrl.searchParams.set("t", Date.now().toString());

  try {
    const res = await fetch(txtUrl.toString(), { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const text = await res.text();
    allLinks = parseLinksText(text);
    renderLinks(searchEl.value);
    return;
  } catch (_) {
    // Fallback to XHR
  }

  try {
    const text = await loadViaXHR(txtUrl.toString());
    allLinks = parseLinksText(text);
    renderLinks(searchEl.value);
    return;
  } catch (_) {
    const isFile = window.location.protocol === "file:";
    statusEl.textContent = isFile
      ? "Browser blocked reading links.txt on file:// — open via a local server or GitHub Pages."
      : "Could not load links.txt — make sure links.txt is in the same folder as this HTML file.";
  }
}

initSchoolFilterOverlay();
loadLinks();
