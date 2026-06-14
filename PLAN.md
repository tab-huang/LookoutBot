# FriendWatch (working name), AI that helps you notice when your friends are struggling
### AI for Good, Project Plan

---

## 1. The Idea

People struggle in plain sight. Your friend posts something a little darker than usual, gets mean comments, slowly stops posting about the things they love, and you scroll right past it, because feeds are designed to make you scroll past things.

**FriendWatch is an AI companion that scrolls with you.** As you browse your feed, it watches for signs that a *friend* might be having a hard time, depression signals, insecurity, mean comments piling up on their posts, and quietly nudges *you*: "Hey, Sam's posts have felt heavier lately. Might be worth a message." It even helps you figure out what to say.

**The golden rule that makes this ethical instead of creepy:** the AI only ever talks to *you*. It never messages your friend, never alerts anyone else, never builds a report. It's not surveillance, it's attention. You could have noticed all of this yourself if you were paying close attention; the AI just pays close attention for you, so you can be the friend you'd want to be.

This rule is also your pitch's superpower. Every judge will ask "isn't this surveillance?" and you'll have a one-sentence answer: *"It sees only what I already see, and it only talks to me."*

---

## 2. What the AI Looks For

Three signal categories, in order of how confidently AI can detect them:

### A. Mean comments / cyberbullying (easiest, most concrete)
The AI reads comments under your friends' posts as you scroll. Insults, pile-ons, mocking, exclusion ("nobody invited you for a reason lol"). This is the most detectable signal, it's right there in text, and the easiest to act on.
- Nudge: *"Sam's getting some harsh comments on this post. A supportive comment or DM from you could really counter that."*

### B. Emotional drift in posts (the core feature)
Research on social media and depression (De Choudhury et al., the CLPsych research community) has identified real linguistic markers:
- More negative emotion words, hopelessness language ("what's the point", "tired of everything")
- Absolutist words ("always", "never", "nobody")
- Heavy first-person focus turning inward
- Posting at 2–4 AM (sleep disruption)
- **Trend matters more than any single post.** One sad post = being human. Four heavy weeks = a pattern worth a check-in.

### C. Insecurity signals
Self-deprecating captions ("I look terrible but whatever"), fishing-for-reassurance posts followed by deletions, comparing themselves negatively to others. Lighter-touch nudges: *"Mia's been pretty down on herself lately, a genuine compliment might land well."*

### D. Acute risk (special case, handled differently)
If a friend's post contains language suggesting they might hurt themselves, the AI does NOT treat it as a gentle nudge. It immediately shows you a serious, full-screen prompt: reach out now, here's what to say, here's the 988 Suicide & Crisis Lifeline (US) to share, and here's guidance on telling a trusted adult if you're a teen. The AI never tries to handle a crisis itself, its whole job is getting a *human* (you) to step in fast.

### The sarcasm problem (and how we beat it)
"I wanna die this homework is so long 💀" is not a crisis, it's how half the internet talks. Naive sentiment analysis flags it; that's exactly the false-positive flood that would make people uninstall. Four defenses, layered:

1. **Tone classification, not just sentiment.** Every post gets labeled `genuine` / `joking-hyperbole` / `ambiguous`, with the rubric containing explicit examples of Gen-Z dark humor, meme speak, and 💀/😭-as-laughter. The model judges tone from the *whole* post, emojis, slang markers, what the post is actually about (homework vs. life).
2. **Per-friend baseline.** If Sam has joked "kill me" about every exam for two years, that's Sam's normal. The trend memory tracks each friend's baseline tone, so the signal is *deviation from their own normal*, not absolute darkness.
3. **Trends, not single posts.** A misread sarcastic post adds one noisy data point that washes out over weeks. Nudges (except acute risk) only ever fire on multi-week patterns, so a single misclassification can't trigger anything.
4. **Ambiguous = count quietly, don't nudge.** Low-confidence reads just increment the trend counter and stay silent. Acute-risk takeover requires `genuine` tone AND high confidence.

One important counterweight: research shows persistent dark "joking" can itself mask real struggle. So constant hopeless humor isn't ignored, it gently raises the slow trend score without ever triggering an alarmist single-post alert. The friend who jokes about dying every single day for a month gets a soft "might be worth checking in," not silence and not sirens.

---

## 3. How It Works (Architecture)

**Form factor: a Chrome browser extension.** This is the key technical decision, and it answers "why can't AI see the screen?" with "it can, and here's the clean way":

- A browser extension doesn't need screenshots or OCR. Its **content script reads the page DOM directly** as you scroll Instagram/X/Facebook web, clean post text, author names, comments, timestamps. More reliable than vision, nearly zero latency, works today with no platform API access.
- Mobile apps are the wrong MVP: iOS doesn't allow background screen reading at all, and Google Play restricts Accessibility-API use. The extension proves the concept; mobile is the "future work" slide.

