# AGENT.md — Developer & Coding Agent Catch-Up Guide

This file is the canonical technical reference for **`daily-news-agent`** (`yltyadi/daily-news-agent`). Read this first in any fresh coding session to immediately understand the architecture, conventions, data flows, external integrations, and invariants without needing prior chat history.

---

## 1. What This Project Does

An autonomous, Kazakhstan-focused daily & monthly news intelligence system with four connected layers:

1. **Daily & Monthly News Pipeline (`src/`, Python 3.12+, Google Gemini):**
   - Scrapes **59 public Telegram channels** (`https://t.me/s/<channel>`, no personal TG account required) + **Gmail IMAP** over the last 24 hours.
   - Hydrates nested links (depth 1: `akorda.kz`, `telegra.ph`, media articles, embedded TG posts) and deduplicates bilingual KZ/RU pairs + cross-channel reposts before sending to LLMs.
   - Runs a 3-stage structured-output Gemini pipeline across **10 industry categories** (`skills/*.md`), publishes to **Telegraph Instant View** (`telegra.ph`), sends a summary card via **Telegram Bot** (`@dy_daily_news_digest_bot`), sends a full **HTML Email** via Gmail SMTP, and archives structured JSON to `data/daily_digests/digest_YYYY-MM-DD.json`.
   - Monthly run (1st of each month, 09:00 `Asia/Almaty`) reads the archived daily JSONs and generates a macro strategic report.
2. **1-Click Saved News & Ideas Knowledge Base (`src/bookmarks.py`):**
   - Every topic in Telegraph has `📌 Сохранить #N` (`?start=save_YYYYMMDD_slug_idx`), and every idea in *Автоматизация* and *Локализация* has clickable source links + `💡 Сохранить идею #N` (`?start=saveidea_YYYYMMDD_slug_idx`).
   - Users can send any follow-up text message in the bot chat to attach a personal note (`user_note`) to the last saved item/idea.
   - Maintains two live Telegraph pages (`📌 База Новостей` and `💡 База Идей`) backed by `data/saved_bookmarks.json`.
3. **Remote MCP Server for Claude (`mcp-server/src/index.js`, Cloudflare Workers):**
   - Stateless, zero-dependency Streamable HTTP MCP server (`POST /mcp`) connected in Claude as **`Daily News MCP`**.
   - Exposes 3 token-efficient tools (`get_digests_since`, `get_story_details`, `get_saved_bookmarks`) reading directly from `yltyadi/daily-news-agent@main` on GitHub so the user can update their private live Strategy document inside Claude on demand by typing **`Обнови`**.
4. **Mac/PC Browser Web Reader (`mcp-server/src/index.js`):**
   - Built into the same Cloudflare Worker (`GET /brief`, `GET /brief/YYYY-MM-DD`, `GET /bookmarks`, `GET /ideas`) so desktop/MacBook users in Kazakhstan can read the complete single-page digest in Safari/Chrome even when local ISPs block `telegra.ph` directly.

---

## 2. Architecture & Data Flow

