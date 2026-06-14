// LookOutPal, popup (pure renderer).
//
// The radar (who's struggling, the "why" facts, the Ok/Fine/Poor read) is all
// computed server-side now (decide.py /radar). This file only: (1) keeps the
// settings form in chrome.storage so the content script can read it, and
// (2) draws whatever /radar hands back.

const DEFAULT_SETTINGS = { relayUrl: "http://localhost:8787", enabled: true };
let relayUrl = DEFAULT_SETTINGS.relayUrl;
let poll = null;

// A small flag icon (cloth filled with currentColor) shown per friend instead of
// a worded mood pill. The worded label rides along as a hover title.
const FLAG_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true">' +
  '<path class="pole" d="M7 2.5V21.5"/>' +
  '<path class="cloth" d="M8 3.5h11l-2.7 4 2.7 4H8z"/></svg>';
const STATUS_LABEL = { urgent: "Check in now", low: "Low", mixed: "Mixed", ok: "Ok" };
function flagIcon(level) {
  const lbl = STATUS_LABEL[level] || level;
  return `<span class="pmood pmood-${level}" title="${lbl}">${FLAG_SVG}</span>`;
}

async function load() {
  const { settings } = await chrome.storage.local.get({ settings: DEFAULT_SETTINGS });
  relayUrl = settings.relayUrl || DEFAULT_SETTINGS.relayUrl;

  document.getElementById("enabled").checked = settings.enabled;
  document.getElementById("relayUrl").value = settings.relayUrl;
  document.getElementById("mutualsOnly").checked = !!settings.mutualsOnly;
  document.getElementById("mutuals").value = (settings.mutuals || []).join("\n");
  document.getElementById("mutualsBox").style.display = settings.mutualsOnly ? "block" : "none";

  await refreshFriends();
}

// Pull the display-ready radar from the relay and draw it. No computation here.
async function refreshFriends() {
  const list = document.getElementById("friends");
  let rows;
  try {
    const res = await fetch(`${relayUrl}/radar`);
    if (!res.ok) throw new Error(res.status);
    ({ friends: rows } = await res.json());
  } catch {
    list.innerHTML =
      '<div class="empty">Can\'t reach the relay. Is uvicorn running on ' +
      `${relayUrl}?</div>`;
    return;
  }

  list.innerHTML = "";
  if (!rows || rows.length === 0) {
    list.innerHTML =
      '<div class="empty">No one yet, scroll a feed and LookOutPal will start paying attention.</div>';
    return;
  }

  for (const r of rows) {
    const wrap = document.createElement("div");
    wrap.className = "friend-wrap";

    const row = document.createElement("div");
    row.className = "friend";
    row.innerHTML = `
      <span class="caret">▸</span>
      <span class="friend-name"></span>
      <span class="friend-meta">${r.post_count} posts</span>
      ${flagIcon(r.level)}
    `;
    row.querySelector(".friend-name").textContent = r.author;

    const detail = document.createElement("div");
    detail.className = "friend-detail";
    detail.hidden = true;
    detail.innerHTML = `
      <div class="detail-meaning"><b>${r.label}</b>, ${r.meaning}</div>
      <ul class="detail-facts">${r.facts.map((x) => `<li>${escapeHtml(x)}</li>`).join("")}</ul>
      <div class="detail-note">Sarcastic posts are excluded so a friend who jokes darkly doesn't read as struggling.</div>
    `;

    row.addEventListener("click", () => {
      detail.hidden = !detail.hidden;
      row.querySelector(".caret").textContent = detail.hidden ? "▸" : "▾";
    });

    wrap.append(row, detail);
    list.appendChild(wrap);
  }
}

function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

async function saveSettings() {
  const mutuals = document
    .getElementById("mutuals")
    .value.split(/[\n,\s]+/)
    .map((s) => s.trim().replace(/^@/, "").toLowerCase())
    .filter(Boolean);
  const mutualsOnly = document.getElementById("mutualsOnly").checked;
  const settings = {
    enabled: document.getElementById("enabled").checked,
    relayUrl: document.getElementById("relayUrl").value.trim() || DEFAULT_SETTINGS.relayUrl,
    mutualsOnly,
    mutuals,
  };
  await chrome.storage.local.set({ settings });
  relayUrl = settings.relayUrl;
  document.getElementById("mutualsBox").style.display = mutualsOnly ? "block" : "none";
}

document.getElementById("enabled").addEventListener("change", saveSettings);
document.getElementById("relayUrl").addEventListener("change", saveSettings);
document.getElementById("mutualsOnly").addEventListener("change", saveSettings);
document.getElementById("mutuals").addEventListener("change", saveSettings);

document.getElementById("wipe").addEventListener("click", async () => {
  try {
    await fetch(`${relayUrl}/wipe`, { method: "POST" });
  } catch {
    /* relay down, nothing to wipe */
  }
  await refreshFriends();
});

// State lives on the relay now (no chrome.storage.onChanged to listen for), so
// poll the radar while the popup is open to show new analyses as they land.
poll = setInterval(refreshFriends, 4000);
window.addEventListener("unload", () => clearInterval(poll));

load();