```
┌──────────────────────────────────────────────────────────┐
│ Content script (runs on instagram.com, x.com, etc.)      │
│ • Observes the feed DOM as you scroll (MutationObserver) │
│ • Extracts: author, post text, comments, timestamp       │
└────────────────────────┬─────────────────────────────────┘
                         ▼
┌──────────────────────────────────────────────────────────┐
│ Analysis (Claude API, structured output)                 │
│ • Classifies each post + its comments:                   │
│   mood signals, insecurity signals, mean comments,       │
│   acute risk flag                                        │
└────────────────────────┬─────────────────────────────────┘
                         ▼
┌──────────────────────────────────────────────────────────┐
│ Local trend memory (browser local storage ONLY)          │
│ • Per-friend rolling signal counts over recent weeks     │
│ • No server database, no accounts of your friends        │
└────────────────────────┬─────────────────────────────────┘
                         ▼
┌──────────────────────────────────────────────────────────┐
│ Nudge UI                                                 │
│ • Gentle toast: "💛 Sam might appreciate hearing from    │
│   you" + WHY (evidence) + suggested ways to help         │
│ • Acute risk → full takeover prompt with 988 + scripts   │
└──────────────────────────────────────────────────────────┘
```

### The LLM pipeline (via OpenRouter)

Use **OpenRouter** as the gateway, one API key, OpenAI-compatible API, and you can swap between models (Claude, GPT, Gemini, Llama, etc.) by changing a string, which is great for comparing accuracy during the hackathon. Request structured JSON and validate it with Pydantic so every analysis returns data the extension can act on:

```python
import os, json
from pydantic import BaseModel
from openai import OpenAI

class FriendSignal(BaseModel):
    author: str
    mood_score: float            # -1.0 (struggling) to 1.0 (thriving)
    tone: str                    # "genuine" | "joking-hyperbole" | "ambiguous"
    confidence: float            # 0.0–1.0; low-confidence reads never nudge
    signals: list[str]           # ["hopelessness_language", "late_night_post"...]
    mean_comments: list[str]     # quoted hostile comments found, if any
    acute_risk: bool             # requires tone=="genuine" + high confidence
    evidence: str                # the phrase(s) that drove this assessment

client = OpenAI(
    base_url="https://openrouter.ai/api/v1",
    api_key=os.environ["OPENROUTER_API_KEY"],
)

response = client.chat.completions.create(
    model="anthropic/claude-sonnet-4.6",   # swap to any OpenRouter model to compare
    messages=[
        {"role": "system", "content": ANALYSIS_RUBRIC},  # includes sarcasm examples
        {"role": "user", "content": scraped_posts_batch},
    ],
    response_format={
        "type": "json_schema",
        "json_schema": {"name": "friend_signal",
                        "schema": FriendSignal.model_json_schema()},
    },
)
result = FriendSignal.model_validate_json(response.choices[0].message.content)
```

Note: structured-output (`json_schema`) support varies by model on OpenRouter, pick one that supports it, or fall back to "respond ONLY with JSON matching this schema" in the prompt + Pydantic validation with one retry on parse failure.