```text
cron-job.org (POST workflow_dispatch)
  ├─ 19:00 Asia/Almaty daily   ──► .github/workflows/daily_brief.yml (--mode daily)
  ├─ 09:00 1st monthly         ──► .github/workflows/daily_brief.yml (--mode monthly)
  └─ manual / on-demand        ──► .github/workflows/daily_brief.yml (--mode bookmarks)
                                          │
                                          ▼
          ┌────────────────────────────────────────────────────────────┐
          │ src/main.py                                                │
          │  0. sync_telegram_bookmarks_once() (getUpdates + backfill) │
          │  1. src/collectors.py: 59 TG channels + Gmail IMAP (24h)   │
          │     + depth-1 article hydration + KZ/RU & cross-ch dedup   │
          │  2. src/agents.py:                                         │
          │     Stage 1: gemini-3.1-flash-lite Router (40 items/batch) │
          │     Stage 2: 10x gemini-3.8-flash Category Agents + skills │
          │              (priority zero-loss check + idea src resolver)│
          │     Stage 3: gemini-3.8-flash Cross-Links Meta-Agent       │
          │  3. src/publisher.py:                                      │
          │     - Telegraph multi-part Instant View (<=48KB/chunk)     │
          │     - Telegram Bot card (link_preview_options + Web URL)   │
          │     - Gmail HTML digest (text-only sources for anti-spam)  │
          │     - Archive JSON -> data/daily_digests/digest_YYYY-MM-DD │
          │       (auto-prunes files older than 45 days)               │
          └────────────────────────────────────────────────────────────┘
                                          │ git commit & push [skip ci]
                                          ▼
                   GitHub: yltyadi/daily-news-agent (main)
                     ├─ data/daily_digests/digest_YYYY-MM-DD.json
                     ├─ data/saved_bookmarks.json
                     └─ data/usage_history.json
                                          │ raw.githubusercontent.com + Contents API
                                          ▼
                   Cloudflare Worker (mcp-server/src/index.js)
                     ├─ POST /mcp        ──► Claude ("Daily News MCP" -> live Strategy doc)
                     ├─ GET  /brief      ──► Single-page HTML digest (Mac/PC, no telegra.ph)
                     ├─ GET  /bookmarks  ──► Saved News HTML reader
                     ├─ GET  /ideas      ──► Saved Ideas HTML reader (with clickable links)
                     └─ GET  /           ──► JSON health check
```

---

## 3. Repository File Map

| Path | Responsibility |
|---|---|
| `config.yaml` | Schedule, LLM models/pricing, 59 TG channels, 4 priority channels, Gmail settings, delivery toggles, 10 category definitions + subsections + `ideas_section_title`. |
| `src/main.py` | CLI entrypoint (`--mode daily\|monthly\|bookmarks`, `--hours`, `--days`, `--dry-run`, `--republish-latest`, `--sync-bookmarks`, `--listen-bot`, `--max-minutes`). |
| `src/config.py` | Pydantic `AppConfig` loading `config.yaml` + `.env` secrets (`_clean_env_secret` filters `.env.example` placeholders). |
| `src/models.py` | Pydantic schemas (`RawItem`, `SourceRef`, `RouterBatchResponse`, `SynthesizedTopic`, `AutomationIdea`, `CategoryAgentResponse`, `CrossLinksAgentResponse`, `DailyBrief`, `MonthlyBrief`) + shared `resolve_idea_sources()`. |
| `src/collectors.py` | Async Telegram web scraper (`t.me/s/`), depth-1 article hydration (`_fetch_article_cached`), bilingual KZ/RU + cross-channel dedup, Gmail IMAP collector. |
| `src/agents.py` | `NewsAgentPipeline` (Google `genai` structured JSON output, concurrency semaphore, Stage 1 router, Stage 2 parallel category agents with chunking & priority zero-loss recovery, `_attach_sources_to_ideas`, Stage 3 cross-links, monthly agent). |
| `src/publisher.py` | Digest JSON archiving & 45-day pruning, Telegraph multi-part publishing with `FLOOD_WAIT` retry, Telegram Bot HTML cards (`_assemble_safe_telegram_html`, `link_preview_options`, optional `WEB_READER_BASE_URL`), Gmail HTML/SMTP sender, Markdown renderer. |
| `src/bookmarks.py` | Telegram `getUpdates` bookmark/idea handler, `data/saved_bookmarks.json` persistence (scrubbing `telegraph_access_token`), `backfill_saved_idea_sources()`, Saved News & Saved Ideas Telegraph pages, optional 24/7 polling loop (`--listen-bot`). |
| `src/cost_tracker.py` | Per-call Gemini token/cost accounting (input, cached input, output + thinking tokens) persisted to `data/usage_history.json` with 24h / 7d / 30d / all-time rollups. |
| `skills/*.md` | System prompts per category (`01_energetika.md` .. `10_lokalizatsiya.md`), `99_cross_links.md`, `100_monthly_summary.md`. |
| `.github/workflows/daily_brief.yml` | Single `workflow_dispatch` workflow (`daily`, `monthly`, `bookmarks`), uploads `output/*.md` artifact, commits `data/` back to `main` with `[skip ci]`. |
| `mcp-server/src/index.js` | Standalone zero-dependency Cloudflare Worker (v2.1.0): Streamable HTTP MCP (`/mcp`) + HTML Web Reader (`/brief`, `/bookmarks`, `/ideas`). |
| `mcp-server/wrangler.toml` | Cloudflare Worker config (`GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_BRANCH`). |
| `mcp-server/package.json` | Dev script + `wrangler` dependency (note Node >=22.12 requirement for `wrangler@4`). |
| `mcp-server/CLAUDE_STRATEGY_SETUP.md` | User-facing Russian setup guide for Cloudflare Worker, Claude connector (`Daily News MCP`), and the 1-word `Обнови` strategy workflow. |
| `data/daily_digests/` | Daily digest JSON archives (`digest_YYYY-MM-DD.json`, rolling 45-day retention). |
| `data/saved_bookmarks.json` | Persistent user bookmarks (`items`) & saved ideas (`idea_items`), bot username, Telegraph page URLs/paths, `last_update_id`. Never stores `telegraph_access_token`. |
| `data/usage_history.json` | Historical LLM token & USD cost log across runs. |
| `output/` | Gitignored local Markdown renders (`brief_YYYY-MM-DD.md`, `monthly_YYYY-MM.md`, `saved_bookmarks.md`). |

