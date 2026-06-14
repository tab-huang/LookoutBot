// LookOutPal, background service worker (thin network proxy).
//
// All the thinking moved to the relay (decide.py): per-friend memory, dedup,
// flag bucketing, nudge rules + cooldowns, status, and the radar explanation.
// This worker now does ONE job: relay messages between the page/popup and the
// local server. It has to exist because only the service worker (and extension
// pages) can reach http://localhost from the instagram.com origin, a content
// script can't, the page's CSP blocks it.
//
// The only thing kept client-side is the privacy gate: the `enabled` toggle and
// the mutuals filter (applied while scraping in content.js), so disabled state
// short-circuits here and non-friends are never transmitted at all.

const DEFAULT_SETTINGS = { relayUrl: "http://localhost:8787", enabled: true };

async function getSettings() {
  const { settings } = await chrome.storage.local.get({ settings: DEFAULT_SETTINGS });
  return { ...DEFAULT_SETTINGS, ...settings };
}

// One JSON call to the relay, with a generous timeout (free models are slow).
async function relay(path, { method = "GET", body } = {}) {
  const { relayUrl } = await getSettings();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 280000);
  let res;
  try {
    res = await fetch(`${relayUrl}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    if (e.name === "AbortError") throw new Error("relay timed out (model too slow) after 280s");
    throw new Error(`can't reach relay at ${relayUrl}, is uvicorn running?`);
  }
  clearTimeout(timer);
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`relay ${res.status}: ${detail.slice(0, 160)}`);
  }
  return res.json();
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "analyze") {
    proxyAnalyze(msg.posts)
      .then(sendResponse)
      .catch((e) =>
        sendResponse({ error: String(e && e.message ? e.message : e), nudges: [], flags: [], friendStatus: {} })
      );
    return true; // async
  }
  if (msg.type === "draft") {
    relay("/draft", {
      method: "POST",
      body: {
        author: msg.nudge.author,
        nudge_type: msg.nudge.type,
        evidence: msg.nudge.evidence,
        caption: msg.nudge.caption || "",
        mean_comments: msg.nudge.meanComments || [],
      },
    })
      .then(sendResponse)
      .catch(() => sendResponse(null));
    return true;
  }
  if (msg.type === "feedback") {
    relay("/feedback", { method: "POST", body: { author: msg.author } })
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === "status") {
    relay(`/friend/${encodeURIComponent(msg.author)}`)
      .then((r) => sendResponse({ status: r.status }))
      .catch(() => sendResponse({ status: null }));
    return true;
  }
  if (msg.type === "cheer") {
    // The on-post bot button: send one post, get back 3 supportive reply ideas.
    relay("/cheer", { method: "POST", body: msg.post })
      .then((r) => sendResponse({ suggestions: (r && r.suggestions) || [] }))
      .catch((e) => sendResponse({ error: String(e && e.message ? e.message : e) }));
    return true;
  }
  if (msg.type === "radar") {
    // The in-page LookOutPal reads the same radar the popup does. Content
    // scripts can't hit localhost themselves, so we proxy it here.
    relay("/radar")
      .then((r) => sendResponse({ friends: r.friends || [] }))
      .catch((e) => sendResponse({ error: String(e && e.message ? e.message : e) }));
    return true;
  }
});

// Forward a scraped batch to the relay; pass its decisions straight back to the
// page. The page expects camelCase `friendStatus`; the relay sends snake_case.
async function proxyAnalyze(posts) {
  const { enabled } = await getSettings();
  if (!enabled || !posts || posts.length === 0) {
    return { nudges: [], flags: [], friendStatus: {} };
  }
  const r = await relay("/analyze", { method: "POST", body: { posts } });
  return { flags: r.flags || [], nudges: r.nudges || [], friendStatus: r.friend_status || {} };
}
