"""LookOutPal, local relay server.

Holds the OpenRouter API key (never ship a key inside the extension), runs the
analysis rubric, drafts outreach messages, and serves the demo feed.

Run:
    set OPENROUTER_API_KEY=sk-or-...     (PowerShell: $env:OPENROUTER_API_KEY="sk-or-...")
    uvicorn main:app --port 8787

Demo feed: http://localhost:8787/demo
"""

import json
import logging
import os
import re
import sys
import time
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from openai import OpenAI
from pydantic import BaseModel, Field, ValidationError

import decide
from rubric import ANALYSIS_RUBRIC, CHEER_PROMPT, DRAFT_PROMPT

# Our log lines use arrows/ellipses (→ … ✉). On a Windows console that defaults
# to cp1252 those raise UnicodeEncodeError, flooding the terminal with tracebacks
# even though responses are fine. Force stdout to UTF-8 (replace, never crash).
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s  %(message)s",
    datefmt="%H:%M:%S",
    stream=sys.stdout,
)
log = logging.getLogger("lookoutpal")


def _snip(text: str, n: int = 70) -> str:
    text = (text or "").replace("\n", " ")
    return text if len(text) <= n else text[:n] + "…"

MODEL = os.environ.get("OPENROUTER_MODEL", "anthropic/claude-sonnet-4.6")
# Multimodal model for posts that carry an image or video thumbnail. Claude Sonnet
# is itself multimodal and reads images, so we reuse it. Override with
# OPENROUTER_VISION_MODEL to use a dedicated vision model.
VISION_MODEL = os.environ.get("OPENROUTER_VISION_MODEL", MODEL)

# The relay holds the OpenRouter API key so it never ships inside the extension.
# Set it via the OPENROUTER_API_KEY env var (see the header of this file). There
# is intentionally no key committed to this repo.
API_KEY = os.environ.get("OPENROUTER_API_KEY", "")

client = OpenAI(
    base_url="https://openrouter.ai/api/v1",
    api_key=API_KEY,
)

app = FastAPI(title="LookOutPal relay")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # hackathon setting; lock down for anything real
    allow_methods=["*"],
    allow_headers=["*"],
)


# ----------------------------------------------------------------------------
# Schemas
# ----------------------------------------------------------------------------

class Comment(BaseModel):
    user: str = "unknown"
    text: str


class Post(BaseModel):
    id: str
    author: str
    caption: str = ""
    comments: list[Comment] = []
    ts: int
    image: str | None = None      # URL of the post's image or video thumbnail
    images: list[str] = []        # all carousel slides (image is the first one)
    media: str | None = None      # "photo" | "video" | "none" | "carousel"


class AnalyzeRequest(BaseModel):
    posts: list[Post]


class FriendSignal(BaseModel):
    post_id: str
    author: str
    ts: int
    caption: str = ""
    mood_score: float = Field(ge=-1.0, le=1.0)
    tone: str  # "genuine" | "joking-hyperbole" | "ambiguous"
    confidence: float = Field(ge=0.0, le=1.0)
    signals: list[str] = []
    mean_comments: list[str] = []
    acute_risk: bool = False
    unrelated: bool = False  # post carries no emotional signal → calm green "Unrelated"
    evidence: str = ""


class AnalyzeResponse(BaseModel):
    results: list[FriendSignal]


# Display-ready payload the extension renders directly (decisions made server-side).
class Flag(BaseModel):
    postId: str
    author: str
    level: str
    evidence: str = ""


class Nudge(BaseModel):
    type: str
    author: str
    evidence: str = ""
    caption: str = ""
    meanComments: list[str] = []


class Status(BaseModel):
    level: str
    avg: float
    count: int


class AnalyzeResult(BaseModel):
    flags: list[Flag] = []
    nudges: list[Nudge] = []
    friend_status: dict[str, Status] = {}


class DraftRequest(BaseModel):
    author: str
    nudge_type: str
    evidence: str = ""
    caption: str = ""
    mean_comments: list[str] = []


class Suggestion(BaseModel):
    channel: str  # "comment" | "dm"
    text: str


class DraftResponse(BaseModel):
    suggestions: list[Suggestion]