---

## 4. Categories, Priority Channels & Ideas

10 categories defined in `config.yaml` (in publication order):

| Slug | Title | Skill File | Special Behavior |
|---|---|---|---|
| `politika` | 🏛️ Политика | `skills/09_politika.md` | Subsections (`🇰🇿 Казахстан`, `🌏 Центральная Азия`, `🌍 Мир`); priority default for `aqorda_resmi`, `KZgovernment`. |
| `energetika` | ⚡ Энергетика | `skills/01_energetika.md` | — |
| `voda` | 💧 Вода | `skills/02_voda.md` | — |
| `lokalizatsiya` | 🏭 Локализация и производство в РК | `skills/10_lokalizatsiya.md` | Priority default for `minpromstroykz`; emits `automation_ideas` under `💡 Идеи и тенденции локализации в РК`. |
| `avtomatizatsiya` | 🤖 Автоматизация (промышленность и идеи) | `skills/04_avtomatizatsiya.md` | Emits `automation_ideas` under `💡 Прикладные идеи для автоматизации`. |
| `it` | 💻 IT (общая глобальная движуха) | `skills/03_it.md` | — |
| `finansy` | 📈 Финансы (акции, МФЦА, инвестирование) | `skills/05_finansy.md` | Priority default for `nationalbankkz`. |
| `nalogi` | 🧾 Налоги (законодательство и практика) | `skills/06_nalogi.md` | — |
| `yuridicheskie` | ⚖️ Юридические изменения в законодательстве | `skills/07_yuridicheskie.md` | — |
| `svyaz_transport` | 📡 Связь и транспорт | `skills/08_svyaz_transport.md` | — |

### Source Links on Ideas (`AutomationIdea.sources`)
- Both `AutomationIdea` (`src/models.py`) and `SavedIdeaBookmark` (`src/bookmarks.py`) store `sources: list[SourceRef]` alongside `inspired_by_source: str`.
- LLM prompts instruct filling `sources` with exact `label` + `url` and writing human-readable text (never raw `tg_...` IDs) in `inspired_by_source`.
- **Deterministic fallback (`resolve_idea_sources` in `src/models.py`):** Even if an LLM omits `sources` or emits raw IDs (`tg_channel_12345`, `@channel_12345`, `channel_12345`, `@channel #12345`, or only `@channel`), `resolve_idea_sources()` deterministically resolves clickable `https://t.me/...` URLs via regex + raw-item/topic matching. Used in Stage 2 (`src/agents.py`), Monthly (`src/agents.py`), Telegraph/Markdown/Email rendering (`src/publisher.py`), bookmark saving & backfilling (`src/bookmarks.py`), and mirrored in JS (`resolveIdeaSourcesJs`) inside `mcp-server/src/index.js`.

---

## 5. Environment Variables & GitHub Secrets

Local secrets live in `.env` (gitignored); production secrets live in **GitHub Repository Settings → Secrets → Actions**:

