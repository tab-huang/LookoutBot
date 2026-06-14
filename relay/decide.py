"""LookOutPal, decision + memory layer (moved off the extension).

This module owns everything the browser used to decide for itself: per-friend
trend memory, flag-level bucketing, the nudge rules (with cooldowns), overall
status, and the popup's "why" explanation. The extension now only scrapes posts
and renders whatever this returns.

We store ONLY derived per-post data (score/tone/signals + a short evidence
quote), never the raw caption, and persist it to state.json so trends survive
a relay restart. /wipe clears it.
"""

import json
import threading
import time
from pathlib import Path

DAY = 24 * 60 * 60 * 1000  # ms

# Per-nudge-type cooldowns so we don't re-nag (mirrors the old background.js).
COOLDOWNS = {
    "bully": 6 * 60 * 60 * 1000,
    "drift": DAY,
    "darkhumor": DAY,
    "insecurity": DAY,
    "crisis": DAY,
}

_STATE_FILE = Path(__file__).parent / "state.json"
_lock = threading.RLock()
_store: dict = {"friends": {}}  # author -> {posts:[...], last_nudge:{}, not_helpful:int}


def _load() -> None:
    global _store
    if _STATE_FILE.exists():
        try:
            data = json.loads(_STATE_FILE.read_text(encoding="utf-8"))
            _store = {"friends": data.get("friends", {})}
            return
        except Exception:
            pass
    _store = {"friends": {}}