class CheerRequest(BaseModel):
    author: str
    caption: str = ""
    image: str | None = None
    comments: list[str] = []


# ----------------------------------------------------------------------------
# LLM helpers
# ----------------------------------------------------------------------------

def _strip_fences(text: str) -> str:
    """Models occasionally wrap JSON in markdown fences despite instructions."""
    match = re.search(r"```(?:json)?\s*(.*?)```", text, re.DOTALL)
    return match.group(1).strip() if match else text.strip()


def call_llm_json(system: str, user_content: str, retry_note: str = "") -> dict:
    """One LLM call expected to return JSON; one retry on parse failure."""
    messages = [
        {"role": "system", "content": system},
        {"role": "user", "content": user_content},
    ]
    if retry_note:
        messages.append({"role": "user", "content": retry_note})

    t0 = time.monotonic()
    log.info(f"   … calling {MODEL} (text){' [retry]' if retry_note else ''}")
    response = client.chat.completions.create(
        model=MODEL,
        messages=messages,
        temperature=0.3,
        # OpenRouter-specific param (not in the OpenAI SDK signature): enables
        # the model's reasoning mode; the final answer stays in message.content.
        extra_body={"reasoning": {"enabled": True}},
    )
    raw = response.choices[0].message.content or ""
    log.info(f"   … model replied in {time.monotonic()-t0:.0f}s, {len(raw)} chars: {_snip(raw, 80)!r}")
    return json.loads(_strip_fences(raw))


def call_with_retry(system: str, user_content: str) -> dict:
    try:
        return call_llm_json(system, user_content)
    except (json.JSONDecodeError, KeyError):
        return call_llm_json(
            system,
            user_content,
            retry_note="Your previous reply was not valid JSON. Respond ONLY with the JSON object, no prose, no fences.",
        )


def call_vision_json(system: str, text: str, image_url: str, temperature: float = 0.6) -> dict:
    """One multimodal call (text + a single image) expected to return JSON.
    Used by /cheer so reply ideas can reference what's actually in the photo."""
    content = [
        {"type": "text", "text": text},
        {"type": "image_url", "image_url": {"url": image_url}},
    ]
    messages = [
        {"role": "system", "content": system},
        {"role": "user", "content": content},
    ]
    t0 = time.monotonic()
    log.info(f"   … calling {VISION_MODEL} (vision, 1 image)")
    response = client.chat.completions.create(
        model=VISION_MODEL,
        messages=messages,
        temperature=temperature,
        extra_body={"reasoning": {"enabled": True}},
    )
    raw = response.choices[0].message.content or ""
    log.info(f"   … model replied in {time.monotonic()-t0:.0f}s, {len(raw)} chars: {_snip(raw, 80)!r}")
    return json.loads(_strip_fences(raw))


def call_vision(posts: list[Post]) -> dict:
    """Multimodal analysis: text payload + each post's image/video thumbnail.

    The image URLs are passed straight to the provider, which fetches them, we
    never download the images ourselves. The model is told which image belongs
    to which post_id so it can fold visual cues into that post's analysis.
    """
    text_payload = json.dumps(
        [p.model_dump(exclude={"image", "images"}) for p in posts], ensure_ascii=False
    )
    content: list[dict] = [
        {
            "type": "text",
            "text": (
                "Analyze these posts. Some include attached image(s) or a video "
                "thumbnail below; fold what you see in the media into that post's "
                "analysis. A post may have MULTIPLE slides (a carousel), consider "
                "all of them together.\n\nPOSTS:\n" + text_payload
            ),
        }
    ]
    n_imgs = 0
    for p in posts:
        imgs = p.images or ([p.image] if p.image else [])
        kind = p.media or "photo"
        for idx, url in enumerate(imgs):
            n_imgs += 1
            if len(imgs) > 1:
                tag = f"Media for post_id {p.id} (slide {idx + 1} of {len(imgs)}):"
            elif kind == "video":
                tag = f"Media for post_id {p.id} (a single still frame from a video, not the whole video):"
            else:
                tag = f"Media for post_id {p.id}:"
            content.append({"type": "text", "text": tag})
            content.append({"type": "image_url", "image_url": {"url": url}})

    messages = [
        {"role": "system", "content": ANALYSIS_RUBRIC},
        {"role": "user", "content": content},
    ]
    t0 = time.monotonic()
    log.info(f"   … calling {VISION_MODEL} (vision, {n_imgs} image(s))")
    response = client.chat.completions.create(
        model=VISION_MODEL,
        messages=messages,
        temperature=0.3,
        extra_body={"reasoning": {"enabled": True}},
    )
    raw = response.choices[0].message.content or ""
    log.info(f"   … vision replied in {time.monotonic()-t0:.0f}s, {len(raw)} chars: {_snip(raw, 80)!r}")
    return json.loads(_strip_fences(raw))


