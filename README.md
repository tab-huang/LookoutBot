# 💛 LookOutPal

**An AI companion that scrolls with you, and nudges *you* when a friend might be struggling.**

As you browse your feed, LookOutPal reads the same posts you see and notices what a
really attentive friend would notice: a buddy getting torn apart in the comments,
a friend whose posts have been quietly getting darker for a month, the one who
keeps "joking" about being exhausted. Then it does the one thing no surveillance
system does, it tells **only you**, shows you **why**, and **helps you find the
words** to reach out.

> **The golden rule:** It sees only what you already see. It talks only to you.
> It never messages your friend, never reports to anyone, never diagnoses.

See [PLAN.md](PLAN.md) for the full product plan, ethics guardrails, and roadmap.

---

## What's in this repo

```
extension/   Chrome extension (Manifest V3)
  content.js     reads the feed DOM, renders nudges
  background.js  trend memory + nudge decision logic
  popup.*        status panel: friends radar, settings, wipe-all-data
relay/       Local Python server
  main.py        /analyze and /draft endpoints (OpenRouter), serves the demo
  rubric.py      the analysis prompt, sarcasm-aware signal taxonomy
  demo/          synthetic Instagram-style feed for safe demos
```

## Setup (5 minutes)

### 1. Start the relay

```powershell
cd relay
pip install -r requirements.txt
uvicorn main:app --port 8787
```

A test key is currently hardcoded in `main.py` and the default model is
`nex-agi/nex-n2-pro:free` (reasoning enabled). Override either with the
`OPENROUTER_API_KEY` / `OPENROUTER_MODEL` env vars. **Rotate the hardcoded key
before sharing or publishing this repo.**

Check it's alive: http://localhost:8787/health

### 2. Load the extension

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. **Load unpacked** → select the `extension/` folder

### 3. Run the demo

Open **http://localhost:8787/demo** and scroll slowly. You're scrolling a
synthetic friend group (no real people):

| Friend | What happens |
|---|---|
| `lena_runs` | Totally fine, no nudges (control) |
| `dev_marco` | "i want to DIE this calc final 💀💀", dark humor, correctly **ignored** (sarcasm control) |
| `mia.paints` | Repeated self-deprecation → gentle "a genuine compliment might land well" nudge |
| `jakey_b` | Mean-comment pile-on at his open mic post → "counter it with support" nudge |
| `sam_climbs` | 7 weeks of slow drift (late-night posts, withdrawal, soft disclosures) → check-in nudge… and his final post triggers the full-screen **crisis flow** with 988 |

Click **"Help me respond"** on any nudge to get 2–3 drafted comments/DMs you can
copy, edit, and send yourself.

It also runs on **instagram.com** (the content script uses best-effort DOM
heuristics, Instagram changes its markup regularly, so expect to tune the
selectors in `extension/content.js` → `extractInstagram`).

## How it works

```
feed DOM ──content script──▶ background worker ──▶ localhost relay ──▶ OpenRouter LLM
  (posts batched as            (per-friend trend      (holds API key,      (classifies mood,
   you scroll)                  memory, decides        runs the rubric)     tone, signals,
                                nudges, local only)                         mean comments)
```

- **Sarcasm-aware:** every post gets a tone label (`genuine` / `joking-hyperbole` /
  `ambiguous`) with confidence. Ambiguous reads count quietly toward trends but
  never trigger anything alone. Crisis alerts require genuine tone + high confidence.
- **Trends over single posts:** drift nudges need 4+ genuinely-low posts spanning
  10+ days. One sad post is being human.
- **Privacy:** post text is analyzed then discarded. Only derived scores/signals
  are kept, in `chrome.storage.local` on your machine. One tap wipes everything.
- **Feedback loop:** "Not helpful" raises that friend's nudge thresholds.

## Honest limitations

- Not a diagnostic or safety tool. It will miss people (not everyone posts their
  pain) and occasionally flag the fine (dismissal is one tap).
- Linguistic signals vary across cultures, dialects, and slang, validation
  across those is roadmap, not solved.
- Posts are sent to a cloud LLM via OpenRouter for analysis. For a real product:
  disclose this clearly, consider local models, and review platform ToS.
- **If you ever believe someone is in immediate danger, call 911. In the US,
  anyone can call or text 988 (Suicide & Crisis Lifeline) anytime.**