def _save() -> None:
    try:
        _STATE_FILE.write_text(json.dumps(_store, ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass


_load()


def _now() -> int:
    return int(time.time() * 1000)


# ---------------------------------------------------------------------------
# Per-post flag bucket, EVERY post gets one. The buckets the user sees:
#   red    "Poor"      → crisis (acute risk) or genuinely struggling
#   yellow "Fine"      → so-so / middling, or a dark joke
#   green  "Ok"        → doing alright
#   green  "Unrelated" → no emotional signal at all (a meme/promo/repost): nothing
#                        to worry about, so we don't force it into a mood bucket.
# ---------------------------------------------------------------------------
def flag_for(mood: float, tone: str, acute: bool, unrelated: bool = False) -> str:
    if acute:
        return "crisis"
    if unrelated:
        return "unrelated"
    joking = tone == "joking-hyperbole"
    if not joking and mood < -0.333:
        return "heavy"
    if mood >= 0.111:
        return "good"
    return "watch"


def flag_level(r, acute: bool) -> str:
    return flag_for(r.mood_score, r.tone, acute, getattr(r, "unrelated", False))


# Overall per-friend status (drives badges + popup radar). Joking posts are
# excluded so a sarcastic friend doesn't read as "low".
def compute_status(friend: dict) -> dict:
    posts = friend["posts"]
    # Joking AND unrelated posts are set aside: neither says anything about how the
    # friend is actually doing, so they shouldn't drag (or lift) the trend.
    meaningful = [
        p for p in posts if p["tone"] != "joking-hyperbole" and not p.get("unrelated")
    ]
    recent = meaningful[-8:]
    any_acute = any(p["acute"] for p in posts[-10:])
    if not recent and not any_acute:
        return {"level": "ok", "avg": 0.0, "count": len(posts)}
    avg = sum(p["mood"] for p in recent) / len(recent) if recent else 0.0
    if any_acute:
        level = "urgent"
    elif avg <= -0.3:
        level = "low"
    elif avg <= 0.05:
        level = "mixed"
    else:
        level = "ok"
    return {"level": level, "avg": avg, "count": len(posts)}


# ---------------------------------------------------------------------------
# Nudge rules, trends over single posts, sarcasm-aware, with cooldowns.
# Operates on the friend record AFTER the new post has been appended.
# ---------------------------------------------------------------------------
def _make(r, type_: str) -> dict:
    return {
        "type": type_,
        "author": r.author,
        "evidence": r.evidence,
        "caption": r.caption,
        "meanComments": list(r.mean_comments),
    }


def decide_nudges(r, friend: dict) -> list[dict]:
    nudges: list[dict] = []
    now = _now()
    penalty = friend.get("not_helpful", 0)
    last = friend.get("last_nudge", {})

    def on_cd(t: str) -> bool:
        return bool(last.get(t)) and now - last[t] < COOLDOWNS[t]

    def recent(days: int) -> list[dict]:
        return [p for p in friend["posts"] if now - p["ts"] < days * DAY]

    # Acute risk: immediate, single-post, genuine + high confidence only.
    if r.acute_risk and r.tone == "genuine" and r.confidence >= 0.75 and not on_cd("crisis"):
        nudges.append(_make(r, "crisis"))
        return nudges  # crisis supersedes everything else for this post

    # Mean comments: concrete single-event signal.
    if len(r.mean_comments) >= 2 + penalty and not on_cd("bully"):
        nudges.append(_make(r, "bully"))

    # Emotional drift: >=4 genuinely-low posts spanning >=10 days in the last month.
    genuine_low = [
        p for p in recent(30)
        if p["tone"] in ("genuine", "ambiguous") and p["mood"] <= -0.3
    ]
    if len(genuine_low) >= 2 + penalty and not on_cd("drift"):
        span_days = (genuine_low[-1]["ts"] - genuine_low[0]["ts"]) / DAY
        if span_days >= 10:
            nudges.append(_make(r, "drift"))

    # Persistent dark humor: constant hopeless joking can mask real struggle.
    dark = [p for p in recent(30) if p["tone"] == "joking-hyperbole" and p["mood"] <= -0.5]
    if len(dark) >= 3 + penalty and not on_cd("darkhumor"):
        nudges.append(_make(r, "darkhumor"))

    # Insecurity: repeated self-deprecation / reassurance-seeking.
    insecure = [
        p for p in recent(21)
        if any(s in ("self_deprecation", "reassurance_seeking") for s in p["signals"])
    ]
    if len(insecure) >= 3 + penalty and not on_cd("insecurity"):
        nudges.append(_make(r, "insecurity"))

    return nudges


# ---------------------------------------------------------------------------
# Public API used by main.py
# ---------------------------------------------------------------------------
def _imgs(p) -> list:
    """Image URLs attached to a post object (carousel slides, or the single img)."""
    if getattr(p, "images", None):
        return list(p.images)
    if getattr(p, "image", None):
        return [p.image]
    return []


def plan(posts) -> list:
    """Return the posts that need a model call, with images narrowed to slides we
    haven't analyzed yet.

    - Never-seen post → analyze as-is (caption + its image(s)).
    - Carousel we've seen, with NEW slide URLs → analyze ONLY the new slides
      (caption blanked; it was judged on the first pass). The result is merged
      into the existing post, keeping its most concerning slide.
    - Seen post with nothing new → skipped (its flag is re-emitted in process()).
    """
    with _lock:
        friends = _store["friends"]
        out = []
        for p in posts:
            entry = next(
                (q for q in friends.get(p.author, {}).get("posts", []) if q["id"] == p.id),
                None,
            )
            if entry is None:
                out.append(p)
                continue
            seen = set(entry.get("seen_slides", []))
            new_imgs = [u for u in _imgs(p) if u not in seen]
            if new_imgs:
                out.append(
                    p.model_copy(update={"images": new_imgs, "image": new_imgs[0], "caption": ""})
                )
        return out


def process(req_posts, analyzed_posts, results) -> dict:
    """Fold model results into per-friend memory and return everything the page
    renders: flags, nudges, and current status per friend.

    req_posts: full batch the page sent (used to re-emit stored flags so they
    survive reloads/virtualization). analyzed_posts: the narrowed posts we
    actually sent to the model (tells us which slide URLs each result covered).
    results: cleaned FriendSignal objects for analyzed_posts.
    """
    with _lock:
        friends = _store["friends"]
        analyzed_by_id = {p.id: p for p in analyzed_posts}
        nudges: list[dict] = []
        flags: list[dict] = []

        for r in results:
            friend = friends.setdefault(
                r.author, {"posts": [], "last_nudge": {}, "not_helpful": 0}
            )
            acute = r.acute_risk and r.tone == "genuine" and r.confidence >= 0.75
            new_slides = _imgs(analyzed_by_id.get(r.post_id))
            existing = next((q for q in friend["posts"] if q["id"] == r.post_id), None)

            if existing is None:
                # A DM read is the whole conversation, not a post. Keep only the
                # LATEST snapshot per chat so an active conversation can't pile up
                # dozens of near-identical data points and dominate the trend.
                if r.post_id.startswith("dm:"):
                    friend["posts"] = [q for q in friend["posts"] if not q["id"].startswith("dm:")]
                level = flag_level(r, acute)
                reason = (r.evidence or "")[:200]
                friend["posts"].append({
                    "id": r.post_id,
                    "ts": r.ts,
                    "mood": r.mood_score,
                    "tone": r.tone,
                    "confidence": r.confidence,
                    "signals": list(r.signals),
                    "mean_count": len(r.mean_comments),
                    "acute": acute,
                    "unrelated": bool(getattr(r, "unrelated", False)),
                    "flag": level,
                    "reason": reason,
                    "seen_slides": new_slides,
                })
                friend["posts"].sort(key=lambda p: p["ts"])
                if len(friend["posts"]) > 50:
                    friend["posts"] = friend["posts"][-50:]
            else:
                # A newly-viewed carousel slide. Merge into the existing post,
                # keeping the MOST concerning read (lowest mood / any acute).
                if r.mood_score < existing["mood"]:
                    existing["mood"] = r.mood_score
                    existing["tone"] = r.tone
                    existing["confidence"] = r.confidence
                    existing["reason"] = (r.evidence or "")[:200]
                existing["acute"] = existing["acute"] or acute
                # A post stays "unrelated" only if every slide seen so far is; one
                # slide with real feeling makes the whole post related again.
                existing["unrelated"] = existing.get("unrelated", False) and bool(
                    getattr(r, "unrelated", False)
                )
                existing["signals"] = list(dict.fromkeys(existing["signals"] + list(r.signals)))
                existing["mean_count"] = max(existing["mean_count"], len(r.mean_comments))
                existing["seen_slides"] = list(
                    dict.fromkeys(existing.get("seen_slides", []) + new_slides)
                )
                level = flag_for(
                    existing["mood"], existing["tone"], existing["acute"], existing["unrelated"]
                )
                existing["flag"] = level
                reason = existing["reason"]

            flags.append(
                {
                    "postId": r.post_id,
                    "author": r.author,
                    "level": level,
                    "evidence": reason,
                    "mood": round(r.mood_score, 3),
                    "tone": r.tone,
                    "confidence": round(r.confidence, 2),
                    "ts": r.ts,
                }
            )

            for nudge in decide_nudges(r, friend):
                friend["last_nudge"][nudge["type"]] = _now()
                nudges.append(nudge)

        # Re-emit stored flags for any post on the page not freshly flagged, so
        # flags survive reloads, with the persisted reason as the "why".
        for p in req_posts:
            stored = next(
                (q for q in friends.get(p.author, {}).get("posts", []) if q["id"] == p.id),
                None,
            )
            if stored and stored.get("flag") and not any(f["postId"] == p.id for f in flags):
                flags.append({
                    "postId": p.id,
                    "author": p.author,
                    "level": stored["flag"],
                    "evidence": stored.get("reason", ""),
                    "mood": round(stored.get("mood", 0.0), 3),
                    "tone": stored.get("tone", ""),
                    "confidence": round(stored.get("confidence", 0.0), 2),
                    "ts": stored.get("ts", 0),
                })

        # Current status for every friend in this batch → name badges on the page.
        friend_status: dict = {}
        for author in {p.author for p in req_posts}:
            if author in friends:
                friend_status[author] = compute_status(friends[author])

        _save()
        return {"flags": flags, "nudges": nudges, "friend_status": friend_status}


def status_for(author: str):
    with _lock:
        friend = _store["friends"].get(author)
        return compute_status(friend) if friend else None


def record_feedback(author: str) -> None:
    with _lock:
        friend = _store["friends"].get(author)
        if friend:
            friend["not_helpful"] = friend.get("not_helpful", 0) + 1
            _save()


def wipe() -> None:
    with _lock:
        _store["friends"] = {}
        _save()


# ---------------------------------------------------------------------------
# Popup radar, display-ready rows (the extension just renders these strings).
# ---------------------------------------------------------------------------
_LABEL = {"urgent": "check in now", "low": "low", "mixed": "mixed", "ok": "ok"}
_MEANING = {
    "urgent": "A recent post showed serious distress. Consider reaching out now, see the on-page prompt for what to say.",
    "low": "Their posts have trended down recently. A genuine check-in could mean a lot.",
    "mixed": "Some ups and downs lately. Worth a casual hello, not a worry yet.",
    "ok": "Recent posts look steady. No pattern worth worrying about.",
}


def _explain(friend: dict, status: dict) -> tuple[str, list[str]]:
    posts = friend["posts"]
    avg = status["avg"]
    low = len([p for p in posts if p["mood"] <= -0.3 and p["tone"] != "joking-hyperbole"])
    flagged = len([p for p in posts if p["flag"] and p["flag"] not in ("good", "unrelated")])
    mean_total = sum(p.get("mean_count", 0) for p in posts)
    jokes = len([p for p in posts if p["tone"] == "joking-hyperbole"])

    counts: dict = {}
    for p in posts:
        for s in p["signals"]:
            counts[s] = counts.get(s, 0) + 1
    top = [s.replace("_", " ") for s, _ in sorted(counts.items(), key=lambda kv: -kv[1])[:4]]

    overall = "Ok" if avg >= 0.111 else "Fine" if avg >= -0.333 else "Poor"

    facts = [
        f"Overall read: {overall}, Ok = doing alright, Fine = so-so, "
        "Poor = struggling (across their recent meaningful posts)."
    ]
    if low:
        facts.append(f"{low} post{'s' if low > 1 else ''} read as genuinely low.")
    if flagged:
        facts.append(f"{flagged} post{'s' if flagged > 1 else ''} flagged on the page.")
    if mean_total:
        facts.append(f"{mean_total} hostile comment{'s' if mean_total > 1 else ''} spotted on their posts.")
    if jokes:
        facts.append(f"{jokes} post{'s' if jokes > 1 else ''} read as joking/sarcasm and set aside (not counted as low).")
    if top:
        facts.append("Signals seen: " + ", ".join(top) + ".")
    return overall, facts


def radar() -> list[dict]:
    """All friends, sorted most-concerning first, with display-ready text."""
    with _lock:
        rows = []
        for author, friend in _store["friends"].items():
            status = compute_status(friend)
            overall, facts = _explain(friend, status)
            any_acute = status["level"] == "urgent"
            last_ts = max((p["ts"] for p in friend["posts"]), default=0)
            rows.append({
                "author": author,
                "level": status["level"],
                "label": _LABEL[status["level"]],
                "meaning": _MEANING[status["level"]],
                "post_count": len(friend["posts"]),
                "overall": overall,
                "facts": facts,
                # sort_key: most-concerning-first (acute floats to top, else avg
                # mood). last_ts: newest post, for the bot's "latest first" sort.
                "sort_key": -100 if any_acute else status["avg"],
                "last_ts": last_ts,
            })
        rows.sort(key=lambda r: r["sort_key"])
        return rows