# ----------------------------------------------------------------------------
# Endpoints
# ----------------------------------------------------------------------------

def _analyze_posts(posts: list[Post]) -> list[FriendSignal]:
    """Run the model on a batch and return cleaned per-post signals (no memory,
    no decisions, that's decide.py). Raises HTTPException on model failure."""
    has_media = any(p.image or p.images for p in posts)
    log.info("─" * 64)
    log.info(f"ANALYZE  ←  {len(posts)} data point(s)   path={'VISION' if has_media else 'text'}   model={VISION_MODEL if has_media else MODEL}")
    for p in posts:
        # DMs are a whole conversation, not a post — log them as their own thing.
        if (p.media or "").startswith("dm"):
            n_img = len(p.images or ([p.image] if p.image else []))
            log.info(f"   ✉ DM    @{p.author:<16} [chat]  {n_img} shared image(s)")
            for ln in (p.caption or "").splitlines()[:14]:
                log.info(f"       │ {ln[:150]}")
            continue
        tag = "[img]" if p.image else "     "
        log.info(f"   • @{p.author:<16} {tag} {_snip(p.caption)!r}  ({len(p.comments)} comments)")
        for c in p.comments:
            snippet = (c.text or "").replace("\n", " ")[:150]
            log.info(f"       ↳ {c.user}: {snippet!r}")

    started = time.monotonic()
    try:
        if has_media:
            # Vision path: route the whole batch through the multimodal model so
            # it can see the photos/video frames. Falls back to text-only if the
            # vision model errors (free models are flaky).
            try:
                data = call_vision(posts)
            except Exception as exc:
                log.warning(f"   vision call failed ({exc}); falling back to text-only")
                payload = json.dumps(
                    [p.model_dump(exclude={"image", "images"}) for p in posts], ensure_ascii=False
                )
                data = call_with_retry(ANALYSIS_RUBRIC, payload)
        else:
            payload = json.dumps(
                [p.model_dump(exclude={"image", "images"}) for p in posts], ensure_ascii=False
            )
            data = call_with_retry(ANALYSIS_RUBRIC, payload)
        parsed = AnalyzeResponse.model_validate(data)
    except (json.JSONDecodeError, ValidationError) as exc:
        log.error(f"   ✗ model returned unusable output after {time.monotonic()-started:.0f}s: {exc}")
        raise HTTPException(502, f"Model returned unusable output: {exc}") from exc
    except Exception as exc:
        log.error(f"   ✗ model call failed after {time.monotonic()-started:.0f}s: {type(exc).__name__}: {exc}")
        raise HTTPException(502, f"Model call failed: {type(exc).__name__}: {exc}") from exc

    # Trust but verify: re-attach post metadata from the request so a confused
    # model can't misattribute a signal to the wrong friend/post.
    by_id = {p.id: p for p in posts}
    cleaned = []
    for r in parsed.results:
        src = by_id.get(r.post_id)
        if src is None:
            log.warning(f"   ? result for unknown post_id {r.post_id!r}, dropped")
            continue
        r.author = src.author
        r.ts = src.ts
        r.caption = src.caption
        cleaned.append(r)

    log.info(f"ANALYZE  →  {len(cleaned)} result(s) in {time.monotonic()-started:.0f}s")
    for r in cleaned:
        log.info(
            f"   → @{r.author:<16} mood={r.mood_score:+.2f} tone={r.tone:<17} "
            f"acute={str(r.acute_risk):<5} conf={r.confidence:.2f} | {_snip(r.evidence, 50)}"
        )
    return cleaned


