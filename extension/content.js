// LookOutPal, content script
// Reads posts from the feed DOM as you scroll (Instagram web, or the local demo
// feed), batches them to the background worker for analysis, and renders nudges.
// Golden rule: everything here surfaces information to YOU only.

(() => {
  const seenPosts = new Set();
  const seenStories = new Set(); // story media URLs already captured
  const postElements = new Map(); // post id -> { el, author }
  const flagsById = new Map(); // post id -> flag (so flags survive feed virtualization)
  const analysisLog = new Map(); // post id -> last analysis record, for the in-panel Log
                                 // (the only place story/DM reads are visible, since those
                                 //  flags usually can't be pinned anywhere on the page)
  let dmLastPartner = null;     // handle of the DM thread currently open
  let dmSentSig = null;         // signature of the conversation we last analyzed
  let dmPendingSig = null;      // signature currently scheduled to analyze (debounce guard)
  let dmSendTimer = null;       // debounce before analyzing the chat as one
  let dmSentImages = new Set(); // shared reels already sent to vision (don't re-send)
  let lastFriendStatus = {}; // author -> status (so name badges survive too)
  let queue = [];
  let flushTimer = null;

  // Batching policy: chain up to FLUSH_MAX items into one analyze call, and wait
  // up to FLUSH_DEBOUNCE for more to accumulate before sending (fewer, fuller
  // calls instead of lots of tiny ones).
  const FLUSH_MAX = 20;
  const FLUSH_DEBOUNCE = 2000;
  let lastPath = null;

  // Settings (kept in sync with the popup). mutuals = lowercased usernames.
  let settings = { mutualsOnly: false, mutuals: [] };
  chrome.storage.local.get({ settings: {} }, (d) => {
    settings = { mutualsOnly: false, mutuals: [], ...(d.settings || {}) };
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.settings) {
      settings = { mutualsOnly: false, mutuals: [], ...(changes.settings.newValue || {}) };
    }
  });

  // ---------------------------------------------------------------------------
  // Activity stats. These used to live in a floating debug HUD; they now render
  // inside the LookOutPal panel (see the .headsup-bot-stats block), so the page
  // stays clean until you open the bot.
  // ---------------------------------------------------------------------------
  const stats = { seen: 0, sent: 0, batches: 0, stories: 0, dms: 0, last: "idle" };
  function updateHud() {
    const box = document.querySelector(".headsup-bot-stats");
    if (!box) return; // panel not built yet (or removed) — nothing to draw into
    box.innerHTML =
      `<div class="headsup-bot-stat"><span>posts seen</span><b>${stats.seen}</b></div>` +
      `<div class="headsup-bot-stat"><span>stories captured</span><b>${stats.stories}</b></div>` +
      `<div class="headsup-bot-stat"><span>messages read</span><b>${stats.dms}</b></div>` +
      `<div class="headsup-bot-stat"><span>batches sent</span><b>${stats.batches}</b></div>` +
      `<div class="headsup-bot-stat"><span>analyzed</span><b>${stats.sent}</b></div>` +
      `<div class="headsup-bot-laststat">${stats.last}</div>`;
  }
  function log(...args) {
    console.log("[LookOutPal]", ...args);
  }
  function commentsDebugEnabled() {
    try {
      return window.__LOOKOUTPAL_DEBUG_COMMENTS === true || localStorage.getItem("lookoutpal_debug_comments") === "1";
    } catch {
      return window.__LOOKOUTPAL_DEBUG_COMMENTS === true;
    }
  }
  function logCommentsDebug(payload) {
    if (!commentsDebugEnabled()) return;
    const name = payload && payload.author ? payload.author : "unknown";
    const count = payload && Number.isFinite(payload.commentsCount) ? payload.commentsCount : 0;
    const method = payload && payload.methodUsed ? payload.methodUsed : "none";
    const sample =
      payload && payload.commentsSample && payload.commentsSample[0]
        ? typeof payload.commentsSample[0] === "string"
          ? payload.commentsSample[0]
          : payload.commentsSample[0].text || ""
        : "";
    const stats = payload && payload.methodStats ? payload.methodStats : {};
    const detail = `anchors=${stats.totalUserAnchors || 0},ig=${stats.igClass || 0},li=${stats.liRows || 0},ancestor=${stats.ancestorRows || 0},leaf=${stats.leafPairs || 0},count=${stats.countFallback || 0},media=${stats.media || 0},caption=${payload && payload.captionSample ? 1 : 0}`;
    log(`debug-comment - ${name} - ${count} - ${method} - ${sample} - ${detail}`);
  }

  // ---------------------------------------------------------------------------
  // Post extraction
  // ---------------------------------------------------------------------------

  // Demo feed: posts carry explicit data attributes so the demo never breaks.
  function extractDemo(article) {
    const id = article.dataset.fwId;
    if (!id) return null;
    const captionEl = article.querySelector("[data-fw-caption]");
    const comments = [...article.querySelectorAll("[data-fw-comment]")].map((el) => ({
      user: el.dataset.fwUser || "unknown",
      text: el.textContent.trim(),
    }));
    return {
      id,
      author: article.dataset.fwAuthor,
      caption: captionEl ? captionEl.textContent.trim() : "",
      comments,
      ts: Number(article.dataset.fwTs) || Date.now(),
    };
  }

  // Real Instagram: best-effort heuristics. IG's class names are obfuscated and
  // change constantly, so we lean on the most stable anchors: <article>,
  // profile links (href="/username/"), and time[datetime]. We do NOT require a
  // <header> wrapper, Instagram has moved the username link around over time.
  let lastFail = "";
  const RESERVED_HANDLES = new Set([
    "explore", "reels", "direct", "accounts", "stories", "p", "about",
    "privacy", "terms", "legal", "developer", "directory", "your_activity",
  ]);
  const PROFILE_RE = /^\/([A-Za-z0-9._]{1,30})\/?$/;
  const UI_NOISE_RE =
    /^(like|reply|replies|see translation|more|see more|·|liked by|view all|comments?|follow|following|verified|original audio|suggested for you|suggested post|edited|\d+[smhdw]|\d+ (likes?|comments?|views?)|\d+)$/i;
  function reEscape(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  function hrefPath(href) {
    if (!href) return "";
    if (href.startsWith("/")) return href;
    try {
      return new URL(href, location.origin).pathname || "";
    } catch {
      return "";
    }
  }
  function parseCountToken(raw) {
    const t = (raw || "").trim().toLowerCase().replace(/\s+/g, "");
    if (!t) return null;
    const m = t.match(/^(\d+(?:[.,]\d+)?)([km])?$/i);
    if (!m) return null;
    const base = Number((m[1] || "").replace(",", "."));
    if (!Number.isFinite(base)) return null;
    const unit = (m[2] || "").toLowerCase();
    const scaled = unit === "k" ? base * 1000 : unit === "m" ? base * 1000000 : base;
    return Math.round(scaled);
  }
  function normalizeHandle(s) {
    return (s || "").replace(/^@/, "").trim().toLowerCase();
  }
  function handleFromHref(href) {
    const m = hrefPath(href).match(PROFILE_RE);
    return m ? m[1] : null;
  }
  function parseVisibleCommentCount(article) {
    let max = 0;
    const seen = new Set();
    const take = (text) => {
      const t = (text || "").replace(/\u00A0/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
      if (!t || seen.has(t)) return;
      seen.add(t);
      const patterns = [
        /view all\s+([\d.,kKmM]+)\s+comments?/i,
        /all\s+([\d.,kKmM]+)\s+comments?/i,
        /([\d.,kKmM]+)\s+comments?/i,
      ];
      for (const re of patterns) {
        const m = t.match(re);
        if (!m) continue;
        const n = parseCountToken((m[1] || "").replace(/[\s]/g, ""));
        if (Number.isFinite(n) && n > max) max = n;
      }
    };
    take(article.textContent || "");
    for (const el of article.querySelectorAll("a, button, span, div")) {
      take(el.getAttribute("aria-label") || "");
      take(el.getAttribute("title") || "");
      take(el.textContent || "");
    }
    return max;
  }
  function articleShortcode(article) {
    for (const a of article.querySelectorAll("a[href]")) {
      const path = hrefPath(a.getAttribute("href") || "");
      const m = path.match(/^\/(?:p|reel|reels)\/([A-Za-z0-9_-]+)/);
      if (m) return m[1];
    }
    return null;
  }
  function cleanVisibleText(text) {
    return (text || "").replace(/\u00A0/g, " ").replace(/\s+/g, " ").trim();
  }
  function leafTexts(root) {
    return [...root.querySelectorAll("span, a, div")]
      .filter((el) => el.children.length === 0)
      .map((el) => cleanVisibleText(el.textContent || el.getAttribute("aria-label") || ""))
      .filter(Boolean);
  }
  function commentCountScopes(article, author) {
    const scopes = [article];
    const shortcode = articleShortcode(article);
    if (shortcode) {
      for (const a of document.querySelectorAll("a[href]")) {
        const path = hrefPath(a.getAttribute("href") || "");
        if (!path.includes(`/${shortcode}`)) continue;
        let el = a;
        for (let i = 0; i < 6 && el && el !== document.body; i++) {
          scopes.push(el);
          el = el.parentElement;
        }
      }
    }
    const handle = normalizeHandle(author);
    for (const a of document.querySelectorAll("a[href]")) {
      if (normalizeHandle(handleFromHref(a.getAttribute("href") || "")) !== handle) continue;
      let el = a;
      for (let i = 0; i < 5 && el && el !== document.body; i++) {
        scopes.push(el);
        el = el.parentElement;
      }
    }
    return [...new Set(scopes)].filter(Boolean);
  }
  function parseScopedCommentCount(article, author) {
    let best = 0;
    for (const scope of commentCountScopes(article, author)) {
      const count = parseVisibleCommentCount(scope);
      if (count > best) best = count;
    }
    return best;
  }

  // Instagram injects ads ("Sponsored") and algorithmic posts from accounts you
  // don't follow ("Suggested for you"). Skip them, they aren't your friends.
  function isAdOrSuggested(article) {
    for (const el of article.querySelectorAll("span, a")) {
      if (el.children.length) continue;
      const t = el.textContent.trim();
      if (t === "Sponsored" || t === "Suggested for you" || t === "Suggested post") {
        return true;
      }
    }
    return false;
  }

  function focusedCommentRoot(article) {
    const dialog = document.querySelector('div[role="dialog"]');
    if (dialog && (dialog.contains(article) || article.contains(dialog) || permalinkId())) return dialog;
    if (permalinkId()) return document.body || article;
    return article;
  }

  function extractInstagram(article) {
    if (isAdOrSuggested(article)) {
      lastFail = "skipped ad / suggested post";
      return null;
    }

    // 1. Author: first profile-style link anywhere in the article.
    let author = null;
    for (const a of article.querySelectorAll("a[href]")) {
      const handle = handleFromHref(a.getAttribute("href") || "");
      if (handle && !RESERVED_HANDLES.has(handle.toLowerCase())) {
        author = handle;
        if (a.textContent.trim()) break;
      }
    }
    if (!author) {
      lastFail = "no profile link in article";
      return null;
    }

    if (settings.mutualsOnly && !settings.mutuals.includes(author.toLowerCase())) {
      lastFail = `@${author} not in your friends list`;
      return null;
    }

    const timeEl = article.querySelector("time[datetime]");
    const ts = timeEl ? Date.parse(timeEl.getAttribute("datetime")) : Date.now();

    const comments = [];
    const seenComment = new Set();
    const COMMENT_UI_RE = /(liked by|original audio|audio is muted|tags|suggested for you|follow|view all|likes?\b|comments?\b)/i;
    const focusedPost = !!article.closest('[role="dialog"]') || !!permalinkId();
    let methodUsed = focusedPost ? "none" : "feed-skip";
    const methodStats = { igClass: 0, liRows: 0, ancestorRows: 0, leafPairs: 0, countFallback: 0, totalUserAnchors: 0, media: 0 };
    const addComment = (user, text) => {
      const clean = (text || "").replace(/\s+/g, " ").trim();
      if (!clean || UI_NOISE_RE.test(clean) || COMMENT_UI_RE.test(clean)) return;
      const key = `${user}\n${clean}`;
      if (seenComment.has(key)) return;
      seenComment.add(key);
      comments.push({ user, text: clean });
    };

    const userAnchors = focusedPost
      ? [...focusedCommentRoot(article).querySelectorAll('a[href]')].filter((a) => {
          const href = a.getAttribute("href") || "";
          const path = hrefPath(href);
          const user = handleFromHref(href);
          if (!user) return false;
          if (user.toLowerCase() === author.toLowerCase()) return false;
          if (RESERVED_HANDLES.has(user.toLowerCase())) return false;
          if (/\/liked_by\//i.test(path)) return false;
          return true;
        })
      : [];
    const totalAnchors = focusedPost ? focusedCommentRoot(article).querySelectorAll('a[href]').length : 0;
    methodStats.totalUserAnchors = userAnchors.length;

    if (focusedPost) {
      const commentRoot = focusedCommentRoot(article);

      // Primary: current IG DOM structure — li._a9zj._a9zl contains each comment;
      // username is in the first profile link, text in span._ap3a._aaco._aacu._aacx._aad7._aade.
      for (const li of commentRoot.querySelectorAll('li._a9zj._a9zl')) {
        const userLink = li.querySelector('div._a9zr a[href^="/"], a[href^="/"]');
        const user = userLink ? (userLink.textContent || '').trim() : '';
        if (!user || RESERVED_HANDLES.has(user.toLowerCase())) continue;
        const span = li.querySelector('span._ap3a._aaco._aacu._aacx._aad7._aade');
        const text = span ? (span.textContent || '').trim() : '';
        if (!text) continue;
        const before = comments.length;
        addComment(user, text);
        if (comments.length > before) methodStats.igClass += 1;
        if (comments.length >= 8) break;
      }
      if (comments.length > 0) methodUsed = 'ig-class';

      // Fallback: older IG class names (._ac6x._ac6y spans).
      if (comments.length === 0) {
      for (const container of commentRoot.querySelectorAll('._ac6x._ac6y')) {
        const spans = container.querySelectorAll('span[dir="auto"]');
        const username = (spans[0]?.innerText || spans[0]?.textContent || "").trim();
        const commentText = (spans[2]?.innerText || spans[2]?.textContent || "").trim();
        if (!username || !commentText || commentText === "Reply") continue;
        const before = comments.length;
        addComment(username, commentText);
        if (comments.length > before) methodStats.igClass += 1;
        if (comments.length >= 8) break;
      }
      if (comments.length > 0) methodUsed = "ig-class";
      }

      if (comments.length === 0) {
        for (const a of userAnchors) {
          const user = handleFromHref(a.getAttribute("href") || "");
          if (!user) continue;
          const li = a.closest("li");
          if (!li) continue;
          const line = (li.textContent || "").replace(/\s+/g, " ").trim();
          if (!line || COMMENT_UI_RE.test(line)) continue;
          const text = line
            .replace(new RegExp(`^${reEscape(user)}\\s*`, "i"), "")
            .replace(/\s*·\s*\d+[smhdw]\s*$/i, "")
            .trim();
          const before = comments.length;
          addComment(user, text);
          if (comments.length > before) methodStats.liRows += 1;
          if (comments.length >= 8) break;
        }
        if (comments.length > 0) methodUsed = "li";
      }


    if (comments.length === 0) {
      for (const a of userAnchors) {
        const user = handleFromHref(a.getAttribute("href") || "");
        if (!user) continue;
        let row = a.parentElement;
        while (row && row !== article) {
          const line = (row.textContent || "").replace(/\s+/g, " ").trim();
          if (line.length >= 3 && line.length <= 260 && !COMMENT_UI_RE.test(line) && new RegExp(`^${reEscape(user)}(?:\\s|$)`, "i").test(line)) {
            const text = line
              .replace(new RegExp(`^${reEscape(user)}\\s*`, "i"), "")
              .replace(/\s*·\s*\d+[smhdw]\s*$/i, "")
              .trim();
            const before = comments.length;
            addComment(user, text);
            if (comments.length > before) methodStats.ancestorRows += 1;
            break;
          }
          row = row.parentElement;
        }
        if (comments.length >= 8) break;
      }
    }
    if (comments.length > 0 && methodUsed === "none") methodUsed = "ancestor";

    if (comments.length === 0) {
      const visibleCount = parseScopedCommentCount(commentRoot, author);
      methodStats.countFallback = visibleCount;
      for (let i = 0; i < visibleCount; i++) {
        comments.push({ user: "unknown", text: "" });
      }
      if (visibleCount > 0) methodUsed = "count-scoped";
    }

    if (comments.length === 0 && totalAnchors <= 2) {

      const hardCount = parseVisibleCommentCount(document.body || document.documentElement);
      if (hardCount > 0) {
        for (let i = 0; i < hardCount; i++) comments.push({ user: "unknown", text: "" });
        methodStats.countFallback = hardCount;
        methodUsed = "page-count";
      }
    }

    if (comments.length === 0) {
      const leaves = leafTexts(article);
      for (let i = 0; i < leaves.length - 2; i++) {
        const user = leaves[i];
        const text = leaves[i + 1];
        const meta = leaves[i + 2];
        if (!PROFILE_RE.test(`/${user}/`)) continue;
        if (user.toLowerCase() === author.toLowerCase()) continue;
        if (RESERVED_HANDLES.has(user.toLowerCase())) continue;
        if (!/^(reply|see translation|\d+[smhdw]|now)$/i.test(meta || "")) continue;
        if (!text || text.length < 2 || text.length > 260 || UI_NOISE_RE.test(text) || COMMENT_UI_RE.test(text)) continue;
        const before = comments.length;
        addComment(user, text);
        if (comments.length > before) methodStats.leafPairs += 1;
        if (comments.length >= 8) break;
      }
      if (comments.length > 0) methodUsed = "leaf-pairs-strict";
    }
    }

    const commentTexts = new Set(comments.map((c) => c.text).filter(Boolean));
    const texts = [

      ...new Set(
        [...article.querySelectorAll('h1, span[dir="auto"], span')]
          .map((el) => el.textContent.trim())
          .filter((t) => t.length > 1 && t !== author && !UI_NOISE_RE.test(t) && !commentTexts.has(t))
      ),
    ];
    const caption = texts.length ? texts.slice().sort((a, b) => b.length - a.length)[0] : "";

    const media = pickMedia(article);
    if (focusedPost && comments.length === 0 && media.url) {
      methodStats.media = 1;
      comments.push({ user: "unknown", text: "" });
      methodUsed = "media-only";
    }
    if (focusedPost && comments.length === 0 && caption) {
      methodUsed = "caption-only";
    }
    const inDialog = !!article.closest('[role="dialog"]');
    const onlyPost = !!permalinkId();
    const shortcode = inDialog || onlyPost ? permalinkId() : null;
    const fallbackShortcode = articleShortcode(article);
    const fallbackVisibleCount = comments.length === 0 ? parseVisibleCommentCount(article) : 0;
    const id = shortcode
      ? `${author}:${shortcode}`
      : fallbackShortcode
      ? `${author}:${fallbackShortcode}`
      : `${author}:${timeEl ? timeEl.getAttribute("datetime") : caption.slice(0, 40)}`;
    if (focusedPost && !caption && comments.length === 0) {
      if (fallbackVisibleCount > 0) {
        for (let i = 0; i < fallbackVisibleCount; i++) comments.push({ user: "unknown", text: "" });
        methodUsed = methodUsed === "none" ? "count-post" : methodUsed;
        methodStats.countFallback = Math.max(methodStats.countFallback, fallbackVisibleCount);
      } else {
        lastFail = `found author "${author}" but no caption/comments/media`;
        return null;
      }
    }
    logCommentsDebug({
      id,
      url: location.href,
      author,
      methodUsed,
      methodStats,
      totalAnchors,
      commentsCount: comments.length,
      commentsSample: comments.slice(0, 5),
      captionSample: caption.slice(0, 120),
    });
    return { id, author, caption, comments, ts, image: media.url, media: media.kind };
  }

  // Find the post's main visual: a video's poster frame, or the largest content
  // image (skipping the small avatar/profile thumbnails). We only read the URL, // the image itself is fetched by the model provider, never by us, so there's
  // no CORS issue and no image bytes touch your machine.
  function pickMedia(article) {
    const video = article.querySelector("video[poster]");
    if (video && video.getAttribute("poster")) {
      return { url: video.getAttribute("poster"), kind: "video" };
    }
    let best = null;
    let bestArea = 0;
    for (const img of article.querySelectorAll("img[src]")) {
      const src = img.getAttribute("src") || "";
      if (!/^https?:/.test(src)) continue;
      // Skip obvious avatars/profile pics (small square crops).
      if (/s150x150|s320x320|profile_pic|150x150/i.test(src)) continue;
      const w = img.naturalWidth || parseInt(img.getAttribute("width"), 10) || 0;
      const h = img.naturalHeight || parseInt(img.getAttribute("height"), 10) || 0;
      const area = w * h || (/(scontent|cdninstagram|fbcdn)/.test(src) ? 1 : 0);
      if (area > bestArea) {
        bestArea = area;
        best = src;
      }
    }
    return best ? { url: best, kind: "photo" } : { url: null, kind: "none" };
  }

  function extractPost(article) {
    return article.hasAttribute("data-fw-id")
      ? extractDemo(article)
      : extractInstagram(article);
  }

  // Single-post views: /p/<code>/, /reel/<code>/ (and the click-through modal).
  function permalinkId() {
    const m = location.pathname.match(/^\/(?:p|reel|reels)\/([A-Za-z0-9_-]+)/);
    return m ? m[1] : null;
  }

  // The containers to scan for posts. Normally <article> elements, but a
  // clicked-into post opens in a role="dialog" modal that often has NO <article>
  // inside, which is why permalink posts were being skipped. Include that dialog
  // too, unless it already overlaps an <article> we're counting (avoid dupes).
  function postContainers() {
    const set = new Set(document.querySelectorAll("article"));
    const dialog = document.querySelector('div[role="dialog"]');
    if (dialog && ![...set].some((a) => dialog.contains(a) || a.contains(dialog))) {
      set.add(dialog);
    }
    return [...set];
  }

  const NEXT_SEL = 'button[aria-label="Next"], [aria-label="Next"][role="button"]';
  const PREV_SEL =
    'button[aria-label="Go back"], button[aria-label="Previous"], [aria-label="Go back"][role="button"]';

  function isCarousel(container) {
    return !!(container.querySelector(NEXT_SEL) || container.querySelector(PREV_SEL));
  }

  // The slide you're CURRENTLY looking at in a carousel: the sizable image whose
  // horizontal center sits nearest the container's center (carousels slide
  // sideways, so off-screen neighbors sit far left/right). We never click
  // anything, you decide which slides to view; we just notice the ones you do.
  function pickCarouselSlide(container) {
    const idx = currentImgIndex();
    const rect = container.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cands = [];
    const video = container.querySelector("video[poster]");
    if (video && video.getAttribute("poster")) cands.push({ url: video.getAttribute("poster"), el: video });
    for (const img of container.querySelectorAll("img[src]")) {
      const src = img.getAttribute("src") || "";
      if (!/^https?:/.test(src)) continue;
      if (/s150x150|s320x320|profile_pic|150x150/i.test(src)) continue; // avatars
      cands.push({ url: src, el: img });
    }
    let best = null;
    let bestDist = Infinity;
    for (const c of cands) {
      const r = c.el.getBoundingClientRect();
      if (r.width < 120 || r.height < 120) continue;
      // Skip slides that are entirely off-screen (prev/next carousel neighbors).
      // On /p/ pages the article spans the full layout so neighboring slides sit
      // far to the left/right of the viewport — filtering them out ensures we
      // always pick the slide you're actually looking at.
      if (r.right <= 0 || r.left >= window.innerWidth || r.bottom <= 0 || r.top >= window.innerHeight) continue;
      const d = Math.abs(r.left + r.width / 2 - cx);
      if (d < bestDist) {
        bestDist = d;
        best = c.url;
      }
    }
    if (!best) return null;
    return idx == null ? best : `${best}#img_index=${idx}`;
  }

  // Per-carousel state, keyed by post id and kept across virtualization so that
  // leaving a post and coming back only sends the NEW slides you scroll to.
  //   sent    = slide URLs already sent to the AI
  //   pending = slide URLs you've viewed but not yet sent (debounced)
  const carousel = new Map(); // post id -> { post, sent:Set, pending:Set, timer }

  function registerSlide(container, post, debounceMs) {
    const url = pickCarouselSlide(container);
    if (!url) return;
    let st = carousel.get(post.id);
    if (!st) {
      st = { post, sent: new Set(), pending: new Set(), timer: null };
      carousel.set(post.id, st);
    }
    st.post = post; // refresh element/caption
    if (st.sent.has(url) || st.pending.has(url)) return; // already have this slide
    st.pending.add(url);
    // Short debounce so a burst of fast swipes batches into one send.
    clearTimeout(st.timer);
    st.timer = setTimeout(() => flushCarousel(post.id), debounceMs);
  }

  // Send only the slides newly viewed since last time, analyzed as the SAME
  // post (the relay merges them into that post's read, keeping the most
  // concerning slide).
  function flushCarousel(id) {
    const st = carousel.get(id);
    if (!st || st.pending.size === 0) return;
    const newSlides = [...st.pending];
    const sendSlides = newSlides.map((u) => u.replace(/#img_index=\d+$/, ""));
    st.pending.clear();
    newSlides.forEach((u) => st.sent.add(u));
    queue.push({
      id,
      author: st.post.author,
      caption: st.post.caption || "",
      comments: st.post.comments || [],
      ts: st.post.ts || Date.now(),
      image: sendSlides[0],
      images: sendSlides,
      media: "carousel",
    });
    stats.seen++;
    stats.last = `sent ${newSlides.length} new slide(s) of @${st.post.author}'s carousel`;
    updateHud();
    log("carousel slides →", id, newSlides.length, "new,", st.sent.size, "total viewed");
    if (queue.length >= FLUSH_MAX) flush();
    else if (queue.length > 0 && !flushTimer) flushTimer = setTimeout(flush, FLUSH_DEBOUNCE);
  }

  // ---------------------------------------------------------------------------
  // Scanning + batching
  // ---------------------------------------------------------------------------

  function scan() {
    checkProfilePage();
    scanStory();
    scanDMs();
    const articles = postContainers();
    for (const article of articles) {
      let post;
      try {
        post = extractPost(article);
      } catch {
        continue;
      }
      if (!post) continue;
      postElements.set(post.id, { el: article, author: post.author });

      // Carousel: don't queue it as a one-shot. Track which slide you're viewing
      // and send slides as you scroll to them (see registerSlide). Stays out of
      // seenPosts so we keep watching for slides you swipe to later. In the feed
      // there's no img_index in the URL, so we fall back to the centered-image
      // detection here with a slightly longer settle.
      if (isCarousel(article) && !permalinkId()) {
        registerSlide(article, post, 1000);
        continue;
      }

      if (seenPosts.has(post.id)) continue;
      seenPosts.add(post.id);
      queue.push(post);
      stats.seen++;
      log("extracted post:", post.author, JSON.stringify(post.caption).slice(0, 60));
    }
    // Re-apply known flags + badges. The feed virtualizes (removes off-screen
    // posts), so a flag from a slow analysis often has no element to attach to
    // when it first arrives, re-applying on each scan makes it appear as soon
    // as the post is back on screen.
    reapplyFlags();
    applyFriendBadges(lastFriendStatus);

    const artCount = articles.length;
    stats.last =
      stats.seen === 0 && artCount > 0
        ? `${artCount} container(s), none parsed: ${lastFail}`
        : `${artCount} post container(s) on page`;
    updateHud();
    // Small batches so each (slow, free-tier) model call returns sooner.
    if (queue.length >= FLUSH_MAX) flush();
    else if (queue.length > 0 && !flushTimer) flushTimer = setTimeout(flush, FLUSH_DEBOUNCE);
  }

  function flush() {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (queue.length === 0) return;
    const posts = queue.slice(0, FLUSH_MAX);
    queue = queue.slice(FLUSH_MAX);
    // Anything over the cap goes out in the next debounce window.
    if (queue.length > 0) flushTimer = setTimeout(flush, FLUSH_DEBOUNCE);
    stats.batches++;
    const withMedia = posts.filter((p) => p.image).length;
    stats.last = `sending ${posts.length} posts (${withMedia} with media)…`;
    updateHud();
    log("sending batch of", posts.length, "to background");
    chrome.runtime.sendMessage({ type: "analyze", posts }, (response) => {
      if (chrome.runtime.lastError) {
        stats.last = "ERR: " + chrome.runtime.lastError.message;
        updateHud();
        log("sendMessage error:", chrome.runtime.lastError.message);
        requeue(posts);
        return;
      }
      if (!response) {
        stats.last = "no response from background";
        updateHud();
        requeue(posts);
        return;
      }
      if (response.error) {
        stats.last = "ERR: " + response.error;
        updateHud();
        log("relay error:", response.error);
        requeue(posts);
        return;
      }
      stats.sent += posts.length;
      stats.last = `got ${(response.nudges || []).length} nudges, ${(response.flags || []).length} flags`;
      updateHud();
      log("response:", response);
      for (const flag of response.flags || []) {
        recordToLog(flag); // log EVERY read (posts, stories, DMs) so nothing is console-only
        if (flag.postId && flag.postId.startsWith("story:")) {
          applyStoryFlag(flag);
        } else {
          flagsById.set(flag.postId, flag); // cache so it survives virtualization
          applyFlagById(flag);
        }
      }
      renderLog();
      Object.assign(lastFriendStatus, response.friendStatus || {});
      applyFriendBadges(lastFriendStatus);
      // Still watching this friend's story? Refresh their live badge with the
      // status that just updated from this batch.
      if (currentStory && (response.friendStatus || {})[currentStory.author]) {
        showStoryBadge(currentStory.author);
      }
      for (const nudge of response.nudges || []) {
        if (nudge.type === "crisis") showCrisisOverlay(nudge);
        else showNudgeToast(nudge);
      }
    });
  }

  // A batch failed to analyze (relay down / timeout / model error). Un-mark its
  // posts so the next scan or poll can re-capture them instead of skipping them
  // forever (that was stories silently vanishing on a single flaky call).
  function requeue(batch) {
    for (const p of batch) {
      seenPosts.delete(p.id);
      seenStories.delete(p.id);
      if (p.id.startsWith("dm:")) { dmSentSig = null; dmPendingSig = null; dmSentImages = new Set(); } // let the chat re-analyze
    }
    log("requeued", batch.length, "post(s) after a failed batch");
  }

  // ---------------------------------------------------------------------------
  // On-page flags (per post) and name badges (per friend)
  // ---------------------------------------------------------------------------

  // A small flag ICON drawn as inline SVG so it can actually be red / yellow /
  // green. (Emoji can't be recolored, Unicode only has a red flag, which is
  // why all three looked red.) The level class sets the color; currentColor
  // fills the cloth.
  const FLAG_SVG =
    '<svg class="headsup-flag-svg" viewBox="0 0 24 24" aria-hidden="true">' +
    '<path class="headsup-flag-pole" d="M7 2.5V21.5"/>' +
    '<path class="headsup-flag-cloth" d="M8 3.5h11l-2.7 4 2.7 4H8z"/></svg>';

  // The LookOutPal logo, in two forms: the full badge (tabite) fills the big
  // corner "radar" launcher, and the compact face (icon) is used for the small
  // marks, the on-post reply button and the panel header, so they stay legible.
  const LAUNCHER_IMG = chrome.runtime.getURL("tabite.png");
  const ICON_IMG = chrome.runtime.getURL("icon.png");
  const CHEER_SVG = `<img class="headsup-bot-img" src="${ICON_IMG}" alt="LookOutPal">`;

  // User-facing flag labels (no happiness numbers). "Unrelated" is the calm green
  // bucket for posts that carry no emotional signal at all.
  const FLAG_LABEL = {
    crisis: "Poor",
    heavy: "Poor",
    watch: "Fine",
    good: "Ok",
    unrelated: "Unrelated",
  };
  // Fallback "why", only used in the rare case the model's reason is missing.
  const FLAG_COPY = {
    crisis: "Language here may signal serious distress, see the prompt.",
    heavy: "Reads genuinely low.",
    watch: "Middling, not clearly up or down.",
    good: "Reads alright.",
    unrelated: "No emotional signal here, just a regular post. Nothing to worry about.",
  };

  // Mood score is roughly -1 (low) .. +1 (good). Show it signed, 2 decimals, so
  // the flag carries the actual rating, not just the worded bucket.
  function fmtScore(score) {
    if (score == null || Number.isNaN(Number(score))) return "";
    const n = Number(score);
    return (n > 0 ? "+" : "") + n.toFixed(2);
  }

  // Build the flag marker: a colored flag icon. Hover shows the Ok/Fine/Poor
  // label WITH the numeric score, and WHY the AI rated it, the model's own
  // one-line reason.
  function buildFlagMarker(level, evidence, score) {
    const marker = document.createElement("div");
    marker.className = "headsup-flag";

    const glyph = document.createElement("span");
    glyph.className = `headsup-flag-glyph headsup-flag-${level}`;
    glyph.innerHTML = FLAG_SVG;
    marker.appendChild(glyph);

    const tip = document.createElement("div");
    tip.className = "headsup-flag-tip";
    const label = document.createElement("div");
    label.className = "headsup-flag-label";
    const s = fmtScore(score);
    label.textContent = (FLAG_LABEL[level] || FLAG_LABEL.watch) + (s ? ` · ${s}` : "");
    const why = document.createElement("div");
    why.className = "headsup-flag-why";
    why.textContent = evidence || FLAG_COPY[level] || FLAG_COPY.watch;
    tip.append(label, why);
    marker.appendChild(tip);
    return marker;
  }

  // ---------------------------------------------------------------------------
  // Analysis log: a running record of EVERY read the relay sends back, the only
  // place story and DM results are visible (those flags usually have nowhere to
  // pin on the page, so without this they were console-only).
  // ---------------------------------------------------------------------------
  function logType(postId) {
    if (postId && postId.startsWith("story:")) return "story";
    if (postId && postId.startsWith("dm:")) return "message";
    return "post";
  }

  function recordToLog(flag) {
    if (!flag || !flag.postId) return;
    const prev = analysisLog.get(flag.postId);
    analysisLog.set(flag.postId, {
      postId: flag.postId,
      author: flag.author || (prev && prev.author) || "unknown",
      level: flag.level,
      evidence: flag.evidence || (prev && prev.evidence) || "",
      mood: flag.mood,
      tone: flag.tone || (prev && prev.tone) || "",
      confidence: flag.confidence,
      type: logType(flag.postId),
      seenAt: Date.now(),
    });
  }

  function logRowHtml(e) {
    const label = FLAG_LABEL[e.level] || FLAG_LABEL.watch;
    const s = fmtScore(e.mood);
    const conf =
      e.confidence == null || Number.isNaN(Number(e.confidence))
        ? ""
        : `${Math.round(Number(e.confidence) * 100)}% conf`;
    const meta = [e.type, e.tone, conf].filter(Boolean).map(botEscape).join(" · ");
    return (
      `<div class="headsup-bot-logrow headsup-log-${botEscape(e.level)}">` +
      `<div class="headsup-bot-logtop">` +
      `<span class="headsup-bot-logauthor">${botEscape(e.author)}</span>` +
      `<span class="headsup-bot-logscore">${botEscape(label)}${s ? " · " + s : ""}</span>` +
      `</div>` +
      (meta ? `<div class="headsup-bot-logmeta">${meta}</div>` : "") +
      (e.evidence ? `<div class="headsup-bot-logwhy">${botEscape(e.evidence)}</div>` : "") +
      `</div>`
    );
  }

  function renderLog() {
    const box = document.querySelector(".headsup-bot-log");
    if (!box) return; // panel/section not built yet
    const rows = [...analysisLog.values()].sort((a, b) => b.seenAt - a.seenAt);
    if (rows.length === 0) {
      box.innerHTML =
        `<div class="headsup-bot-empty">Nothing read yet. Keep scrolling and every post, story, and message I check shows up here. 💛</div>`;
      return;
    }
    box.innerHTML = rows.slice(0, 60).map(logRowHtml).join("");
  }

  // Feed/profile posts: pin a small tools cluster (bot button + flag) to the
  // post. It sits in the header LEFT of Instagram's "..." menu so it no longer
  // covers those 3 dots.
  function applyPostFlag(flag) {
    const entry = postElements.get(flag.postId);
    if (!entry || !entry.el.isConnected) return;

    let tools = entry.el.querySelector(".headsup-posttools");
    const existing = tools && tools.querySelector(".headsup-flag");
    if (existing) {
      // Already flagged. If a newly-viewed carousel slide changed the read,
      // swap the flag; otherwise leave the cluster untouched.
      if (
        existing.dataset.level === flag.level &&
        existing.dataset.why === (flag.evidence || "") &&
        existing.dataset.score === String(flag.mood ?? "")
      ) {
        return;
      }
      existing.remove();
    }

    if (!tools) {
      tools = document.createElement("div");
      tools.className = "headsup-posttools";
      tools.appendChild(buildCheerButton(flag.postId));
      // On /p/ permalink pages the article spans the full viewport layout, so
      // absolute-positioning relative to it lands in the wrong place. Anchor to
      // the post <header> instead — it's compact and the same height as a feed
      // card header, so top/right offsets work the same way.
      const anchor = permalinkId()
        ? (entry.el.querySelector("header") || entry.el)
        : entry.el;
      if (getComputedStyle(anchor).position === "static") {
        anchor.style.position = "relative";
      }
      anchor.appendChild(tools);
    }

    const marker = buildFlagMarker(flag.level, flag.evidence, flag.mood);
    marker.dataset.level = flag.level;
    marker.dataset.why = flag.evidence || "";
    marker.dataset.score = String(flag.mood ?? "");
    tools.appendChild(marker); // flag sits to the right of the bot button
  }

  // The on-post bot button. Clicking it re-reads the post and asks the AI for 3
  // warm, encouraging reply options, surfaced to YOU to send (or not).
  function buildCheerButton(postId) {
    const btn = document.createElement("button");
    btn.className = "headsup-cheer";
    btn.title = "Get supportive reply ideas for this post";
    btn.innerHTML = `<span class="headsup-cheer-glyph">${CHEER_SVG}</span>`;
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openCheer(postId);
    });
    return btn;
  }

  // The on-post bot button ("generate comments"). Instead of its own little card,
  // it now opens the LookOutPal panel, drops into the "say something supportive"
  // composer with this friend prefilled, and runs the generation right there,
  // using the actual post (caption + image) so the replies fit what they posted.
  function openCheer(postId) {
    const entry = postElements.get(postId);
    if (!entry || !entry.el.isConnected) return;
    let post;
    try {
      post = extractPost(entry.el);
    } catch {
      post = null;
    }
    if (!post) post = { author: entry.author, caption: "", image: null, comments: [] };

    ensureBot();
    if (!bot.open) toggleBot(); // open the panel if it isn't already
    openSection("say"); // expand the composer, collapse the other sections
    const root = document.getElementById("headsup-bot");
    root.querySelector(".headsup-bot-sayfriend").value = "@" + post.author;
    root.querySelector(".headsup-bot-saynote").value = "";
    runPanelCheer(post); // generate using this post's caption + image
  }

  // Re-pin every cached flag to whatever elements are currently on screen.
  function reapplyFlags() {
    for (const flag of flagsById.values()) applyFlagById(flag);
  }

  // Route a cached flag to the right surface. DM messages don't get a per-message
  // flag, the whole chat carries ONE flag by the friend's name (see scanDMs),
  // so dm: ids are skipped here. (Story flags are handled separately.)
  function applyFlagById(flag) {
    if (flag.postId && flag.postId.startsWith("dm:")) return;
    applyPostFlag(flag);
  }

  // Stories: best-effort. The story usually advances before analysis returns, so
  // this only lands if you're still on that exact segment (e.g. holding/paused).
  function applyStoryFlag(flag) {
    if (!currentStory || flag.postId !== currentStory.id) return;
    document.getElementById("headsup-story-flag")?.remove();
    const marker = buildFlagMarker(flag.level, flag.evidence, flag.mood);
    marker.id = "headsup-story-flag";
    document.body.appendChild(marker);
  }

  const BADGE_COPY = {
    urgent: "❤️ check in now",
    low: "\u{1F9E1} trending low",
    mixed: "\u{1F49B} up & down lately",
  };

  function applyFriendBadges(friendStatus) {
    for (const { el } of postElements.values()) {
      const header = el.querySelector("header");
      if (!header) continue;
      header.querySelector(".headsup-namebadge")?.remove();
    }
  }

  // Instagram profile pages (instagram.com/<username>/): show the friend's
  // status badge right under their name. IG is a single-page app, so we watch
  // for path changes from the same MutationObserver-driven scan loop.
  const RESERVED_PATHS = ["explore", "reels", "direct", "accounts", "stories", "p"];

  function checkProfilePage() {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    document.getElementById("headsup-profile-badge")?.remove();

    if (!location.hostname.includes("instagram.com")) return;
    const match = location.pathname.match(/^\/([A-Za-z0-9._]{2,30})\/?$/);
    if (!match || RESERVED_PATHS.includes(match[1])) return;
    const username = match[1];

    chrome.runtime.sendMessage({ type: "status", author: username }, (response) => {
      if (chrome.runtime.lastError || !response || !response.status) return;
      const status = response.status;
      if (status.level === "ok") return;
      const target = document.querySelector("header h2, header h1, main header section");
      if (!target || document.getElementById("headsup-profile-badge")) return;
      const badge = document.createElement("div");
      badge.id = "headsup-profile-badge";
      badge.className = `headsup-namebadge headsup-${status.level}`;
      badge.textContent = `${BADGE_COPY[status.level]} · based on their last ${status.count} posts`;
      target.after(badge);
    });
  }

  // ---------------------------------------------------------------------------
  // Instagram Stories  (instagram.com/stories/<user>/<id>/)
  // Stories live OUTSIDE <article>, fill the screen, are mostly visual, and
  // auto-advance every few seconds. We can't pin a flag onto the story itself
  // (it's gone in seconds), so instead we grab each segment's author + image,
  // push it through the SAME vision pipeline as posts, and let it feed the
  // friend's trend + trigger nudges/badges that surface afterward (in the feed,
  // on their profile, in the popup). Dedupe is keyed on the media URL because
  // each segment has a unique CDN url and the path id isn't always present.
  // ---------------------------------------------------------------------------

  let currentStory = null; // { id, author, url } of the segment on screen now

  function storyAuthor() {
    if (!location.pathname.startsWith("/stories/")) return null;
    const m = location.pathname.match(/^\/stories\/([A-Za-z0-9._]{1,30})(?:\/|$)/);
    if (!m) return null;
    const a = m[1];
    // /stories/highlights/<id>/, a saved highlight reel. The owner's username
    // isn't in the URL, so read it from the viewer header instead of skipping.
    if (a.toLowerCase() === "highlights") return storyAuthorFromDom();
    if (RESERVED_HANDLES.has(a.toLowerCase())) return null;
    return a;
  }

  // For highlights (no username in the path): the owner is the first real
  // profile link in the full-screen viewer header.
  function storyAuthorFromDom() {
    for (const a of document.querySelectorAll("a[href]")) {
      const m = (a.getAttribute("href") || "").match(PROFILE_RE);
      if (m && !RESERVED_HANDLES.has(m[1].toLowerCase()) && a.textContent.trim()) {
        return m[1];
      }
    }
    return null;
  }

  // Pick the story segment ACTUALLY on screen. Instagram keeps the previous and
  // next segments mounted (off to the sides / preloaded) for smooth transitions,
  // so "largest image" used to grab a neighbor, that was the off-by-one. The
  // current segment is the big media element whose center sits nearest the
  // middle of the screen, so we score by distance-to-center instead.
  function pickStoryMedia() {
    const cx = window.innerWidth / 2;
    const cy = window.innerHeight / 2;
    const minH = window.innerHeight * 0.4; // the live story fills most of the height
    const candidates = [];

    const v = document.querySelector("video[poster]");
    if (v && v.getAttribute("poster")) {
      const r = v.getBoundingClientRect();
      if (r.height >= minH) candidates.push({ url: v.getAttribute("poster"), kind: "video", r });
    }
    for (const img of document.querySelectorAll("img[src]")) {
      const src = img.getAttribute("src") || "";
      if (!/^https?:/.test(src)) continue;
      if (/s150x150|s320x320|profile_pic|150x150/i.test(src)) continue; // avatars
      const r = img.getBoundingClientRect();
      if (r.height < minH) continue;                       // skip thumbnails/avatars
      if (r.right <= 0 || r.left >= window.innerWidth) continue; // skip off-screen neighbors
      candidates.push({ url: src, kind: "photo", r });
    }
    if (!candidates.length) return { url: null, kind: "none" };

    const dist = (c) =>
      Math.hypot(c.r.left + c.r.width / 2 - cx, c.r.top + c.r.height / 2 - cy);
    candidates.sort((a, b) => dist(a) - dist(b));
    return { url: candidates[0].url, kind: candidates[0].kind };
  }

  // Shared by the demo + real-IG story paths: dedupe, queue, and track which
  // segment is on screen so a returning flag can be pinned to it.
  function captureStorySegment(post) {
    if (!currentStory || currentStory.id !== post.id) {
      document.getElementById("headsup-story-flag")?.remove();
      currentStory = { id: post.id, author: post.author, url: post.image };
    }
    if (seenStories.has(post.id)) return; // already captured this segment
    if (!post.image && !post.caption) {
      // Nothing to analyze yet (image still loading / no text), don't mark it
      // seen, so the next scan/poll tick can retry instead of skipping it.
      log("story not ready yet (no image/caption):", post.author, post.id);
      return;
    }
    seenStories.add(post.id);
    queue.push(post);
    stats.stories++;
    stats.seen++;
    stats.last = `captured @${post.author}'s story (q=${queue.length})`;
    updateHud();
    log("captured story:", post.author, post.id, "image?", !!post.image);
    // Stories are time-sensitive (you may close the viewer any second), so send
    // sooner than feed posts.
    if (queue.length >= FLUSH_MAX) flush();
    else if (queue.length > 0 && !flushTimer) flushTimer = setTimeout(flush, FLUSH_DEBOUNCE);
  }

  function scanStory() {
    // Demo synthetic story viewer: attribute-driven, like the demo feed posts.
    const seg = document.getElementById("fw-demo-story");
    if (seg && seg.dataset.fwId) {
      showStoryBadge(seg.dataset.fwAuthor);
      captureStorySegment({
        id: seg.dataset.fwId,
        author: seg.dataset.fwAuthor,
        caption: (seg.dataset.fwCaption || seg.textContent || "").trim(),
        comments: [],
        ts: Number(seg.dataset.fwTs) || Date.now(),
        image: null,
        media: "none",
      });
      return;
    }

    // Real Instagram story.
    const author = storyAuthor();
    if (!author) { removeStoryBadge(); currentStory = null; return; }

    // Mutuals-only mode: ignore stories from non-friends just like feed posts.
    if (settings.mutualsOnly && !settings.mutuals.includes(author.toLowerCase())) {
      removeStoryBadge();
      currentStory = null;
      return;
    }

    // Show this friend's current status while you watch (from prior analysis).
    showStoryBadge(author);

    const media = pickStoryMedia();
    if (!media.url) { lastFail = "story image still loading"; return; }

    // We deliberately do NOT scrape DOM text for real stories: the overlay text
    // is burned into the image (the vision model reads it directly), and any
    // document-wide text grab pulls in the wrong / neighboring story's words.
    captureStorySegment({
      id: `story:${author}:${media.url.slice(-40)}`,
      author,
      caption: "",
      comments: [],
      ts: Date.now(),
      image: media.url,
      media: media.kind,
    });
  }

  function showStoryBadge(author) {
    chrome.runtime.sendMessage({ type: "status", author }, (response) => {
      if (chrome.runtime.lastError || !response || !response.status) {
        removeStoryBadge();
        return;
      }
      const status = response.status;
      let badge = document.getElementById("headsup-story-badge");
      if (status.level === "ok") { if (badge) badge.remove(); return; }
      if (!badge) {
        badge = document.createElement("div");
        badge.id = "headsup-story-badge";
        document.body.appendChild(badge);
      }
      badge.className = `headsup-${status.level}`;
      badge.textContent = `${BADGE_COPY[status.level]} · @${author}`;
    });
  }

  function removeStoryBadge() {
    document.getElementById("headsup-story-badge")?.remove();
    document.getElementById("headsup-story-flag")?.remove();
  }

  // ---------------------------------------------------------------------------
  // Direct messages  (instagram.com/direct/t/<thread>/)
  // We read the whole conversation, both sides, and analyze it as ONE thing (not
  // message-by-message): the dialogue as a labelled transcript by HANDLE, plus
  // any reels / photos the friend SHARED (the IMAGE, never the often-wrong shared
  // caption). It feeds the friend's trend, can fire a nudge, and the chat shows
  // ONE flag by their name. Your own lines are context only; the read is always
  // about how your FRIEND is doing.
  // ---------------------------------------------------------------------------

  function onDmThread() {
    return /^\/direct\/t\//.test(location.pathname);
  }

  // Instagram's DM bubble classes (current as of this writing). IG churns these
  // periodically, so they're the most likely thing to need a refresh if DM
  // reading silently stops. MSG_TEXT_SEL is the text leaf inside a bubble;
  // MSG_ANY_SEL is the broader bubble wrapper used to locate the scroller.
  const MSG_TEXT_SEL =
    "div.html-div.xexx8yu.xyri2b.x18d9i69.x1c1uobl.x1gslohp.x14z9mp.x12nagc.x1lziwak";
  const MSG_ANY_SEL = "div.html-div.xexx8yu.xyri2b.x18d9i69";

  // The message scroll container: the scrollable ancestor of a message bubble.
  // Scoping our queries to it keeps the conversations sidebar out of the scan.
  function dmScroller() {
    const sample = document.querySelector(MSG_ANY_SEL);
    let el = sample && sample.parentElement;
    while (el) {
      const oy = getComputedStyle(el).overflowY;
      if (oy === "auto" || oy === "scroll") return el;
      el = el.parentElement;
    }
    return null;
  }

  // The conversation partner's HANDLE (username). Read from the partner's profile
  // link in the top header bar, found by SCREEN POSITION (the thread header isn't
  // reliably a <header> element), never the far-left app nav. Handle, not display
  // name, so it matches their feed/story entries and keeps the logs unambiguous.
  function dmTopProfileLink() {
    for (const a of document.querySelectorAll('a[href^="/"]')) {
      // Skip the app's left nav (your OWN profile link). Excluding the nav by
      // element is size-independent, unlike an x-position threshold, which broke
      // when the window narrowed and Instagram collapsed the chat sidebar.
      if (a.closest('nav, [role="navigation"]')) continue;
      const m = (a.getAttribute("href") || "").match(PROFILE_RE);
      if (!m || RESERVED_HANDLES.has(m[1].toLowerCase())) continue;
      const r = a.getBoundingClientRect();
      if (r.top >= 0 && r.top <= 120 && r.width > 0) return a; // the thread header bar
    }
    return null;
  }

  function dmThreadPartner() {
    if (!onDmThread()) return null;
    const a = dmTopProfileLink();
    if (!a) return null;
    const m = (a.getAttribute("href") || "").match(PROFILE_RE);
    return m ? m[1] : null;
  }

  // Which side of the conversation an element belongs to, from the DM DOM
  // signals: a reply-quote preview (x1r0jzty within 3 levels) is skipped; a
  // bubble background of rgb(74,93,249) is yours and rgb(37,41,46) is theirs;
  // a transparent bubble (media / sticker / shared post) is yours only if an
  // ancestor is justify-content:flex-end, otherwise it's theirs.
  function dmSenderSide(el) {
    let p = el.parentElement;
    for (let i = 1; i <= 3 && p; i++) {
      if (String(p.className || "").includes("x1r0jzty")) return null; // reply quote
      p = p.parentElement;
    }
    let q = el;
    for (let i = 0; i < 6 && q; i++) {
      const bg = getComputedStyle(q).backgroundColor || "";
      if (bg.includes("74, 93")) return "you";
      if (bg.includes("37, 41")) return "them";
      q = q.parentElement;
    }
    let r = el.parentElement;
    for (let i = 0; i < 10 && r; i++) {
      if (getComputedStyle(r).justifyContent === "flex-end") return "you";
      r = r.parentElement;
    }
    return "them"; // transparent + not flex-end ⇒ incoming media / sticker
  }

  // ONE flag for the whole chat, shown next to the partner's name in the thread
  // header. It reflects the friend's overall status (the same Ok/low/mixed/urgent
  // read the popup + profile use), not any single message.
  const DM_STATUS_LABEL = {
    urgent: "Check in now",
    low: "Trending low",
    mixed: "Up & down lately",
    ok: "Seems ok",
  };

  // The chat flag, built post-style: a white circle (.headsup-flag) with the
  // colored flag and a hover tooltip (Ok/low/mixed/urgent + why), so it looks
  // and hovers exactly like the on-post flags. Colored by STATUS level.
  function buildDmStatusFlag(status) {
    const level = (status && status.level) || "ok";
    const marker = document.createElement("div");
    marker.className = "headsup-flag";
    marker.dataset.level = level;
    const glyph = document.createElement("span");
    glyph.className = `headsup-flag-glyph headsup-flag-st-${level}`;
    glyph.innerHTML = FLAG_SVG;
    marker.appendChild(glyph);
    const tip = document.createElement("div");
    tip.className = "headsup-flag-tip";
    const label = document.createElement("div");
    label.className = "headsup-flag-label";
    label.textContent = DM_STATUS_LABEL[level] || "Seems ok";
    const why = document.createElement("div");
    why.className = "headsup-flag-why";
    why.textContent = status && status.count
      ? `Based on their last ${status.count} reads.`
      : "Based on what they've shared with you.";
    tip.append(label, why);
    marker.appendChild(tip);
    return marker;
  }

  // Where to hang the chat tools: just after the same top-bar profile link we
  // detect the partner from (it sits right by their name). Falls back to a head.
  function dmHeaderNameEl() {
    return dmTopProfileLink() || document.querySelector('div[role="main"] header h2') || document.querySelector("h2");
  }

  // Feed the WHOLE chat (transcript + the last reel/photo they shared) into the
  // cheer helper so the suggestions fit the conversation, not a blank slate.
  function openDmCheer(partner) {
    const msgs = buildDmTimeline();
    const speaker = (m) => (m.side === "them" ? "@" + partner : "you");
    const transcript = msgs
      .map((m) => `${speaker(m)}: ${m.kind === "text" ? m.text : "[shared a reel/post]"}`)
      .join("\n");
    const lastImg = [...msgs].reverse().find((m) => m.side === "them" && m.kind === "media");
    const post = { author: partner, caption: transcript, image: lastImg ? lastImg.url : null, comments: [] };

    ensureBot();
    if (!bot.open) toggleBot();
    openSection("say");
    const root = document.getElementById("headsup-bot");
    root.querySelector(".headsup-bot-sayfriend").value = "@" + partner;
    root.querySelector(".headsup-bot-saynote").value = "";
    runPanelCheer(post);
  }

  // ONE cluster by the partner's name: the support button + the chat flag, side
  // by side (mirrors the on-post tools). The flag recolors from the friend's
  // status; the support button drafts from the whole chat.
  function applyDmHeader(partner) {
    const nameEl = dmHeaderNameEl();
    if (!nameEl) return;
    let tools = document.getElementById("headsup-dm-tools");
    if (!tools || !tools.isConnected) {
      tools?.remove();
      tools = document.createElement("div");
      tools.id = "headsup-dm-tools";
      tools.className = "headsup-dm-tools";
      const btn = document.createElement("button");
      btn.className = "headsup-dm-support";
      btn.title = "Draft something supportive (uses this whole chat)";
      btn.innerHTML = `<span class="headsup-cheer-glyph-head">${CHEER_SVG}</span>`;
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openDmCheer(dmThreadPartner() || partner);
      });
      tools.appendChild(btn);
      tools.appendChild(buildDmStatusFlag({ level: "ok" }));
      nameEl.insertAdjacentElement("afterend", tools);
    }
    // Recolor the flag from the friend's current status.
    chrome.runtime.sendMessage({ type: "status", author: partner }, (resp) => {
      if (chrome.runtime.lastError) return;
      const status = (resp && resp.status) || { level: "ok" };
      const cur = tools.querySelector(".headsup-flag");
      if (cur && cur.dataset.level === status.level) return;
      const fresh = buildDmStatusFlag(status);
      if (cur) cur.replaceWith(fresh);
      else tools.appendChild(fresh);
    });
  }

  function removeDmHeader() {
    document.getElementById("headsup-dm-tools")?.remove();
  }

  // Read the whole conversation in DOM order, BOTH sides, capped to the most
  // recent stretch so the payload stays bounded.
  function buildDmTimeline() {
    const scope = dmScroller() || document.body;
    const msgs = [];
    for (const div of scope.querySelectorAll(MSG_TEXT_SEL)) {
      const text = (div.textContent || "").replace(/\s+/g, " ").trim();
      if (!text || UI_NOISE_RE.test(text)) continue;
      const side = dmSenderSide(div);
      if (!side) continue; // reply-quote preview
      msgs.push({ side, kind: "text", text, el: div });
    }
    for (const im of scope.querySelectorAll("img[src]")) {
      const src = im.getAttribute("src") || "";
      if (!/^https?:/.test(src)) continue;
      if (/s150x150|s320x320|profile_pic|150x150/i.test(src)) continue; // avatars
      const r = im.getBoundingClientRect();
      if (r.width < 60 || r.height < 60) continue;                      // emoji / icons
      const side = dmSenderSide(im);
      if (!side) continue;
      msgs.push({ side, kind: "media", url: src, el: im });
    }
    msgs.sort((a, b) => {
      const p = a.el.compareDocumentPosition(b.el);
      if (p & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (p & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return 0;
    });
    return msgs.slice(-60); // most recent stretch of the chat
  }

  // A compact signature so we only re-analyze when the conversation actually
  // changed (not on every poll tick).
  function dmSig(msgs) {
    return msgs
      .map((m) => (m.side === "them" ? "t" : "y") + (m.kind === "media" ? "m" + m.url.slice(-16) : "x" + m.text.slice(0, 40)))
      .join("|");
  }

  function dmHash(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  // Queue ONE analysis for the whole chat: the dialogue as a labelled transcript
  // (handles, not display names) + any reels/photos the friend shared. Judged as
  // a conversation, so it produces a single read/flag for the friend.
  function queueDmConversation(partner) {
    const msgs = buildDmTimeline();
    if (!msgs.length) return;
    const sig = dmSig(msgs);
    if (sig === dmSentSig) return; // nothing new since the last analysis
    dmSentSig = sig;

    const speaker = (m) => (m.side === "them" ? "@" + partner : "you");
    const transcript = msgs
      .map((m) => `${speaker(m)}: ${m.kind === "text" ? m.text : "[shared a reel/post]"}`)
      .join("\n");
    // Only send reels we haven't already sent to vision, so an evolving chat
    // doesn't re-upload every old reel on each snapshot. The transcript still
    // notes "[shared a reel/post]" so the text context is complete either way.
    const images = msgs
      .filter((m) => m.side === "them" && m.kind === "media" && !dmSentImages.has(m.url))
      .map((m) => m.url);
    images.forEach((u) => dmSentImages.add(u));

    queue.push({
      id: `dm:${partner}:${dmHash(sig)}`,
      author: partner,
      caption: transcript,
      comments: [],
      ts: Date.now(),
      image: images[0] || null,
      images,
      media: "dm",
    });
    stats.dms++;
    stats.seen++;
    stats.last = `analyzing chat with @${partner} (${msgs.length} msgs, ${images.length} img)`;
    updateHud();
    log("queued DM conversation:", partner, msgs.length, "msgs,", images.length, "image(s)");
    if (queue.length >= FLUSH_MAX) flush();
    else if (queue.length > 0 && !flushTimer) flushTimer = setTimeout(flush, FLUSH_DEBOUNCE);
  }

  function scanDMs() {
    if (!onDmThread()) {
      removeDmHeader();
      dmLastPartner = null;
      dmPendingSig = null;
      dmSentImages = new Set();
      clearTimeout(dmSendTimer);
      dmSendTimer = null;
      return;
    }
    const partner = dmThreadPartner();
    if (!partner) { lastFail = "DM partner not identified (no header profile link)"; removeDmHeader(); return; }
    if (settings.mutualsOnly && !settings.mutuals.includes(partner.toLowerCase())) {
      removeDmHeader();
      return;
    }
    applyDmHeader(partner); // support button + chat flag, by their name

    // New thread → reset snapshot tracking so the new chat gets analyzed fresh.
    if (partner !== dmLastPartner) {
      dmLastPartner = partner;
      dmSentSig = null;
      dmPendingSig = null;
      dmSentImages = new Set();
      clearTimeout(dmSendTimer);
      dmSendTimer = null;
    }

    // Analyze the conversation ONCE it settles. Only (re)start the debounce when
    // the conversation actually changed — otherwise the 900ms poll keeps resetting
    // a 2s timer that then never fires (that was the "not scanning" bug).
    const msgs = buildDmTimeline();
    if (!msgs.length) return;
    const sig = dmSig(msgs);
    if (sig === dmSentSig || sig === dmPendingSig) return;
    dmPendingSig = sig;
    clearTimeout(dmSendTimer);
    dmSendTimer = setTimeout(() => queueDmConversation(partner), FLUSH_DEBOUNCE);
  }

  const observer = new MutationObserver(() => {
    // Debounce: feeds mutate constantly while scrolling.
    clearTimeout(observer._t);
    observer._t = setTimeout(scan, 500);
  });
  observer.observe(document.body, { childList: true, subtree: true });
  scan();

  // Stories auto-advance every few seconds and don't always fire a mutation the
  // observer catches, so poll the story scanner on a short interval too. It's
  // cheap when you're not viewing a story (just a path + element check) and
  // ensures fast segments aren't skipped.
  setInterval(scanStory, 700);

  // DMs update live (incoming messages, shared reels) and don't always fire a
  // mutation we catch, so poll the DM scanner too. Cheap when you're not in a
  // thread (a single path check).
  setInterval(scanDMs, 900);

  // Resizing the window makes Instagram re-render its layout (and drop our
  // injected header cluster / flags). Re-run a scan shortly after so they come
  // straight back instead of waiting for the next poll.
  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(scan, 200);
  });

  // Carousel slide tracking by URL. When you open a post, Instagram puts the
  // current slide in the URL (?img_index=N) and bumps it as you swipe. We can't
  // hook the page's history calls from here (isolated world), so we poll the URL
  // cheaply and register the new slide whenever the index changes, no pause
  // needed. (This only exists in the opened/permalink view; feed carousels have
  // no img_index, so those still use the centered-image fallback in scan().)
  let lastImgIndex = null;

  function currentImgIndex() {
    const m = location.search.match(/[?&]img_index=(\d+)/);
    return m ? Number(m[1]) : null;
  }

  // The carousel you currently have open: the modal, or the lone post on a
  // /p//reel page.
  function focusedCarousel() {
    const dialog = document.querySelector('div[role="dialog"]');
    if (dialog && (isCarousel(dialog) || permalinkId())) return dialog;
    const arts = document.querySelectorAll("article");
    if (arts.length === 1 && (isCarousel(arts[0]) || permalinkId())) return arts[0];
    return null;
  }

  function checkImgIndex() {
    const idx = currentImgIndex();
    if (idx === lastImgIndex) return;
    lastImgIndex = idx;
    if (idx == null) return; // left the carousel
    scan();
    const container = focusedCarousel();
    if (!container) return;
    // Let the newly-shown slide's <img> settle in, then register it.
    setTimeout(() => {
      let post;
      try {
        post = extractPost(container);
      } catch {
        return;
      }
      if (!post) return;
      postElements.set(post.id, { el: container, author: post.author });
      registerSlide(container, post, 350);
    }, 180);
  }

  setInterval(checkImgIndex, 250);

  // ---------------------------------------------------------------------------
  // Nudge UI (gentle toasts)
  // ---------------------------------------------------------------------------

  function toastContainer() {
    let el = document.getElementById("headsup-toasts");
    if (!el) {
      el = document.createElement("div");
      el.id = "headsup-toasts";
      document.body.appendChild(el);
    }
    return el;
  }

  const NUDGE_COPY = {
    bully: (n) => `${n.author} is getting some harsh comments. A supportive comment or DM from you could really counter that.`,
    drift: (n) => `${n.author}'s posts have felt heavier lately. Might be worth a message.`,
    darkhumor: (n) => `${n.author} keeps joking about feeling awful. Sometimes that's just humor, and sometimes it isn't. A low-pressure check-in can't hurt.`,
    insecurity: (n) => `${n.author}'s been pretty down on themselves lately. A genuine compliment might land well.`,
  };

  function showNudgeToast(nudge) {
    const container = toastContainer();
    const toast = document.createElement("div");
    toast.className = "headsup-toast";
    toast.innerHTML = `
      <div class="headsup-toast-head">
        <span class="headsup-heart">&#128155;</span>
        <span class="headsup-title">LookOutPal</span>
        <button class="headsup-close" title="Dismiss">&times;</button>
      </div>
      <div class="headsup-body"></div>
      <div class="headsup-evidence"></div>
      <div class="headsup-actions">
        <button class="headsup-btn headsup-primary">Help me respond</button>
        <button class="headsup-btn headsup-ghost">Not helpful</button>
      </div>
      <div class="headsup-suggestions" hidden></div>
    `;
    toast.querySelector(".headsup-body").textContent =
      (NUDGE_COPY[nudge.type] || NUDGE_COPY.drift)(nudge);
    toast.querySelector(".headsup-evidence").textContent = `Why: ${nudge.evidence}`;

    toast.querySelector(".headsup-close").onclick = () => toast.remove();
    toast.querySelector(".headsup-ghost").onclick = () => {
      chrome.runtime.sendMessage({ type: "feedback", author: nudge.author, helpful: false });
      toast.remove();
    };
    toast.querySelector(".headsup-primary").onclick = () => loadSuggestions(toast, nudge);

    container.appendChild(toast);
  }

  function loadSuggestions(root, nudge) {
    const panel = root.querySelector(".headsup-suggestions");
    panel.hidden = false;
    panel.textContent = "Thinking of what might help…";
    chrome.runtime.sendMessage({ type: "draft", nudge }, (response) => {
      if (chrome.runtime.lastError || !response || !response.suggestions) {
        panel.textContent = "Couldn't reach the helper service. Is the relay running?";
        return;
      }
      renderSuggestions(panel, response.suggestions);
    });
  }

  // Render a list of {channel, text} suggestions into a panel, each with a Copy
  // button. Shared by the nudge/crisis flow and the on-post bot button.
  function renderSuggestions(panel, suggestions, note) {
    panel.hidden = false;
    panel.innerHTML = "";
    for (const s of suggestions) {
      const row = document.createElement("div");
      row.className = "headsup-suggestion";
      const label = document.createElement("span");
      label.className = "headsup-channel";
      label.textContent = s.channel === "dm" ? "DM" : "Comment";
      const text = document.createElement("span");
      text.className = "headsup-suggestion-text";
      text.textContent = s.text;
      const copy = document.createElement("button");
      copy.className = "headsup-btn headsup-copy";
      copy.textContent = "Copy";
      copy.onclick = () => {
        navigator.clipboard.writeText(s.text);
        copy.textContent = "Copied!";
        setTimeout(() => (copy.textContent = "Copy"), 1500);
      };
      row.append(label, text, copy);
      panel.appendChild(row);
    }
    const n = document.createElement("div");
    n.className = "headsup-note";
    n.textContent =
      note || "Edit these so they sound like you. You send it, LookOutPal never messages anyone.";
    panel.appendChild(n);
  }

  // ---------------------------------------------------------------------------
  // Crisis overlay (acute risk, serious, full-screen, immediate)
  // ---------------------------------------------------------------------------

  function showCrisisOverlay(nudge) {
    if (document.getElementById("headsup-crisis")) return;
    const overlay = document.createElement("div");
    overlay.id = "headsup-crisis";
    overlay.innerHTML = `
      <div class="headsup-crisis-card">
        <div class="headsup-crisis-title">This looks serious.</div>
        <p class="headsup-crisis-body"></p>
        <div class="headsup-crisis-evidence"></div>
        <div class="headsup-crisis-steps">
          <p><strong>1. Reach out now.</strong> Don't wait, don't workshop the perfect message. Something simple works: <em>"Hey, I just saw your post. I care about you and I'm here. Can I call you?"</em></p>
          <p><strong>2. Share the lifeline.</strong> In the US, anyone can call or text <strong>988</strong> (Suicide &amp; Crisis Lifeline) any time. If you think they're in immediate danger, call 911.</p>
          <p><strong>3. Don't carry this alone.</strong> Tell a trusted adult, family member, or someone close to them. Looping in help is loyalty, not betrayal.</p>
        </div>
        <div class="headsup-actions">
          <button class="headsup-btn headsup-primary" id="headsup-crisis-draft">Help me find the words</button>
          <button class="headsup-btn headsup-ghost" id="headsup-crisis-done">I've reached out</button>
        </div>
        <div class="headsup-suggestions" hidden></div>
      </div>
    `;
    overlay.querySelector(".headsup-crisis-body").textContent =
      `A recent post from ${nudge.author} contains language that may indicate they're thinking about hurting themselves. This is the one situation where speed matters more than finding perfect words.`;
    overlay.querySelector(".headsup-crisis-evidence").textContent = `Why: ${nudge.evidence}`;
    overlay.querySelector("#headsup-crisis-done").onclick = () => overlay.remove();
    overlay.querySelector("#headsup-crisis-draft").onclick = () =>
      loadSuggestions(overlay.querySelector(".headsup-crisis-card"), nudge);
    document.body.appendChild(overlay);
  }

  // ---------------------------------------------------------------------------
  // LookOutPal, an in-page companion docked in the corner of Instagram.
  // Click the avatar to open a panel that shows the SAME "who might need a
  // friend" radar as the popup, but live on the page. Sorting (latest / risk /
  // A–Z), reverse, show-more, and paging all happen client-side over whatever
  // /radar last returned (proxied through the background worker). No new
  // decisions here, it only displays what the relay computed.
  // ---------------------------------------------------------------------------
  const bot = {
    open: false,
    rows: [],
    sort: "time", // "time" (latest first) | "risk" | "alpha"
    reversed: false,
    expanded: false, // false → 5 per page, true → up to 10 per page
    page: 0,
    poll: null,
    loaded: false,
    error: null,
    sayPost: null, // the post the composer is currently personalized to (if any)
  };

  // Small face for the compact panel header; full badge for the big launcher.
  const BOT_AVATAR = `<img class="headsup-bot-img" src="${ICON_IMG}" alt="LookOutPal">`;
  const LAUNCHER_AVATAR = `<img class="headsup-bot-img" src="${LAUNCHER_IMG}" alt="LookOutPal">`;

  // Friend status shown as a colored flag (instead of a worded pill). The word
  // still rides along as a hover title so the meaning isn't lost.
  const STATUS_FLAG_LABEL = { urgent: "Check in now", low: "Low", mixed: "Mixed", ok: "Ok" };
  function statusFlag(level) {
    const lbl = STATUS_FLAG_LABEL[level] || level;
    return `<span class="headsup-bot-flag headsup-flag-st-${level}" title="${lbl}">${FLAG_SVG}</span>`;
  }

  function botEscape(s) {
    return String(s).replace(/[&<>"]/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])
    );
  }

  function botPageSize() {
    return bot.expanded ? 10 : 5;
  }

  function ensureBot() {
    if (document.getElementById("headsup-bot")) return;
    const root = document.createElement("div");
    root.id = "headsup-bot";
    root.innerHTML = `
      <button id="headsup-bot-launcher" title="LookOutPal">
        <span class="headsup-bot-avatar">${LAUNCHER_AVATAR}</span>
      </button>
      <div id="headsup-bot-panel" hidden>
        <div class="headsup-bot-head">
          <span class="headsup-bot-avatar headsup-bot-avatar-sm">${BOT_AVATAR}</span>
          <span class="headsup-bot-name">LookOutPal</span>
          <button class="headsup-bot-x" title="Close">&times;</button>
        </div>

        <div class="headsup-bot-section">
          <button class="headsup-bot-sectionhead open" data-section="analysis">
            <span class="headsup-bot-sectionchev">▾</span>
            <span>Analysis</span>
          </button>
          <div class="headsup-bot-sectionbody">
            <div class="headsup-bot-controls">
              <select class="headsup-bot-sortsel" title="Sort by">
                <option value="time">Latest</option>
                <option value="risk">Risk</option>
                <option value="alpha">A–Z</option>
              </select>
              <button class="headsup-bot-reverse" title="Reverse order">↓</button>
            </div>
            <div class="headsup-bot-list"></div>
            <div class="headsup-bot-foot">
              <button class="headsup-bot-more"></button>
              <div class="headsup-bot-pager">
                <button class="headsup-bot-prev" title="Previous page">‹</button>
                <span class="headsup-bot-page"></span>
                <button class="headsup-bot-next" title="Next page">›</button>
              </div>
            </div>
          </div>
        </div>

        <div class="headsup-bot-section">
          <button class="headsup-bot-sectionhead" data-section="say">
            <span class="headsup-bot-sectionchev">▸</span>
            <span>Supportive Comment</span>
          </button>
          <div class="headsup-bot-sectionbody" hidden>
            <div class="headsup-bot-saybox">
              <input class="headsup-bot-sayfriend" list="headsup-bot-friends" placeholder="Which friend? @username" autocomplete="off" />
              <datalist id="headsup-bot-friends"></datalist>
              <input class="headsup-bot-saynote" placeholder="Anything specific? (optional)" autocomplete="off" />
              <button class="headsup-bot-saygo">Get supportive replies</button>
              <div class="headsup-bot-saysug"></div>
            </div>
          </div>
        </div>

        <div class="headsup-bot-section">
          <button class="headsup-bot-sectionhead" data-section="log">
            <span class="headsup-bot-sectionchev">▸</span>
            <span>Log</span>
          </button>
          <div class="headsup-bot-sectionbody" hidden>
            <div class="headsup-bot-lognote">Every post, story, and message I've read, newest first, with the AI's score and reasoning.</div>
            <div class="headsup-bot-log"></div>
          </div>
        </div>

        <div class="headsup-bot-section">
          <button class="headsup-bot-sectionhead" data-section="activity">
            <span class="headsup-bot-sectionchev">▸</span>
            <span>Activity</span>
          </button>
          <div class="headsup-bot-sectionbody" hidden>
            <div class="headsup-bot-stats"></div>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(root);

    root.querySelector("#headsup-bot-launcher").onclick = toggleBot;
    root.querySelector(".headsup-bot-x").onclick = toggleBot;
    root.querySelector(".headsup-bot-reverse").onclick = () => {
      bot.reversed = !bot.reversed;
      renderBot();
    };
    root.querySelector(".headsup-bot-sortsel").onchange = (e) => {
      bot.sort = e.target.value;
      bot.page = 0;
      renderBot();
    };
    root.querySelector(".headsup-bot-more").onclick = () => {
      bot.expanded = !bot.expanded;
      bot.page = 0; // page size changed, start from the top
      renderBot();
    };
    root.querySelector(".headsup-bot-prev").onclick = () => {
      if (bot.page > 0) {
        bot.page--;
        renderBot();
      }
    };
    root.querySelector(".headsup-bot-next").onclick = () => {
      if ((bot.page + 1) * botPageSize() < bot.rows.length) {
        bot.page++;
        renderBot();
      }
    };

    root.querySelector(".headsup-bot-saygo").onclick = () => runPanelCheer();
    root.querySelector(".headsup-bot-saynote").addEventListener("keydown", (e) => {
      if (e.key === "Enter") runPanelCheer();
    });

    // The three sections (Analysis / Supportive Comment / Activity) act as an
    // accordion: opening one collapses the others, so opening the composer
    // naturally shrinks the analysis list and vice versa.
    root.querySelectorAll(".headsup-bot-sectionhead").forEach((head) => {
      head.onclick = () => {
        const open = head.parentElement
          .querySelector(".headsup-bot-sectionbody")
          .hidden; // currently closed → we're about to open it
        openSection(open ? head.dataset.section : null);
      };
    });

    updateHud(); // populate the in-panel activity stats
  }

  // Show exactly one section's body (or none if `name` is null/unknown). Opening
  // the composer also refreshes the friend autocomplete and focuses it.
  function openSection(name) {
    const root = document.getElementById("headsup-bot");
    if (!root) return;
    root.querySelectorAll(".headsup-bot-section").forEach((sec) => {
      const head = sec.querySelector(".headsup-bot-sectionhead");
      const body = sec.querySelector(".headsup-bot-sectionbody");
      const chev = sec.querySelector(".headsup-bot-sectionchev");
      const open = head.dataset.section === name;
      body.hidden = !open;
      head.classList.toggle("open", open);
      chev.textContent = open ? "▾" : "▸";
    });
    if (name === "say") {
      populateSayFriends();
      root.querySelector(".headsup-bot-sayfriend").focus();
    }
    if (name === "log") renderLog();
  }

  // Fill the friend autocomplete from whoever's currently on the radar, so you
  // can pick a name fast (you can still type any @username by hand).
  function populateSayFriends() {
    const dl = document.getElementById("headsup-bot-friends");
    if (!dl) return;
    const names = [...new Set(bot.rows.map((r) => r.author))];
    dl.innerHTML = names.map((n) => `<option value="@${botEscape(n)}"></option>`).join("");
  }

  // The panel's "Help me say something supportive". Two ways in:
  //   1. You type a friend's @username (and optionally a note). The bot does NOT
  //      fetch their posts, it just writes something warm and encouraging, guided
  //      by your note. (Friend captions aren't stored, by design.)
  //   2. The on-post bot button calls this WITH that post (caption + image), so
  //      the replies are tailored to what the friend actually posted.
  // `ctxOrEvent` is the post context when invoked via the on-post button; when
  // it's a click Event (the Get-replies button) we read the inputs instead.
  function runPanelCheer(ctxOrEvent) {
    const root = document.getElementById("headsup-bot");
    if (!root) return;
    // Invoked WITH a post (the on-post button) → remember it so re-clicking "Get
    // supportive replies" stays personalized to that post.
    const explicit = ctxOrEvent && ctxOrEvent.author ? ctxOrEvent : null;
    if (explicit) bot.sayPost = explicit;

    const friendInput = root.querySelector(".headsup-bot-sayfriend");
    const noteInput = root.querySelector(".headsup-bot-saynote");
    const out = root.querySelector(".headsup-bot-saysug");

    const author = explicit ? explicit.author : (friendInput.value || "").trim().replace(/^@/, "");
    if (!author) {
      out.innerHTML = `<div class="headsup-bot-saymsg">Type a friend's username first.</div>`;
      return;
    }

    // Use the remembered post only while it still matches the friend in the box.
    // Change the username and it falls back to a general supportive message.
    const post = explicit || (bot.sayPost && bot.sayPost.author === author ? bot.sayPost : null);
    const note = (noteInput.value || "").trim();
    let caption, image, comments;
    if (post) {
      caption = post.caption || "";
      if (note) caption = (caption ? caption + " " : "") + "(extra context from me: " + note + ")";
      image = post.image || null;
      comments = (post.comments || [])
        .map((c) => (typeof c === "string" ? c : (c && c.text) || ""))
        .filter(Boolean)
        .slice(0, 6);
    } else {
      caption = note;
      image = null;
      comments = [];
    }

    out.innerHTML = `<div class="headsup-bot-saymsg">Thinking of something supportive…</div>`;
    chrome.runtime.sendMessage(
      { type: "cheer", post: { author, caption, image, comments } },
      (response) => {
        if (
          chrome.runtime.lastError ||
          !response ||
          !response.suggestions ||
          !response.suggestions.length
        ) {
          out.innerHTML = `<div class="headsup-bot-saymsg">${
            response && response.error
              ? botEscape(response.error)
              : "Couldn't reach the helper service. Is the relay running?"
          }</div>`;
          return;
        }
        renderSuggestions(out, response.suggestions);
      }
    );
  }

  function toggleBot() {
    ensureBot();
    bot.open = !bot.open;
    document.getElementById("headsup-bot-panel").hidden = !bot.open;
    document.getElementById("headsup-bot").classList.toggle("open", bot.open);
    if (bot.open) {
      fetchRadar(); // immediate, then keep it fresh while open
      bot.poll = setInterval(fetchRadar, 4000);
    } else if (bot.poll) {
      clearInterval(bot.poll);
      bot.poll = null;
    }
  }

  function fetchRadar() {
    chrome.runtime.sendMessage({ type: "radar" }, (response) => {
      bot.loaded = true;
      if (chrome.runtime.lastError || !response) {
        bot.error = "Can't reach the extension worker.";
      } else if (response.error) {
        bot.error = response.error;
      } else {
        bot.error = null;
        bot.rows = response.friends || [];
      }
      renderBot();
    });
  }

  // Full sorted list (the slice for the current page is taken in renderBot).
  function botSortedRows() {
    const rows = bot.rows.slice();
    if (bot.sort === "alpha") {
      rows.sort((a, b) =>
        a.author.toLowerCase().localeCompare(b.author.toLowerCase())
      );
    } else if (bot.sort === "risk") {
      // sort_key is most-concerning-first already (acute floats to top).
      rows.sort((a, b) => (a.sort_key ?? 0) - (b.sort_key ?? 0));
    } else {
      rows.sort((a, b) => (b.last_ts || 0) - (a.last_ts || 0)); // latest first
    }
    if (bot.reversed) rows.reverse();
    return rows;
  }

  function botRow(r) {
    const wrap = document.createElement("div");
    wrap.className = "headsup-bot-row";

    const head = document.createElement("div");
    head.className = "headsup-bot-rowhead";
    head.innerHTML = `
      <span class="headsup-bot-caret">▸</span>
      <span class="headsup-bot-author"></span>
      <span class="headsup-bot-count">${r.post_count} posts</span>
      ${statusFlag(r.level)}
    `;
    head.querySelector(".headsup-bot-author").textContent = r.author;

    const detail = document.createElement("div");
    detail.className = "headsup-bot-detail";
    detail.hidden = true;
    detail.innerHTML =
      `<div class="headsup-bot-meaning"><b>${botEscape(r.label)}</b>, ${botEscape(r.meaning)}</div>` +
      `<ul class="headsup-bot-facts">${(r.facts || [])
        .map((f) => `<li>${botEscape(f)}</li>`)
        .join("")}</ul>`;

    head.onclick = () => {
      detail.hidden = !detail.hidden;
      head.querySelector(".headsup-bot-caret").textContent = detail.hidden ? "▸" : "▾";
    };

    wrap.append(head, detail);
    return wrap;
  }

  function renderBot() {
    const root = document.getElementById("headsup-bot");
    if (!root || !bot.open) return;

    const sel = root.querySelector(".headsup-bot-sortsel");
    if (sel.value !== bot.sort) sel.value = bot.sort;
    const rev = root.querySelector(".headsup-bot-reverse");
    rev.classList.toggle("flipped", bot.reversed);
    rev.textContent = bot.reversed ? "↑" : "↓";

    const list = root.querySelector(".headsup-bot-list");

    if (!bot.loaded) {
      list.innerHTML = `<div class="headsup-bot-empty">Loading…</div>`;
      return botFoot(0);
    }
    if (bot.error) {
      list.innerHTML = `<div class="headsup-bot-empty">${botEscape(bot.error)} Is the relay (uvicorn) running?</div>`;
      return botFoot(0);
    }

    const all = botSortedRows();
    if (all.length === 0) {
      list.innerHTML = `<div class="headsup-bot-empty">No one yet, keep scrolling and I'll start paying attention. 💛</div>`;
      return botFoot(0);
    }

    const size = botPageSize();
    const maxPage = Math.max(0, Math.ceil(all.length / size) - 1);
    if (bot.page > maxPage) bot.page = maxPage;
    const start = bot.page * size;

    list.innerHTML = "";
    for (const r of all.slice(start, start + size)) list.appendChild(botRow(r));
    botFoot(all.length);
  }

  // Footer: the Show more/less toggle (5 ↔ 10 per page) and the page pager.
  function botFoot(total) {
    const root = document.getElementById("headsup-bot");
    const size = botPageSize();
    const pages = Math.max(1, Math.ceil(total / size));

    const more = root.querySelector(".headsup-bot-more");
    more.textContent = bot.expanded ? "Show fewer" : "Show more";
    // Only worth offering when expanding would actually reveal more than 5.
    more.hidden = total <= 5;

    const pager = root.querySelector(".headsup-bot-pager");
    pager.hidden = pages <= 1;
    root.querySelector(".headsup-bot-page").textContent = `${bot.page + 1} / ${pages}`;
    root.querySelector(".headsup-bot-prev").disabled = bot.page <= 0;
    root.querySelector(".headsup-bot-next").disabled = bot.page >= pages - 1;
  }

  // Dock the launcher as soon as the page body exists.
  if (document.body) ensureBot();
  else window.addEventListener("DOMContentLoaded", ensureBot);
})();