Implementation notes:
- **Batch as you scroll**, collect 5–10 posts, classify in one call, not one call per post.
- **Trend logic lives client-side:** the per-friend rolling history (including each friend's tone baseline for sarcasm calibration) stays in extension local storage. The API sees post text; your servers store nothing about anyone. (For the hackathon you can skip having a server entirely, call the API from a tiny local relay.)
- **A second prompt generates the help**, not just the alert: given the signals, the model drafts 2–3 ways to reach out ("comment something supportive on this post," "DM: 'hey, been thinking about you, wanna call this week?'"). The draft-a-message feature is what turns *noticing* into *fixing*, which is your whole thesis.
- **Cost:** OpenRouter passes through each model's own pricing, a heavy scrolling session (~200 posts ≈ 30K tokens) costs cents on a mid-tier model and fractions of a cent on a small one. Use a strong model for the acute-risk screen and message drafting; you can experiment with a cheaper one for bulk post classification if accuracy holds up in your eval.
- **Evidence always shown.** Every nudge says *why* ("3 comments calling him 'pathetic'", "4th late-night post this week"). Explainable nudges are trustworthy nudges, and demo better.

---

## 4. The "So You Can Fix It" Layer

Detection alone is a sad dashboard. The product is the **help**:

| Situation | What the AI gives you |
|---|---|
| Mean comments on friend's post | One-tap "leave a supportive comment" with a drafted comment; suggestion to DM |
| Multi-week emotional drift | A check-in nudge + 2–3 drafted openers matched to your friendship ("you two joke around, here's a low-pressure version") |
| Insecurity post | Suggested genuine compliment tied to something real they posted before |
| Acute risk | Urgent prompt: reach out NOW + exact words to use + 988 to share + "tell a trusted adult" guidance |
| You ignored 3 nudges about the same friend | Gentle escalation: "You've seen a few of these about Sam. Even 'thinking of you' counts." |

Also include a **"was this helpful?"** button on every nudge. It tunes sensitivity per-friend (some friends are just dramatic posters) and gives you an accuracy story for judges.

---

## 5. Ethics Guardrails (non-negotiable design rules)

1. **Nudges go only to the user.** Never to the friend, never to parents/schools/platforms. The moment it reports to anyone else, it's surveillance.
2. **No diagnosis language, ever.** "Seems to be having a rough stretch", never "shows signs of depression." The AI isn't a clinician and pretending otherwise is both wrong and legally dangerous.
3. **Ephemeral by default.** Post text is analyzed and discarded; only lightweight per-friend signal trends persist, locally, on the user's own machine. One button wipes everything.
4. **It sees what you see.** No logging into friends' accounts, no scraping profiles you didn't visit, no background crawling. The AI's view = your view.
5. **The human does the helping.** The AI drafts and suggests; the user sends. No auto-messaging.
6. **Honest limits on a slide:** it will miss people (not everyone posts their pain), it will sometimes flag the fine (dismissal is one tap), and linguistic signals vary across cultures/dialects/slang, name this as a known limitation and validation roadmap item.

Address these proactively in the pitch. "We thought about how this could go wrong before you asked" is what separates winning AI-for-good projects from sentiment-analysis demos.

---

## 6. MVP Build Plan (hackathon-sized)

**Phase 1, the winning demo (1–2 weekends):**
1. Chrome extension skeleton: content script + MutationObserver on a feed page
2. For the demo, build a **fake social feed page** (a simple local web app styled like Instagram) populated with a synthetic friend group, one friend getting bullied in comments, one drifting down over weeks, several totally fine (controls). *Never demo on real people's real posts.*
3. Claude classification pipeline (structured outputs as above)
4. Local trend store + nudge toasts with evidence
5. "Help me respond", drafted comments/DMs
6. Acute-risk flow → full-screen 988 prompt
7. **Demo script:** scroll the fake feed live. Judges watch the AI ignore the fine friends, flag the bullied one mid-scroll, and surface the slow fader that no human would have caught. End on the crisis flow.

**Phase 2, real-world hardening:**
8. Run the content script on real Instagram/X web (selectors per site)
9. Per-friend sensitivity tuning via the feedback button
10. Synthetic evaluation set: ~50 generated friend timelines (struggling / bullied / fine / noisy / **sarcastic-but-fine** / **dark-humor-masking-real-struggle**), report precision & recall, the two sarcasm categories are where naive sentiment tools fail, so beating them is your headline number

**Phase 3, future work slide:**
11. Mobile (Android accessibility route, with its store-policy caveats), more platforms, multilingual signals, partnership with a school counseling org

### Stack
- **Extension:** plain JS/TS Chrome extension (Manifest V3), MutationObserver, `chrome.storage.local`
- **Relay/backend:** tiny Python FastAPI service holding the OpenRouter key (never ship the key inside the extension), `openai` SDK pointed at the OpenRouter base URL + Pydantic validation
- **Fake feed for demo:** static React page styled like a real feed
- **Models:** via OpenRouter, start with a strong model (e.g. `anthropic/claude-sonnet-4.6`) for everything, then benchmark cheaper models against your synthetic eval set for the bulk classification step

---

## 7. The 60-Second Pitch

> "Half the time someone's struggling, their friends find out too late, not because they don't care, but because feeds train us to scroll past pain. FriendWatch is an AI that scrolls *with* you. It notices what a really attentive friend would notice: the buddy getting torn apart in his comments, the friend whose posts have been quietly getting darker for a month. And then it does the one thing no surveillance system does, it tells *only you*, shows you why, and helps you find the words to reach out. It sees only what you already see. It talks only to you. It exists so that the next time a friend is drowning in plain sight, somebody actually says something."

---

## 8. Open questions to decide as a team
- Name: FriendWatch reads slightly surveillance-y, alternatives: **UpbeatBot**, **Lookout**, **Kindred**, **GoodFriend**, **Undertow**
- Demo platform skin: Instagram-style or X-style fake feed?
- Do you add the self-tracking mode (AI watches *your own* posts too) as a stretch feature, or keep the story purely about friends?