| Variable | Required | Purpose |
|---|---|---|
| `GEMINI_API_KEY` | Yes | Google Gemini API key (`google-genai` SDK). |
| `TG_BOT_TOKEN` | Yes (for TG) | Isolated `@BotFather` bot token (`@dy_daily_news_digest_bot`). |
| `TG_CHAT_ID` | Yes (for TG) | Target user chat ID. |
| `GMAIL_USER` | Optional | Dedicated agent Gmail account for IMAP input + SMTP output. |
| `GMAIL_APP_PASSWORD` | Optional | 16-char Google App Password. |
| `RECIPIENT_EMAIL` | Optional | Target inbox for HTML digest (defaults to `GMAIL_USER`). |
| `TELEGRAPH_ACCESS_TOKEN` | Recommended | Reuses one Telegraph account across CI runs so permanent Saved News / Saved Ideas pages can be edited in place. Never stored in `data/saved_bookmarks.json`. |
| `WEB_READER_BASE_URL` | Optional | Base URL of the deployed Cloudflare Worker (e.g., `https://daily-news-mcp.<subdomain>.workers.dev`). When set, Telegram messages include `🌐 ОТКРЫТЬ В БРАУЗЕРЕ (Mac / ПК — без блокировок)` links pointing to `/brief/YYYY-MM-DD`, `/bookmarks`, `/ideas`. |
| `GITHUB_TOKEN` *(Worker env only)* | Optional | Only needed on Cloudflare Worker if the GitHub repo is ever made private or hits unauthenticated GitHub API rate limits (60 req/hr). |

---

## 6. MCP Server & Claude Strategy Workflow

- **Deployed on:** Cloudflare Workers Free (100,000 req/day, `$0.00`).
- **Claude Connector Name:** `Daily News MCP` → `https://daily-news-mcp.<subdomain>.workers.dev/mcp`.
- **3 Stateless Tools:**
  1. `get_digests_since(after_date?, detail?, max_days?)` — Chronological oldest → newest. First run (no `after_date`) returns all digests; subsequent runs return only dates strictly `> after_date`. Auto mode: `headlines` for `<=7` days, compact `summary` (~2K chars/day) for `>7` days. Paginated at 35 days (`MAX_SUMMARY_BATCH = 35`, hard cap `40`, `headlines` cap `10`) to stay safely under Cloudflare Workers Free's **50 subrequest/invocation limit**.
  2. `get_story_details(items)` — Up to 12 items per batch supporting `{date, query}` (Russian stem-aware match), `{date, category, index}`, or `{date, category}`.
  3. `get_saved_bookmarks(after_date?, include_ideas?)` — Filters where `digest_date > after_date` OR `saved_at[:10] > after_date` so newly pinned bookmarks from slightly older digests are never missed.
- **User's Claude Workflow:**
  - The user maintains a live collaborative **Claude Document** (e.g. `KGS — стратегия развития в РК 2027-2029`) built on the owner's handwritten notes ("gold standard").
  - Strategy update rules + last processed digest date (`Последнее обновление по дайджестам: YYYY-MM-DD`) are stored directly in the footer of that Claude document (no database on the MCP server).
  - Gold-standard rule: one-off news only enriches/strengthens the strategy; proposing changes to the core standard itself is allowed **only** for sustained state economic policy trends confirmed over **several months to a year**, always requiring explicit owner approval.
  - On-demand trigger (monthly, quarterly, or any time): user simply types **`Обнови`** in the chat → reviews 3–8 proposed additions → replies **`Да`**.

---

## 7. Local Development & Testing Commands

