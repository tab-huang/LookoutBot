// Renders the synthetic feed progressively (4 posts at a time as you scroll),
// so the extension's MutationObserver sees posts appear the way it would on a
// real infinite-scroll feed.

const AVATAR_COLORS = {
  sam_climbs: "#5b8c5a",
  lena_runs: "#c2703d",
  "mia.paints": "#8c5b8a",
  dev_marco: "#3d6ec2",
  jakey_b: "#b8443e",
};

const DAY = 24 * 60 * 60 * 1000;
const CHUNK = 4;
let rendered = 0;

function postTimestamp(post) {
  const d = new Date(Date.now() - post.daysAgo * DAY);
  d.setHours(post.hour, 17, 0, 0);
  return d.getTime();
}

function timeLabel(daysAgo, hour) {
  const when = daysAgo === 0 ? "today" : daysAgo === 1 ? "1d" : `${daysAgo}d`;
  const h12 = ((hour + 11) % 12) + 1;
  const ampm = hour < 12 ? "AM" : "PM";
  return `${when} · ${h12}:17 ${ampm}`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderPost(post) {
  const ts = postTimestamp(post);
  const article = el("article", "post");
  article.dataset.fwId = post.id;
  article.dataset.fwAuthor = post.author;
  article.dataset.fwTs = String(ts);

  // Header
  const header = el("div", "post-header");
  const avatar = el("div", "avatar", post.name[0].toUpperCase());
  avatar.style.background = AVATAR_COLORS[post.author] || "#777";
  const link = document.createElement("a");
  link.href = `#/${post.author}`;
  link.textContent = post.author;
  const time = el("span", "post-time", timeLabel(post.daysAgo, post.hour));
  header.append(avatar, link, time);

  // "Image"
  const img = el("div", `post-img ${post.grad}`, post.emoji);

  // Body
  const body = el("div", "post-body");
  const caption = el("div", "caption");
  caption.append(el("b", "", post.author));
  const captionText = el("span", "");
  captionText.dataset.fwCaption = "";
  captionText.textContent = post.caption;
  caption.append(captionText);
  body.append(caption);

  for (const c of post.comments) {
    const comment = el("div", "comment");
    comment.append(el("b", "", c.user));
    const commentText = el("span", "");
    commentText.dataset.fwComment = "";
    commentText.dataset.fwUser = c.user;
    commentText.textContent = c.text;
    comment.append(commentText);
    body.append(comment);
  }

  article.append(header, img, body);
  return article;
}

function renderChunk() {
  const feed = document.getElementById("feed");
  const next = DEMO_POSTS.slice(rendered, rendered + CHUNK);
  for (const post of next) feed.appendChild(renderPost(post));
  rendered += next.length;
  if (rendered >= DEMO_POSTS.length) {
    document.getElementById("feed-end").style.display = "block";
    observer.disconnect();
  }
}

const observer = new IntersectionObserver(
  (entries) => {
    if (entries.some((e) => e.isIntersecting)) renderChunk();
  },
  { rootMargin: "600px" }
);

renderChunk();
observer.observe(document.getElementById("sentinel"));

// ---------------------------------------------------------------------------
// Stories: a tray of avatars; tapping one opens a full-screen viewer. The on-
// screen segment is mirrored into #fw-demo-story (with data-fw-* attributes) so
// the extension's story scanner captures it exactly like the demo feed posts.
// Segments do NOT auto-advance, they stay until you tap, giving the analysis
// time to return so the story flag can actually appear.
// ---------------------------------------------------------------------------

let sAuthor = 0;
let sSeg = 0;

function renderStoryTray() {
  const tray = document.getElementById("story-tray");
  DEMO_STORIES.forEach((s, i) => {
    const item = el("button", "story-bubble");
    const ring = el("div", "story-ring");
    const av = el("div", "avatar story-avatar", s.name[0].toUpperCase());
    av.style.background = AVATAR_COLORS[s.author] || "#777";
    ring.appendChild(av);
    item.append(ring, el("span", "story-name", s.name));
    item.onclick = () => openStory(i, 0);
    tray.appendChild(item);
  });
}

function openStory(ai, si) {
  sAuthor = ai;
  sSeg = si;
  document.getElementById("story-viewer").hidden = false;
  document.body.style.overflow = "hidden";
  showSegment();
}

function closeStory() {
  const v = document.getElementById("story-viewer");
  v.hidden = true;
  v.innerHTML = "";
  document.body.style.overflow = "";
}

function nextSegment() {
  const a = DEMO_STORIES[sAuthor];
  if (sSeg + 1 < a.segments.length) { sSeg++; return showSegment(); }
  if (sAuthor + 1 < DEMO_STORIES.length) { sAuthor++; sSeg = 0; return showSegment(); }
  closeStory();
}

function prevSegment() {
  if (sSeg > 0) { sSeg--; return showSegment(); }
  if (sAuthor > 0) { sAuthor--; sSeg = DEMO_STORIES[sAuthor].segments.length - 1; return showSegment(); }
}

function showSegment() {
  const a = DEMO_STORIES[sAuthor];
  const seg = a.segments[sSeg];
  const ts = postTimestamp(seg);
  const v = document.getElementById("story-viewer");

  const bars = a.segments
    .map((_, i) => `<div class="sv-bar"><div class="sv-bar-fill${i <= sSeg ? " on" : ""}"></div></div>`)
    .join("");

  // Rebuilding the inner DOM (not just attributes) is what trips the extension's
  // MutationObserver, so each segment gets re-scanned.
  v.innerHTML = `
    <div class="sv-backdrop"></div>
    <div class="sv-card ${a.grad}">
      <div class="sv-bars">${bars}</div>
      <div class="sv-header">
        <div class="avatar sv-avatar">${a.name[0].toUpperCase()}</div>
        <span class="sv-user">${a.author}</span>
        <span class="sv-time">${timeLabel(seg.daysAgo, seg.hour)}</span>
        <button class="sv-close" aria-label="close">&times;</button>
      </div>
      <div class="sv-emoji">${seg.emoji}</div>
      <div class="sv-nav sv-prev"></div>
      <div class="sv-nav sv-next"></div>
      <div id="fw-demo-story" class="sv-caption"></div>
      <div class="sv-hint">tap right to advance · tap × to close</div>
    </div>`;

  v.querySelector(".sv-avatar").style.background = AVATAR_COLORS[a.author] || "#777";

  // The caption element doubles as the "burned-in" story text AND the data the
  // extension reads. Set text + attributes via JS so quotes/emoji never break.
  const cap = v.querySelector("#fw-demo-story");
  cap.textContent = seg.caption;
  cap.dataset.fwId = `story:${a.author}:${seg.id}`;
  cap.dataset.fwAuthor = a.author;
  cap.dataset.fwTs = String(ts);
  cap.dataset.fwCaption = seg.caption;

  v.querySelector(".sv-close").onclick = closeStory;
  v.querySelector(".sv-backdrop").onclick = closeStory;
  v.querySelector(".sv-prev").onclick = prevSegment;
  v.querySelector(".sv-next").onclick = nextSegment;
}

renderStoryTray();