@app.post("/analyze", response_model=AnalyzeResult)
def analyze(req: AnalyzeRequest) -> AnalyzeResult:
    """Scrape-in, decisions-out. The extension sends posts and gets back exactly
    what to render: flags, nudges, and per-friend status. All memory, dedup,
    flag bucketing, nudge rules, and cooldowns live in decide.py now."""
    if not API_KEY:
        raise HTTPException(500, "OPENROUTER_API_KEY is not set")
    if not req.posts:
        return AnalyzeResult()

    # Only spend a model call on posts (or carousel slides) we haven't analyzed.
    to_analyze = decide.plan(req.posts)
    results = _analyze_posts(to_analyze) if to_analyze else []
    payload = decide.process(req.posts, to_analyze, results)
    return AnalyzeResult(**payload)


@app.get("/friend/{author}")
def friend_status(author: str) -> dict:
    """Current status for one friend → on-page name/profile/story badges."""
    return {"status": decide.status_for(author)}


@app.get("/radar")
def radar() -> dict:
    """Display-ready radar for the popup (sorted, with the 'why' text)."""
    return {"friends": decide.radar()}


class FeedbackRequest(BaseModel):
    author: str


@app.post("/feedback")
def feedback(req: FeedbackRequest) -> dict:
    """'Not helpful', raises every nudge threshold for this friend."""
    decide.record_feedback(req.author)
    return {"ok": True}


@app.post("/wipe")
def wipe() -> dict:
    """Clear all stored friend memory (the popup's wipe button)."""
    decide.wipe()
    return {"ok": True}


@app.post("/draft", response_model=DraftResponse)
def draft(req: DraftRequest) -> DraftResponse:
    if not API_KEY:
        raise HTTPException(500, "OPENROUTER_API_KEY is not set")

    payload = json.dumps(req.model_dump(), ensure_ascii=False)
    try:
        data = call_with_retry(DRAFT_PROMPT, payload)
        return DraftResponse.model_validate(data)
    except (json.JSONDecodeError, ValidationError) as exc:
        raise HTTPException(502, f"Model returned unusable output: {exc}") from exc


@app.post("/cheer", response_model=DraftResponse)
def cheer(req: CheerRequest) -> DraftResponse:
    """3 warm, encouraging reply options for a friend's post, powers the bot
    button next to each on-page flag. Uses the post's image when present so the
    suggestions can reference what's actually shown."""
    if not API_KEY:
        raise HTTPException(500, "OPENROUTER_API_KEY is not set")
    log.info(f"CHEER    ←  @{req.author}  {_snip(req.caption)!r}  img={'yes' if req.image else 'no'}")
    payload = json.dumps(
        {"author": req.author, "caption": req.caption, "comments": req.comments},
        ensure_ascii=False,
    )
    try:
        if req.image:
            try:
                data = call_vision_json(
                    CHEER_PROMPT,
                    "Write encouraging reply options for this friend's post. The "
                    "post (and its image) is below.\n\nPOST:\n" + payload,
                    req.image,
                )
            except Exception as exc:
                log.warning(f"   cheer vision failed ({exc}); falling back to text-only")
                data = call_with_retry(CHEER_PROMPT, payload)
        else:
            data = call_with_retry(CHEER_PROMPT, payload)
        result = DraftResponse.model_validate(data)
        log.info(f"CHEER    →  {len(result.suggestions)} suggestion(s)")
        return result
    except (json.JSONDecodeError, ValidationError) as exc:
        raise HTTPException(502, f"Model returned unusable output: {exc}") from exc
    except Exception as exc:
        raise HTTPException(502, f"Model call failed: {type(exc).__name__}: {exc}") from exc


@app.get("/health")
def health() -> dict:
    return {"ok": True, "model": MODEL, "key_set": bool(API_KEY)}


# Demo feed (synthetic friend group) at /demo
demo_dir = Path(__file__).parent / "demo"
app.mount("/demo", StaticFiles(directory=demo_dir, html=True), name="demo")

# Landing page at the relay root. Mounted LAST so every explicit API route and the
# /demo mount above take precedence; this catches "/" and its assets.
landing_dir = Path(__file__).parent / "landing"
app.mount("/", StaticFiles(directory=landing_dir, html=True), name="landing")
