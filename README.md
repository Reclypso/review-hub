# Review Hub

Reclypso's decision console: https://reclypso.github.io/review-hub/

A static site with no build step. GitHub Pages serves these files as they are.

| File | What it holds | Who writes it |
|---|---|---|
| `data/reviews.json` | Cards, reports and questions | Nate / Opus, through git |
| `data/responses.json` | Answers, notes and statuses, keyed by card `id` | The site, or Nate through git |
| `index.html`, `styles.css`, `app.js` | The app | Rarely changes |
| `assets/img/` | Screenshots. `thumbs/` holds small previews of the largest ones | Nate / Opus |

**This repository is public.** Never commit keys, tokens, passwords, emails, phone numbers or addresses.

## The rule for bots

Act on a card only when its status in `data/responses.json` is `ready_for_bot` or `approved`. Never act on `drafting` or `needs_review`.

| Status | Meaning |
|---|---|
| `needs_review` | Untouched |
| `drafting` | Reclypso is still working on it. **Do not act** |
| `ready_for_bot` | Answers are final. Start work |
| `approved` | Signed off |
| `done` | Finished. Set by Nate, shown in the Approved / Done tab |

If a question has no answer, that is not a yes. Ask, or treat Opus's pick as a suggestion only.

## Nate's workflow

1. `git pull`, then read `data/responses.json`. If Reclypso isn't using sync, they paste a Ready Pack instead.
2. When you start on a card, edit it in `data/reviews.json`:
   - Set `pickedUpAt` to the current UTC time. Answers from before that time stop counting as new.
   - Set `botStage`, for example `{ "label": "In Progress — Building", "tone": "progress" }`. Use the tone `done` when finished.
3. Change the top-level `updatedAt` in `reviews.json` on every edit. Open tabs use it to offer a reload.
4. Leave `responses.json` alone where you can. If you must change an entry, set its `updatedAt` to now, because the newest `updatedAt` wins on every device.
5. Run the check below, then commit and push.

## Response shape

```json
{
  "card-id": {
    "status": "ready_for_bot",
    "updatedAt": "2026-12-26T20:15:00.000Z",
    "answers": { "single-question": "option-id", "multi-question": ["option-a", "option-b"] },
    "questionNotes": { "single-question": "Optional note on one answer" },
    "notes": "Free text for the whole card",
    "syncedAt": "2026-12-26T20:15:02.000Z"
  }
}
```

## Card shape

```json
{
  "id": "kebab-case-and-never-reused",
  "project": "six-sided-ninja",
  "title": "Six-Sided Ninja — Card Title",
  "status": "needs_review",
  "postedAt": "2026-12-26",
  "source": "Where this came from, and what wasn't checked",
  "summary": { "lead": "One or two sentences.", "stats": [{ "value": "4", "label": "courses" }], "points": ["**Bold start.** Then the detail."] },
  "images": [{ "src": "assets/img/shot.png", "thumb": "assets/img/thumbs/shot.webp", "caption": "…", "alt": "…", "pixelArt": true }],
  "sections": [{ "id": "why", "title": "Why", "tag": "Small", "blurb": "One line.", "blocks": [] }],
  "questions": [{
    "id": "never-rename-once-answered", "source": "Part C, decision 1", "prompt": "…?", "type": "single",
    "hint": "Opus's view", "recommended": ["yes"], "section": "why",
    "options": [{ "id": "yes", "label": "Yes" }, { "id": "other", "label": "Something else", "asksNote": true }]
  }]
}
```

- `status` is only the starting point. Once a card has a response, the response wins.
- `thumb`, `tag`, `hint`, `recommended`, `section`, `stats`, `botStage` and `pickedUpAt` are optional.
- `type` is `single` or `multi`. A `multi` question can set `max`. An option with `exclusive: true` clears the others. `asksNote: true` opens a note field.
- Text supports only `**bold**` and `` `code` ``.

Section blocks:

| `type` | Fields |
|---|---|
| `text` | `text` |
| `heading` | `text` |
| `list` | `items`, optional `ordered` |
| `table` | `columns`, `rows`, optional `caption`. A row can be `{ "tone": "gold", "cells": [] }` |
| `cards` | `items`: `title`, `body`, optional `tag` and `meta` (`label`, `value`) |
| `stats` | `items`: `value`, `label` |
| `callout` | `tone` (`info`, `good`, `warn`), `title`, `text` |
| `quotes` | `items` |

## How sync works

- Every tap and keystroke saves in the browser as a draft straight away.
- Sync is optional. Reclypso can paste a fine-grained GitHub token, limited to this repository with Contents: Read and write. It is kept in that browser only and sent only to this repository's `responses.json` address on `api.github.com`.
- With a token, Ready for Bot, Approve, Pull Back to Draft and Sync Now each commit `responses.json`. The app reads the latest file first, merges card by card, and retries once if someone else wrote in between.
- A sync sends every unsynced card, drafts included, and the repository is public.

## Check before pushing

```sh
node --check app.js && node -e '
const fs = require("fs"), read = f => JSON.parse(fs.readFileSync(f, "utf8"));
const { cards } = read("data/reviews.json"), responses = read("data/responses.json"), bad = [];
const ids = new Set(cards.map(c => c.id));
if (ids.size !== cards.length) bad.push("duplicate card id");
for (const id of Object.keys(responses)) if (!ids.has(id)) bad.push("response without a card: " + id);
for (const c of cards) {
  for (const i of c.images || []) for (const p of [i.src, i.thumb]) if (p && !fs.existsSync(p)) bad.push("missing image: " + p);
  for (const q of c.questions || []) for (const r of q.recommended || []) if (!q.options.some(o => o.id === r)) bad.push("unknown pick: " + c.id + "/" + q.id);
}
console.log(bad.length ? bad.join("\n") : "OK: " + cards.length + " cards, " + cards.reduce((n, c) => n + (c.questions || []).length, 0) + " questions");
process.exit(bad.length ? 1 : 0)'
```

To try it locally, run `python3 -m http.server` here and open http://localhost:8000. Opening the file directly won't load the data.

Inter is bundled under the SIL Open Font License (`assets/fonts/LICENSE-Inter.txt`).