```bash
# Python environment (macOS local venv)
source .venv/bin/activate

# Syntax / compile check
.venv/bin/python -m py_compile src/*.py

# Dry-run daily pipeline (calls Gemini, writes output/brief_YYYY-MM-DD.md, does NOT send TG/Email)
.venv/bin/python -m src.main --mode daily --dry-run

# Run full daily or monthly pipeline
.venv/bin/python -m src.main --mode daily
.venv/bin/python -m src.main --mode monthly

# Free ($0.00) operational commands:
.venv/bin/python -m src.main --sync-bookmarks     # Process TG bookmark/idea clicks + backfill sources + update Telegraph
.venv/bin/python -m src.main --republish-latest   # Republish latest digest JSON to Telegraph/TG/Email (no LLM)
.venv/bin/python -m src.main --listen-bot         # Real-time local bookmark polling loop

# Deploy Cloudflare Worker:
# Note: Local Mac has Node v20.11.1 while wrangler@4 needs Node >=22.12.
# Fastest deploy (no Node upgrade needed): copy file to clipboard and paste in Cloudflare Dashboard -> Edit code -> Deploy:
pbcopy < mcp-server/src/index.js
# Or with Node >=22 (after `brew install node`):
cd mcp-server && npm install && npx wrangler login && npm run deploy
```

---

## 8. Critical Invariants & Gotchas (Do Not Break!)

1. **Why Telegraph fails on MacBook in Kazakhstan (while opening on Phone):**
   - Phone Telegram opens `telegra.ph` via **native Instant View** (proxied through Telegram's MTProto cloud), bypassing Kazakhstani ISP blocking of `telegra.ph`.
   - On MacBook, clicking the inline `<a href="https://telegra.ph/...">` link (or using Telegram Web / non-native Telegram Desktop) opens Safari/Chrome directly to `telegra.ph`, which local ISPs block/throttle without VPN.
   - Mitigations in place:
     - Telegram bot messages explicitly pin `link_preview_options: {"is_disabled": False, "url": brief.telegraph_url}` so the **Instant View** preview button appears at the bottom of the message in native Telegram for macOS.
     - Cloudflare Worker serves a single-page HTML reader at `/brief`, `/brief/YYYY-MM-DD`, `/bookmarks`, `/ideas` — set `WEB_READER_BASE_URL` to surface it directly in every Telegram bot card.
2. **Gmail Anti-Spam Rule (`src/publisher.py` `render_html_email`):**
   - Do **NOT** put clickable `t.me` or `telegra.ph` `<a href>` hyperlinks inside Gmail HTML digests; Google flags emails from newer accounts containing `t.me`/`telegra.ph` links as suspicious. Keep email sources as bold plain-text labels.
3. **Never Commit Secrets into `data/saved_bookmarks.json`:**
   - `save_bookmarks_store()` explicitly scrubs `payload["telegraph_access_token"] = ""` before writing to disk. Preserve this invariant.
4. **Cloudflare Workers Free 50-Subrequest Cap:**
   - Every `fetch()` inside `mcp-server/src/index.js` counts toward Cloudflare Free's 50-subrequest limit per request (`1` GitHub Contents API call + `N` digest JSON fetches). Keep `MAX_SUMMARY_HARD_CAP <= 40` unless replaced by a single pre-aggregated index file.
5. **Cross-Day & Intra-Day Deduplication:**
   - `src/main.py` passes the last 2 days' headlines (up to 220) into Stage 2 category agents (`already_covered_headlines`). Large categories (`>75` items or `>160K` chars) split into 2 chunks where Chunk 1's headlines are passed to Chunk 2, and priority recovery checks ID/URL/token overlap (`_find_matching_topic`) before calling the LLM to avoid duplicating priority stories.
6. **Telegraph 64 KB Page Limit:**
   - `_publish_nodes_to_telegraph` publishes single-page if `<= 55 KB`, else chunks at `48 KB` creating pages in reverse order (`N..1`) so Part 1 immediately has links to Parts `2..N`, then edits Parts `2..N` with full top TOC + bottom prev/next navigation and automatic `FLOOD_WAIT` backoff.
7. **GitHub Actions Triggering:**
   - `.github/workflows/daily_brief.yml` intentionally uses `workflow_dispatch` ONLY (triggered on exact wall-clock seconds by `cron-job.org`), not GitHub's native `schedule:` cron (which drifts by 10–60+ minutes).
8. **Backward Compatibility with Historical Digests:**
   - Old files in `data/daily_digests/` (prior to Dec 1, 2026) do not have `sources` on `automation_ideas`. All new fields on `DailyBrief`, `AutomationIdea`, and `SavedIdeaBookmark` MUST have safe defaults (`default_factory=list`, `default=""`) so old JSON files always validate cleanly.
