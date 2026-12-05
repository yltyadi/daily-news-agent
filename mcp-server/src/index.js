/**
 * Daily News Agent — Simple Remote MCP Server for Claude Web (Cloudflare Workers)
 *
 * Stateless, zero-dependency, designed for on-demand runs (weekly, monthly, quarterly, or first run):
 *   1. `get_digests_since`   — First run: all digests. Next runs: only digests after `after_date`
 *                              (read from the user's .docx changelog). Auto-switches between compact
 *                              daily summaries (~2K chars/day) for multi-week windows and headline
 *                              indices for short windows, with safe pagination under Cloudflare's
 *                              50-subrequest Free limit.
 *   2. `get_story_details`   — Pulls full text, figures, and source URLs ONLY for selected stories
 *                              (by exact date/category/index, by date + keyword query, or by date + category).
 *   3. `get_saved_bookmarks` — Pulls the user's Telegram-pinned stories & ideas (optionally after `after_date`).
 *
 * Confidential strategy .docx files NEVER touch this server — they stay inside the user's Claude chat.
 */

const SERVER_INFO = {
  name: "daily-news-digest-mcp",
  version: "2.1.0",
};

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05"]);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id, Authorization",
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SUMMARY_BATCH = 35; // 1 GitHub list call + <=35 digest fetches = <=36 (< Cloudflare's 50 limit)
const MAX_SUMMARY_HARD_CAP = 40;
const MAX_HEADLINES_HARD_CAP = 10;

const TOOLS = [
  {
    name: "get_digests_since",
    description:
      "ВСЕГДА ВЫЗЫВАЙ ПЕРВЫМ. Возвращает новостные дайджесты в хронологическом порядке (от старых к новым). При первом запуске (если в .docx нет даты последнего обновления) вызови без `after_date` — вернутся все доступные дайджесты. При повторных запусках передай `after_date` (дату последнего обновления из .docx) — вернутся ТОЛЬКО новые дайджесты после этой даты. Автоматически экономит токены: для >7 дней возвращает компактные сводки дня и ключевые риски (~2К симв./день), для ≤7 дней — заголовки по категориям. Если накопилось больше 35 дней, в конце ответа будет указан курсор `after_date` для загрузки следующей части.",
    inputSchema: {
      type: "object",
      properties: {
        after_date: {
          type: "string",
          description:
            "Дата YYYY-MM-DD последнего уже обработанного дайджеста (строго исключается — вернутся только более новые даты). Не передавай при первом запуске, чтобы получить все дайджесты.",
        },
        detail: {
          type: "string",
          enum: ["auto", "summary", "headlines"],
          description:
            "Режим детализации: 'auto' (по умолчанию: 'headlines' при ≤7 днях, 'summary' при >7 днях), 'summary' (краткая картина дня + риски + межкатегорийные связи, до 40 дней за вызов), 'headlines' (полный список заголовков по категориям, до 10 дней за вызов).",
        },
        max_days: {
          type: "integer",
          description:
            "Максимум дайджестов за один вызов (по умолчанию 35 в режиме summary, до 40; в режиме headlines — до 10).",
          minimum: 1,
          maximum: 40,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_story_details",
    description:
      "Точечно загружает ПОЛНЫЙ текст, точные цифры, выводы и оригинальные ссылки ТОЛЬКО для тех сюжетов из `get_digests_since`, которые реально влияют на стратегию компании (до 12 запросов за один пакетный вызов). Каждый элемент поддерживает три режима: (1) `{date, query}` — поиск конкретного сюжета по ключевым словам внутри выбранного дня (удобно сразу после summary-режима); (2) `{date, category, index}` — точный сюжет из headlines-режима; (3) `{date, category}` — вся категория за день. Доступные slug категорий: politika, energetika, voda, lokalizatsiya, avtomatizatsiya, it, finansy, nalogi, yuridicheskie, svyaz_transport.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "Список запрашиваемых сюжетов (до 12 за один вызов).",
          maxItems: 12,
          items: {
            type: "object",
            properties: {
              date: {
                type: "string",
                description: "Дата дайджеста YYYY-MM-DD.",
              },
              query: {
                type: "string",
                description:
                  "Ключевые слова темы/события для поиска внутри дайджеста за указанную дату (например: 'КГД 1C ERP' или 'ОПЕК квоты Тенгиз').",
              },
              category: {
                type: "string",
                description:
                  "Slug категории (опционально с query, обязательно с index, или самостоятельно для всей категории за день).",
              },
              index: {
                type: "integer",
                description: "1-based номер сюжета в категории из headlines-режима.",
                minimum: 1,
              },
            },
            required: ["date"],
            additionalProperties: false,
          },
        },
      },
      required: ["items"],
      additionalProperties: false,
    },
  },
  {
    name: "get_saved_bookmarks",
    description:
      "Возвращает новости (📌) и идеи автоматизации/локализации (💡), которые владелец лично сохранил в Telegram, вместе с его личными комментариями. Передай `after_date` (дату последнего обновления из .docx), чтобы получить только новые закладки; без `after_date` вернутся все закладки.",
    inputSchema: {
      type: "object",
      properties: {
        after_date: {
          type: "string",
          description:
            "Дата YYYY-MM-DD последнего обновления стратегии (вернутся закладки, у которых дата дайджеста ИЛИ дата сохранения строго позже этой даты). Не передавай при первом запуске.",
        },
        include_ideas: {
          type: "boolean",
          description: "Включить сохранённые идеи автоматизации и локализации (по умолчанию true).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_monthly_report",
    description:
      "Возвращает готовый ежемесячный стратегический доклад (макротренды, динамика по всем 10 категориям, сквозные сдвиги, топ-идеи и прогноз на следующий месяц). Удобно для ежемесячной ревизии стратегии в 1 вызов.",
    inputSchema: {
      type: "object",
      properties: {
        month: {
          type: "string",
          description: "Месяц в формате YYYY-MM (если не указан — возвращается самый свежий сохранённый месячный доклад).",
        },
      },
      additionalProperties: false,
    },
  },
];

// ==============================================================================
// GitHub data fetchers (stateless, edge-cached on Cloudflare)
// ==============================================================================

function getRepoConfig(env) {
  return {
    owner: (env && env.GITHUB_OWNER) || "yltyadi",
    repo: (env && env.GITHUB_REPO) || "daily-news-agent",
    branch: (env && env.GITHUB_BRANCH) || "main",
    token: (env && env.GITHUB_TOKEN) || "",
  };
}

async function fetchJson(url, env, cacheTtl = 180) {
  const { token } = getRepoConfig(env);
  const headers = {
    "User-Agent": "daily-news-mcp-worker/2.0",
    Accept: "application/vnd.github+json",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const init = { headers };
  // Cloudflare Workers supports `cf.cacheTtl`; Node ignores unknown options cleanly
  if (typeof WebSocketPair !== "undefined") {
    init.cf = { cacheTtl, cacheEverything: true };
  }
  const resp = await fetch(url, init);
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} while fetching ${url}`);
  }
  return resp.json();
}

async function listDigestDatesAsc(env) {
  const { owner, repo, branch } = getRepoConfig(env);
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/data/daily_digests?ref=${branch}`;
  const files = await fetchJson(apiUrl, env, 180);
  if (!Array.isArray(files)) return [];
  const dates = [];
  for (const f of files) {
    const m = /^digest_(\d{4}-\d{2}-\d{2})\.json$/.exec(f.name || "");
    if (m) dates.push(m[1]);
  }
  dates.sort(); // oldest -> newest (ISO YYYY-MM-DD lexicographic order)
  return dates;
}

async function fetchDigest(env, dateStr) {
  const { owner, repo, branch } = getRepoConfig(env);
  const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/data/daily_digests/digest_${dateStr}.json`;
  return fetchJson(rawUrl, env, 300);
}

async function fetchBookmarks(env) {
  const { owner, repo, branch } = getRepoConfig(env);
  const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/data/saved_bookmarks.json`;
  return fetchJson(rawUrl, env, 60);
}

async function listMonthlyReportsAsc(env) {
  const { owner, repo, branch } = getRepoConfig(env);
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/data/monthly_digests?ref=${branch}`;
  try {
    const files = await fetchJson(apiUrl, env, 180);
    if (!Array.isArray(files)) return [];
    const months = [];
    for (const f of files) {
      const m = /^monthly_(\d{4}-\d{2})\.json$/.exec(f.name || "");
      if (m) months.push(m[1]);
    }
    months.sort();
    return months;
  } catch {
    return [];
  }
}

async function fetchMonthlyReport(env, ym) {
  const { owner, repo, branch } = getRepoConfig(env);
  const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/data/monthly_digests/monthly_${ym}.json`;
  return fetchJson(rawUrl, env, 300);
}

// ==============================================================================
// Text normalization & Russian-friendly matching for `get_story_details`
// ==============================================================================

function normalizeText(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/1с/g, "1c"); // unify Cyrillic '1с' and Latin '1c'
}

function tokenizeQuery(query) {
  const norm = normalizeText(query);
  const rawTokens = norm.split(/[^a-zа-я0-9+]+/i).filter(Boolean);
  const tokens = rawTokens.filter((t) => t.length >= 2 || /^\d+$/.test(t));
  return [...new Set(tokens)];
}

function tokenMatchesText(tok, normText) {
  if (normText.includes(tok)) return true;
  // Simple inflection-tolerant stem match for Russian/longer words
  if (tok.length >= 6) {
    return normText.includes(tok.slice(0, tok.length - 2));
  }
  if (tok.length === 5) {
    return normText.includes(tok.slice(0, tok.length - 1));
  }
  return false;
}

function searchTopicsInDigest(digest, query, categoryFilter) {
  const tokens = tokenizeQuery(query);
  const normFullQuery = normalizeText(query).trim();
  const catFilter = categoryFilter ? String(categoryFilter).trim().toLowerCase() : "";
  const matches = [];

  for (const sec of digest.sections || []) {
    if (catFilter && sec.slug !== catFilter) continue;
    const topics = (sec.report && sec.report.topics) || [];
    topics.forEach((t, i) => {
      const normHead = normalizeText(t.headline || "");
      const normBody = normalizeText(
        [
          ...(t.summary_paragraphs || []),
          ...(t.key_figures_and_facts || []),
          t.implications_or_context || "",
        ].join(" "),
      );

      let score = 0;
      let matchedTokens = 0;
      if (normFullQuery.length >= 3 && normHead.includes(normFullQuery)) {
        score += 6;
      }
      for (const tok of tokens) {
        const inHead = tokenMatchesText(tok, normHead);
        const inBody = !inHead && tokenMatchesText(tok, normBody);
        if (inHead) {
          score += 3;
          matchedTokens += 1;
        } else if (inBody) {
          score += 1;
          matchedTokens += 1;
        }
      }
      if (score > 0) {
        matches.push({ sec, idx: i + 1, topic: t, score, matchedTokens });
      }
    });
  }

  matches.sort((a, b) => b.matchedTokens - a.matchedTokens || b.score - a.score);
  if (matches.length === 0) return [];

  // Return top 1 if clearly dominant, otherwise up to top 2
  const top = matches[0];
  const selected = [top];
  if (matches.length > 1) {
    const second = matches[1];
    if (second.matchedTokens >= Math.max(1, top.matchedTokens - 1) && second.score >= top.score * 0.6) {
      selected.push(second);
    }
  }
  return selected;
}

// ==============================================================================
// Compact formatters
// ==============================================================================

function formatSourcesInline(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return "";
  return sources
    .slice(0, 4)
    .map((s) => (s.url ? `[${s.label || "Источник"}](${s.url})` : s.label || ""))
    .filter(Boolean)
    .join(" | ");
}

function resolveIdeaSourcesJs(idea, allTopics = []) {
  const out = [];
  const seen = new Set();
  const urlToLabel = new Map();
  for (const t of allTopics || []) {
    for (const s of t.sources || []) {
      if (s && s.url && s.label && !urlToLabel.has(s.url)) {
        urlToLabel.set(s.url, s.label);
      }
    }
  }
  const add = (label, url) => {
    const clean = String(url || "").trim().replace(/[.,;)\]]+$/, "");
    if (!/^https?:\/\//i.test(clean) || seen.has(clean)) return;
    seen.add(clean);
    out.push({ label: String(label || "").trim() || urlToLabel.get(clean) || clean, url: clean });
  };

  if (Array.isArray(idea && idea.sources)) {
    for (const s of idea.sources) {
      if (s) add(s.label, s.url);
    }
  }
  if (out.length > 0) return out;

  const text = String((idea && idea.inspired_by_source) || "");
  for (const m of text.matchAll(/https?:\/\/[^\s)\],;]+/g)) {
    add(urlToLabel.get(m[0]) || m[0], m[0]);
  }
  for (const m of text.matchAll(/(?:tg_|@|\b)([A-Za-z][A-Za-z0-9_]{2,}?)_(\d{3,})\b/g)) {
    const ch = m[1];
    if (["email", "http", "https"].includes(ch.toLowerCase())) continue;
    const u = `https://t.me/${ch}/${m[2]}`;
    add(urlToLabel.get(u) || `@${ch} (Пост #${m[2]})`, u);
  }
  for (const m of text.matchAll(/@([A-Za-z0-9_]{3,})(?:[^@]{0,55}?)#(\d{2,})\b/g)) {
    const u = `https://t.me/${m[1]}/${m[2]}`;
    add(urlToLabel.get(u) || `@${m[1]} (Пост #${m[2]})`, u);
  }
  return out;
}

function formatTopicFull(dateStr, sec, idx, topic) {
  const lines = [];
  const sub = topic.subsection ? ` [${topic.subsection}]` : "";
  lines.push(`### [${dateStr} | ${sec.slug} #${idx}]${sub} ${topic.headline}`);
  for (const p of topic.summary_paragraphs || []) {
    lines.push(p);
  }
  if (topic.key_figures_and_facts && topic.key_figures_and_facts.length > 0) {
    lines.push("Ключевые цифры/факты:");
    for (const f of topic.key_figures_and_facts) {
      lines.push(`- ${f}`);
    }
  }
  if (topic.implications_or_context) {
    lines.push(`Вывод: ${topic.implications_or_context}`);
  }
  const srcLine = formatSourcesInline(topic.sources);
  if (srcLine) {
    lines.push(`Источники: ${srcLine}`);
  }
  return lines.join("\n");
}

function formatDigestSummary(dateStr, digest) {
  const lines = [`## ${dateStr}`];
  const cl = digest.cross_links || {};
  if (cl.executive_summary) {
    lines.push(cl.executive_summary);
  }
  const risks = cl.key_risks_and_signals || [];
  if (risks.length > 0) {
    lines.push("Ключевые риски и сигналы:");
    for (const r of risks) {
      lines.push(`- ${r}`);
    }
  }
  const conns = cl.connections || [];
  if (conns.length > 0) {
    const titles = conns.map((c) => c.title).filter(Boolean);
    if (titles.length > 0) {
      lines.push(`Связи дня: ${titles.join(" | ")}`);
    }
  }
  // Fallback if an older/custom digest lacks cross_links
  if (!cl.executive_summary && risks.length === 0) {
    for (const sec of digest.sections || []) {
      const topics = (sec.report && sec.report.topics) || [];
      if (topics.length === 0) continue;
      lines.push(`- ${sec.slug}: ${topics.slice(0, 3).map((t) => t.headline).join("; ")}`);
    }
  }
  return lines.join("\n");
}

function formatDigestHeadlines(dateStr, digest) {
  const lines = [`## ${dateStr}`];
  const cl = digest.cross_links || {};
  if (cl.executive_summary) {
    lines.push(cl.executive_summary);
  }
  const risks = cl.key_risks_and_signals || [];
  if (risks.length > 0) {
    lines.push("Ключевые риски и сигналы:");
    for (const r of risks) {
      lines.push(`- ${r}`);
    }
  }
  for (const sec of digest.sections || []) {
    const topics = (sec.report && sec.report.topics) || [];
    const ideas = (sec.report && sec.report.automation_ideas) || [];
    if (topics.length === 0 && ideas.length === 0) continue;
    lines.push(`\n### ${sec.title} (\`${sec.slug}\`, ${topics.length} сюж.)`);
    topics.forEach((t, i) => {
      const sub = t.subsection ? `[${t.subsection}] ` : "";
      lines.push(`  ${i + 1}. ${sub}${t.headline}`);
    });
    if (ideas.length > 0) {
      lines.push(`  [Идеи (${ideas.length}): ${ideas.map((id) => id.title).join("; ")}]`);
    }
  }
  return lines.join("\n");
}

// ==============================================================================
// MCP Tool Execution
// ==============================================================================

async function executeTool(name, args = {}, env) {
  if (name === "get_digests_since") {
    const allDates = await listDigestDatesAsc(env);
    if (allDates.length === 0) {
      return "В репозитории пока нет сохранённых дайджестов.";
    }
    const latestArchiveDate = allDates[allDates.length - 1];

    const rawAfter = typeof args.after_date === "string" ? args.after_date.trim() : "";
    if (rawAfter && !ISO_DATE_RE.test(rawAfter)) {
      return `Неверный формат after_date: '${rawAfter}'. Ожидается YYYY-MM-DD (например, 2026-11-29).`;
    }

    const matchingDates = rawAfter ? allDates.filter((d) => d > rawAfter) : allDates;
    if (matchingDates.length === 0) {
      return `Новых дайджестов после ${rawAfter} нет. Последний доступный дайджест в архиве: ${latestArchiveDate}.`;
    }

    const reqDetail = args.detail || "auto";
    const resolvedDetail =
      reqDetail === "summary" || reqDetail === "headlines"
        ? reqDetail
        : matchingDates.length <= 7
          ? "headlines"
          : "summary";

    const cap = resolvedDetail === "headlines" ? MAX_HEADLINES_HARD_CAP : MAX_SUMMARY_HARD_CAP;
    const defaultLimit = resolvedDetail === "headlines" ? MAX_HEADLINES_HARD_CAP : MAX_SUMMARY_BATCH;
    const limit = Math.min(cap, Math.max(1, Number(args.max_days) || defaultLimit));

    const batchDates = matchingDates.slice(0, limit);
    const remaining = matchingDates.length - batchDates.length;

    const fetched = await Promise.all(
      batchDates.map(async (d) => {
        try {
          return { date: d, data: await fetchDigest(env, d) };
        } catch {
          return null;
        }
      }),
    );

    const valid = fetched.filter(Boolean);
    if (valid.length === 0) {
      return `Не удалось загрузить дайджесты за период ${batchDates[0]} — ${batchDates[batchDates.length - 1]}.`;
    }

    const firstDate = valid[0].date;
    const lastDate = valid[valid.length - 1].date;
    const scopeLabel = rawAfter ? `после ${rawAfter}` : "все доступные (первый запуск)";

    const header = [
      `# Дайджесты (${scopeLabel}): ${firstDate} — ${lastDate}`,
      `Показано: ${valid.length} из ${matchingDates.length} | Режим: ${resolvedDetail} | Последний дайджест в архиве: ${latestArchiveDate}`,
    ];
    if (resolvedDetail === "summary") {
      header.push(
        "Подсказка: для точных цифр и ссылок по важным событиям вызови `get_story_details` с `{date, query}` (или `{date, category}`).",
      );
    } else {
      header.push(
        "Подсказка: для полных деталей и ссылок по выбранным заголовкам вызови `get_story_details` с `{date, category, index}`.",
      );
    }

    const blocks = valid.map((entry) =>
      resolvedDetail === "headlines"
        ? formatDigestHeadlines(entry.date, entry.data)
        : formatDigestSummary(entry.date, entry.data),
    );

    const footer = [];
    if (remaining > 0) {
      footer.push(
        `⏭️ Осталось ещё ${remaining} более новых дайджестов (до ${latestArchiveDate}). Чтобы загрузить следующую порцию, вызови \`get_digests_since(after_date="${lastDate}")\`.`,
      );
    } else {
      footer.push(
        `✅ Загружены все новые дайджесты по ${latestArchiveDate} включительно. После одобрения правок запиши дату \`${latestArchiveDate}\` в Журнал обновлений документа стратегии как точку последнего анализа.`,
      );
    }

    return `${header.join("\n")}\n\n${blocks.join("\n\n---\n\n")}\n\n---\n${footer.join("\n")}`;
  }

  if (name === "get_story_details") {
    const reqItems = Array.isArray(args.items) ? args.items.slice(0, 12) : [];
    if (reqItems.length === 0) {
      return "Укажите хотя бы один элемент в `items` (например, `{date, query}` или `{date, category, index}`).";
    }

    const uniqueDates = [...new Set(reqItems.map((it) => it && it.date).filter((d) => ISO_DATE_RE.test(d || "")))];
    const digestMap = new Map();
    await Promise.all(
      uniqueDates.map(async (d) => {
        try {
          digestMap.set(d, await fetchDigest(env, d));
        } catch {
          digestMap.set(d, null);
        }
      }),
    );

    const outputs = [];
    for (const req of reqItems) {
      if (!req || !ISO_DATE_RE.test(req.date || "")) {
        outputs.push(`⚠️ Неверная дата в запросе: ${JSON.stringify(req)}`);
        continue;
      }
      const digest = digestMap.get(req.date);
      if (!digest) {
        outputs.push(`⚠️ Дайджест за ${req.date} не найден.`);
        continue;
      }

      // Mode 1: exact (date + category + index)
      if (req.category && req.index !== undefined && req.index !== null) {
        const catSlug = String(req.category).trim().toLowerCase();
        const sec = (digest.sections || []).find((s) => s.slug === catSlug);
        if (!sec) {
          const slugs = (digest.sections || []).map((s) => s.slug).join(", ");
          outputs.push(`⚠️ Категория '${catSlug}' не найдена за ${req.date}. Доступные: ${slugs}`);
          continue;
        }
        const topics = (sec.report && sec.report.topics) || [];
        const idx = Number(req.index);
        if (!Number.isInteger(idx) || idx < 1 || idx > topics.length) {
          outputs.push(`⚠️ Сюжет #${req.index} не найден в '${catSlug}' за ${req.date} (всего ${topics.length}).`);
          continue;
        }
        outputs.push(formatTopicFull(req.date, sec, idx, topics[idx - 1]));
        continue;
      }

      // Mode 2: keyword search within that day's digest (date + query [+ optional category])
      if (req.query && String(req.query).trim()) {
        const query = String(req.query).trim();
        const found = searchTopicsInDigest(digest, query, req.category);
        if (found.length === 0) {
          const slugs = (digest.sections || []).map((s) => s.slug).join(", ");
          outputs.push(
            `⚠️ По запросу «${query}» за ${req.date} точных совпадений не найдено. Доступные категории: ${slugs}`,
          );
          continue;
        }
        for (const m of found) {
          outputs.push(formatTopicFull(req.date, m.sec, m.idx, m.topic));
        }
        continue;
      }

      // Mode 3: whole category for that day (date + category)
      if (req.category) {
        const catSlug = String(req.category).trim().toLowerCase();
        const sec = (digest.sections || []).find((s) => s.slug === catSlug);
        if (!sec) {
          const slugs = (digest.sections || []).map((s) => s.slug).join(", ");
          outputs.push(`⚠️ Категория '${catSlug}' не найдена за ${req.date}. Доступные: ${slugs}`);
          continue;
        }
        const catLines = [`## ${sec.title} за ${req.date}`];
        const topics = (sec.report && sec.report.topics) || [];
        topics.forEach((t, i) => {
          catLines.push(formatTopicFull(req.date, sec, i + 1, t));
        });
        const ideas = (sec.report && sec.report.automation_ideas) || [];
        if (ideas.length > 0) {
          const allTopics = (digest.sections || []).flatMap((s) => (s.report && s.report.topics) || []);
          catLines.push("### 💡 Идеи");
          ideas.forEach((idea, i) => {
            const ideaSrc = formatSourcesInline(resolveIdeaSourcesJs(idea, allTopics));
            catLines.push(
              `${i + 1}. **${idea.title}** (${idea.target_sector_or_process}): ${idea.proposed_solution} → Эффект: ${idea.expected_impact}${ideaSrc ? `\n   Источники: ${ideaSrc}` : ""}`,
            );
          });
        }
        outputs.push(catLines.join("\n\n"));
        continue;
      }

      outputs.push(
        `⚠️ Для даты ${req.date} укажите \`query\` (ключевые слова) или \`category\` (и опционально \`index\`).`,
      );
    }

    return outputs.join("\n\n---\n\n");
  }

  if (name === "get_saved_bookmarks") {
    const rawAfter = typeof args.after_date === "string" ? args.after_date.trim() : "";
    if (rawAfter && !ISO_DATE_RE.test(rawAfter)) {
      return `Неверный формат after_date: '${rawAfter}'. Ожидается YYYY-MM-DD.`;
    }
    const includeIdeas = args.include_ideas !== false;
    const store = await fetchBookmarks(env);

    const isNewer = (entry) => {
      if (!rawAfter) return true;
      const digestDate = String(entry.digest_date || "").slice(0, 10);
      const savedDate = String(entry.saved_at || "").slice(0, 10);
      return (ISO_DATE_RE.test(digestDate) && digestDate > rawAfter) || (ISO_DATE_RE.test(savedDate) && savedDate > rawAfter);
    };

    const items = (store.items || []).filter(isNewer);
    const ideaItems = includeIdeas ? (store.idea_items || []).filter(isNewer) : [];

    const scopeLabel = rawAfter ? `после ${rawAfter}` : "все";
    const lines = [
      `# Личные закладки владельца (${scopeLabel} — новостей: ${items.length}, идей: ${ideaItems.length})`,
    ];

    if (items.length > 0) {
      lines.push("\n## 📌 Сохранённые новости");
      for (const b of items) {
        lines.push(`- **[${b.digest_date} | ${b.category_title} #${b.topic_index}]** ${b.headline}`);
        if (b.user_note) lines.push(`  💬 Заметка владельца: ${b.user_note}`);
        if (b.summary_paragraphs && b.summary_paragraphs[0]) {
          lines.push(`  ${b.summary_paragraphs[0]}`);
        }
        const srcLine = formatSourcesInline(b.sources);
        if (srcLine) lines.push(`  Источники: ${srcLine}`);
      }
    }

    if (includeIdeas && ideaItems.length > 0) {
      lines.push("\n## 💡 Сохранённые идеи (автоматизация и локализация)");
      for (const idea of ideaItems) {
        lines.push(`- **[${idea.digest_date}] ${idea.title}** (${idea.target_sector_or_process})`);
        if (idea.user_note) lines.push(`  💬 Заметка владельца: ${idea.user_note}`);
        lines.push(`  Решение: ${idea.proposed_solution} → Эффект: ${idea.expected_impact}`);
        const ideaSrc = formatSourcesInline(resolveIdeaSourcesJs(idea, []));
        if (ideaSrc) lines.push(`  Источники: ${ideaSrc}`);
      }
    }

    if (items.length === 0 && ideaItems.length === 0) {
      lines.push(rawAfter ? `Новых закладок после ${rawAfter} нет.` : "Закладок пока нет.");
    }

    return lines.join("\n");
  }

  if (name === "get_monthly_report") {
    const months = await listMonthlyReportsAsc(env);
    if (months.length === 0) {
      return "В репозитории пока нет сохранённых ежемесячных докладов (data/monthly_digests/).";
    }
    const reqMonth = typeof args.month === "string" ? args.month.trim() : "";
    const targetYm = /^\d{4}-\d{2}$/.test(reqMonth) ? reqMonth : months[months.length - 1];
    let monthly;
    try {
      monthly = await fetchMonthlyReport(env, targetYm);
    } catch {
      return `Ежемесячный доклад за ${targetYm} не найден. Доступные: ${months.join(", ")}`;
    }
    const rep = monthly.report || {};
    const lines = [
      `# 📊 Ежемесячный стратегический доклад (${rep.month_label || targetYm})`,
      `Доступные месяцы: ${months.join(", ")} | Дайджестов: ${monthly.daily_digests_count || 0} | Сюжетов: ${monthly.total_stories_in_month || 0}`,
      "",
      "## 🧭 Главные макротренды месяца",
      rep.executive_macro_overview || "",
    ];
    for (const tr of rep.category_trends || []) {
      lines.push(`\n## ${tr.category_title || tr.category_slug}`);
      if (tr.main_trend_summary) lines.push(tr.main_trend_summary);
      if (tr.key_milestones_and_events && tr.key_milestones_and_events.length) {
        lines.push("Ключевые события:\n" + tr.key_milestones_and_events.map((e) => `- ${e}`).join("\n"));
      }
      if (tr.notable_numbers && tr.notable_numbers.length) {
        lines.push("Главные цифры:\n" + tr.notable_numbers.map((n) => `- ${n}`).join("\n"));
      }
      const srcLine = formatSourcesInline(tr.sources);
      if (srcLine) lines.push(`Источники: ${srcLine}`);
    }
    if (rep.cross_category_structural_shifts && rep.cross_category_structural_shifts.length) {
      lines.push("\n## 🔗 Сквозные межкатегорийные сдвиги месяца");
      for (const c of rep.cross_category_structural_shifts) {
        lines.push(`- **${c.title}** [${(c.involved_categories || []).join(" × ")}]: ${c.analysis}${c.actionable_takeaway ? ` → Вывод: ${c.actionable_takeaway}` : ""}`);
      }
    }
    if (rep.top_automation_and_business_ideas && rep.top_automation_and_business_ideas.length) {
      lines.push("\n## 💡 Топ идей автоматизации и локализации");
      for (const idea of rep.top_automation_and_business_ideas) {
        lines.push(`- **${idea.title}** (${idea.target_sector_or_process}): ${idea.proposed_solution} → Эффект: ${idea.expected_impact}`);
      }
    }
    if (rep.watch_next_month && rep.watch_next_month.length) {
      lines.push("\n## 🔭 За чем следить в следующем месяце");
      for (const w of rep.watch_next_month) lines.push(`- ${w}`);
    }
    return lines.join("\n");
  }

  throw new Error(`Unknown tool: ${name}`);
}

// ==============================================================================
// JSON-RPC 2.0 / MCP Streamable HTTP Dispatcher
// ==============================================================================

async function handleRpcMessage(msg, env) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id: msg && msg.id !== undefined ? msg.id : null,
      error: { code: -32600, message: "Invalid JSON-RPC request" },
    };
  }

  // Notifications have no `id` and expect no JSON-RPC response body
  if (msg.id === undefined || msg.id === null) {
    return null;
  }

  const { id, method, params } = msg;

  try {
    if (method === "initialize") {
      const clientVersion = params && params.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(clientVersion) ? clientVersion : "2025-03-26";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    }

    if (method === "tools/call") {
      const toolName = params && params.name;
      const toolArgs = (params && params.arguments) || {};
      const text = await executeTool(toolName, toolArgs, env);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text }],
          isError: false,
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    if (method === "tools/call") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Ошибка инструмента: ${err.message || String(err)}` }],
          isError: true,
        },
      };
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: err.message || String(err) },
    };
  }
}

// ==============================================================================
// Clean HTML Web Reader (/brief, /brief/YYYY-MM-DD, /bookmarks, /ideas)
// Opens full single-page digest in any browser on Mac/PC without telegra.ph blocks
// ==============================================================================

function escHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderSourcesHtml(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return "";
  const links = sources
    .map((s) => {
      const url = String((s && s.url) || "").trim();
      const label = escHtml((s && s.label) || "Источник");
      if (/^https?:\/\//i.test(url)) {
        return `<a href="${escHtml(url)}" target="_blank" rel="noopener">${label}</a>`;
      }
      return label;
    })
    .filter(Boolean);
  return links.length ? `<div class="sources"><strong>Источники:</strong> ${links.join(" &middot; ")}</div>` : "";
}

function renderWebShell(title, navHtml, bodyHtml) {
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(title)}</title>
<style>
  :root { --bg:#f7f8fa; --card:#fff; --fg:#18181b; --muted:#52525b; --border:#e4e4e7; --accent:#2563eb; --quote-bg:#eff6ff; --idea-bg:#ecfdf5; --idea-bar:#10b981; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0f1115; --card:#171a21; --fg:#eceff4; --muted:#a1a1aa; --border:#272a34; --accent:#60a5fa; --quote-bg:#172236; --idea-bg:#0f2620; --idea-bar:#34d399; }
  }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.62 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
  .wrap { max-width:900px; margin:0 auto; padding:20px 16px 64px; }
  a { color:var(--accent); text-decoration:none; }
  a:hover { text-decoration:underline; }
  .topbar { display:flex; flex-wrap:wrap; gap:10px; align-items:center; justify-content:space-between; margin-bottom:18px; padding:12px 16px; background:var(--card); border:1px solid var(--border); border-radius:12px; font-size:14px; }
  .topbar nav { display:flex; flex-wrap:wrap; gap:14px; font-weight:600; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:22px 24px; margin-bottom:18px; }
  h1 { font-size:24px; margin:0 0 8px; line-height:1.3; }
  h2 { font-size:20px; margin:0 0 12px; padding-bottom:8px; border-bottom:1px solid var(--border); }
  h3 { font-size:17px; margin:20px 0 8px; }
  h4 { font-size:16px; margin:18px 0 6px; }
  .meta { color:var(--muted); font-size:14px; }
  .quote { background:var(--quote-bg); border-left:4px solid var(--accent); padding:12px 16px; border-radius:8px; margin:12px 0; }
  .idea { background:var(--idea-bg); border-left:4px solid var(--idea-bar); padding:12px 16px; border-radius:8px; margin:12px 0; }
  .toc { display:flex; flex-wrap:wrap; gap:8px; margin-top:12px; }
  .toc a { background:var(--bg); border:1px solid var(--border); border-radius:999px; padding:4px 12px; font-size:13px; color:var(--fg); }
  .toc a:hover { border-color:var(--accent); color:var(--accent); text-decoration:none; }
  .sources { font-size:13.5px; color:var(--muted); margin-top:8px; }
  .save-btn { display:inline-block; margin-top:6px; font-size:13px; font-weight:600; }
  .topic { padding:14px 0; border-bottom:1px solid var(--border); }
  .topic:last-of-type { border-bottom:none; }
  .sub { display:inline-block; background:var(--bg); border:1px solid var(--border); border-radius:6px; padding:3px 10px; font-weight:600; font-size:14px; margin-top:14px; }
  ul { padding-left:20px; margin:8px 0; }
  select { background:var(--bg); color:var(--fg); border:1px solid var(--border); border-radius:8px; padding:5px 10px; font-size:14px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="topbar">${navHtml}</div>
  ${bodyHtml}
</div>
</body>
</html>`;
}

async function handleWebReader(request, env, url) {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (path === "/brief" || /^\/brief\/\d{4}-\d{2}-\d{2}$/.test(path)) {
    const allDates = await listDigestDatesAsc(env);
    if (allDates.length === 0) {
      return new Response("Дайджесты пока не найдены.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    const targetDate = path === "/brief" ? allDates[allDates.length - 1] : path.slice("/brief/".length);
    let digest;
    try {
      digest = await fetchDigest(env, targetDate);
    } catch {
      return new Response(`Дайджест за ${targetDate} не найден.`, { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    let botUsername = "";
    try {
      const bm = await fetchBookmarks(env);
      botUsername = bm.bot_username || "";
    } catch {
      botUsername = "";
    }
    const dateCompact = targetDate.replace(/-/g, "");
    const allTopics = (digest.sections || []).flatMap((s) => (s.report && s.report.topics) || []);
    const dateOptions = [...allDates]
      .reverse()
      .map((d) => `<option value="/brief/${d}"${d === targetDate ? " selected" : ""}>${d}</option>`)
      .join("");
    const navHtml = `<nav><a href="/brief">📰 Дайджест</a><a href="/monthly">📊 Месяц</a><a href="/bookmarks">📌 База Новостей</a><a href="/ideas">💡 База Идей</a></nav>
      <div><label class="meta">Дата: </label><select onchange="if(this.value)location.href=this.value">${dateOptions}</select></div>`;

    const tocLinks = (digest.sections || [])
      .map((s) => `<a href="#sec_${escHtml(s.slug)}">${escHtml(s.title)} (${s.stories_count || 0})</a>`)
      .join("");

    const parts = [
      `<div class="card">
        <h1>📰 Ежедневная аналитическая сводка — ${escHtml(targetDate)}</h1>
        <div class="meta">Постов TG: <b>${digest.total_raw_telegram_posts || 0}</b> &middot; Писем Gmail: <b>${digest.total_raw_emails || 0}</b> &middot; Сюжетов: <b>${digest.total_extracted_stories || 0}</b></div>
        ${digest.cross_links && digest.cross_links.executive_summary ? `<div class="quote"><strong>🧭 Главная картина дня:</strong><br>${escHtml(digest.cross_links.executive_summary)}</div>` : ""}
        <div class="toc">${tocLinks}${digest.cross_links && digest.cross_links.connections && digest.cross_links.connections.length ? `<a href="#sec_cross">🔗 Связи дня</a>` : ""}</div>
      </div>`,
    ];

    for (const sec of digest.sections || []) {
      const secParts = [`<div class="card" id="sec_${escHtml(sec.slug)}"><h2>${escHtml(sec.title)} (${sec.stories_count || 0})</h2>`];
      if (sec.report && sec.report.category_overview) {
        secParts.push(`<div class="quote">${escHtml(sec.report.category_overview)}</div>`);
      }
      let curSub = "";
      const topics = (sec.report && sec.report.topics) || [];
      topics.forEach((t, idx) => {
        if (t.subsection && t.subsection !== curSub) {
          curSub = t.subsection;
          secParts.push(`<div class="sub">▪ ${escHtml(curSub)}</div>`);
        }
        const saveLink = botUsername
          ? `<div class="save-btn"><a href="https://t.me/${escHtml(botUsername)}?start=save_${dateCompact}_${escHtml(sec.slug)}_${idx + 1}" target="_blank" rel="noopener">📌 Сохранить #${idx + 1} в Базу Заметок</a></div>`
          : "";
        secParts.push(`<div class="topic">
          <h4>${idx + 1}. ${escHtml(t.headline)}</h4>
          ${(t.summary_paragraphs || []).map((p) => `<p>${escHtml(p)}</p>`).join("")}
          ${t.key_figures_and_facts && t.key_figures_and_facts.length ? `<strong>Ключевые цифры и факты:</strong><ul>${t.key_figures_and_facts.map((f) => `<li>${escHtml(f)}</li>`).join("")}</ul>` : ""}
          ${t.implications_or_context ? `<p><strong>Значение / Вывод:</strong> ${escHtml(t.implications_or_context)}</p>` : ""}
          ${renderSourcesHtml(t.sources)}
          ${saveLink}
        </div>`);
      });

      const ideas = (sec.report && sec.report.automation_ideas) || [];
      if (ideas.length > 0) {
        const heading = sec.slug === "lokalizatsiya" ? "💡 Идеи и тенденции локализации в РК" : "💡 Прикладные идеи для автоматизации";
        secParts.push(`<h3>${heading}</h3>`);
        ideas.forEach((idea, idx) => {
          const ideaSources = resolveIdeaSourcesJs(idea, allTopics);
          const saveIdeaLink = botUsername
            ? `<div class="save-btn"><a href="https://t.me/${escHtml(botUsername)}?start=saveidea_${dateCompact}_${escHtml(sec.slug)}_${idx + 1}" target="_blank" rel="noopener">💡 Сохранить идею #${idx + 1} в Базу Идей</a></div>`
            : "";
          secParts.push(`<div class="idea">
            <strong>${idx + 1}. ${escHtml(idea.title)}</strong> <span class="meta">(${escHtml(idea.target_sector_or_process)})</span><br>
            <strong>Решение:</strong> ${escHtml(idea.proposed_solution)}<br>
            <strong>Эффект:</strong> ${escHtml(idea.expected_impact)}
            ${idea.inspired_by_source ? `<div class="meta">Основано на: ${escHtml(idea.inspired_by_source)}</div>` : ""}
            ${renderSourcesHtml(ideaSources)}
            ${saveIdeaLink}
          </div>`);
        });
      }
      secParts.push(`</div>`);
      parts.push(secParts.join(""));
    }

    if (digest.cross_links && Array.isArray(digest.cross_links.connections) && digest.cross_links.connections.length > 0) {
      const cParts = [`<div class="card" id="sec_cross"><h2>🔗 Межкатегорийные связи и стратегические выводы</h2>`];
      for (const c of digest.cross_links.connections) {
        const cats = (c.involved_categories || []).join(" × ");
        cParts.push(`<div class="topic">
          <h4>${escHtml(c.title)} <span class="meta">[${escHtml(cats)}]</span></h4>
          <p>${escHtml(c.analysis)}</p>
          ${c.actionable_takeaway ? `<p><strong>Практический вывод:</strong> ${escHtml(c.actionable_takeaway)}</p>` : ""}
          ${renderSourcesHtml(c.sources)}
        </div>`);
      }
      if (digest.cross_links.key_risks_and_signals && digest.cross_links.key_risks_and_signals.length) {
        cParts.push(`<h3>⚠️ Ключевые сигналы и риски дня</h3><ul>${digest.cross_links.key_risks_and_signals.map((r) => `<li>${escHtml(r)}</li>`).join("")}</ul>`);
      }
      cParts.push(`</div>`);
      parts.push(cParts.join(""));
    }

    return new Response(renderWebShell(`Сводка за ${targetDate}`, navHtml, parts.join("")), {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=120" },
    });
  }

  if (path === "/monthly" || /^\/monthly\/\d{4}-\d{2}$/.test(path)) {
    const months = await listMonthlyReportsAsc(env);
    if (months.length === 0) {
      return new Response("Ежемесячные доклады пока не сохранены в data/monthly_digests/.", {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    const targetYm = path === "/monthly" ? months[months.length - 1] : path.slice("/monthly/".length);
    let monthly;
    try {
      monthly = await fetchMonthlyReport(env, targetYm);
    } catch {
      return new Response(`Месячный доклад за ${targetYm} не найден.`, {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    const rep = monthly.report || {};
    const monthOptions = [...months]
      .reverse()
      .map((m) => `<option value="/monthly/${m}"${m === targetYm ? " selected" : ""}>${m}</option>`)
      .join("");
    const navHtml = `<nav><a href="/brief">📰 Дайджест</a><a href="/monthly">📊 Месяц</a><a href="/bookmarks">📌 База Новостей</a><a href="/ideas">💡 База Идей</a></nav>
      <div><label class="meta">Месяц: </label><select onchange="if(this.value)location.href=this.value">${monthOptions}</select></div>`;
    const parts = [
      `<div class="card">
        <h1>📊 Ежемесячный стратегический доклад — ${escHtml(rep.month_label || targetYm)}</h1>
        <div class="meta">Дайджестов проанализировано: <b>${monthly.daily_digests_count || 0}</b> &middot; Всего сюжетов: <b>${monthly.total_stories_in_month || 0}</b></div>
        <div class="quote"><strong>🧭 Главные макротренды и сдвиги месяца:</strong><br>${escHtml(rep.executive_macro_overview || "")}</div>
      </div>`,
    ];
    for (const tr of rep.category_trends || []) {
      parts.push(`<div class="card">
        <h2>${escHtml(tr.category_title || tr.category_slug)}</h2>
        <p>${escHtml(tr.main_trend_summary || "")}</p>
        ${tr.key_milestones_and_events && tr.key_milestones_and_events.length ? `<h3>Ключевые события и вехи месяца</h3><ul>${tr.key_milestones_and_events.map((e) => `<li>${escHtml(e)}</li>`).join("")}</ul>` : ""}
        ${tr.notable_numbers && tr.notable_numbers.length ? `<h3>Главные цифры месяца</h3><ul>${tr.notable_numbers.map((n) => `<li>${escHtml(n)}</li>`).join("")}</ul>` : ""}
        ${renderSourcesHtml(tr.sources)}
      </div>`);
    }
    if (rep.cross_category_structural_shifts && rep.cross_category_structural_shifts.length) {
      parts.push(`<div class="card"><h2>🔗 Сквозные межкатегорийные сдвиги месяца</h2>${rep.cross_category_structural_shifts.map((c) => `<div class="topic"><h4>${escHtml(c.title)} <span class="meta">[${escHtml((c.involved_categories || []).join(" × "))}]</span></h4><p>${escHtml(c.analysis)}</p>${c.actionable_takeaway ? `<p><strong>Вывод:</strong> ${escHtml(c.actionable_takeaway)}</p>` : ""}${renderSourcesHtml(c.sources)}</div>`).join("")}</div>`);
    }
    if (rep.top_automation_and_business_ideas && rep.top_automation_and_business_ideas.length) {
      parts.push(`<div class="card"><h2>💡 Топ идей автоматизации и локализации</h2>${rep.top_automation_and_business_ideas.map((idea, i) => `<div class="idea"><strong>${i + 1}. ${escHtml(idea.title)}</strong> <span class="meta">(${escHtml(idea.target_sector_or_process)})</span><br><strong>Решение:</strong> ${escHtml(idea.proposed_solution)}<br><strong>Эффект:</strong> ${escHtml(idea.expected_impact)}${renderSourcesHtml(idea.sources)}</div>`).join("")}</div>`);
    }
    if (rep.watch_next_month && rep.watch_next_month.length) {
      parts.push(`<div class="card"><h2>🔭 Прогноз: за чем следить в следующем месяце</h2><ul>${rep.watch_next_month.map((w) => `<li>${escHtml(w)}</li>`).join("")}</ul></div>`);
    }
    return new Response(renderWebShell(`Итоги месяца — ${targetYm}`, navHtml, parts.join("")), {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=120" },
    });
  }

  if (path === "/bookmarks" || path === "/ideas") {
    const store = await fetchBookmarks(env);
    const navHtml = `<nav><a href="/brief">📰 Дайджест</a><a href="/monthly">📊 Месяц</a><a href="/bookmarks">📌 База Новостей (${(store.items || []).length})</a><a href="/ideas">💡 База Идей (${(store.idea_items || []).length})</a></nav>`;
    if (path === "/bookmarks") {
      const items = [...(store.items || [])].reverse();
      const body = [
        `<div class="card"><h1>📌 Моя база сохранённых новостей (${items.length})</h1></div>`,
        ...items.map((b, i) => `<div class="card">
          <h4>${i + 1}. [${escHtml(b.category_title)}] ${escHtml(b.headline)}</h4>
          <div class="meta">Дата дайджеста: ${escHtml(b.digest_date)} &middot; Сюжет #${b.topic_index}</div>
          ${b.user_note ? `<div class="quote"><strong>💬 Моя заметка:</strong> ${escHtml(b.user_note)}</div>` : ""}
          ${(b.summary_paragraphs || []).map((p) => `<p>${escHtml(p)}</p>`).join("")}
          ${b.key_figures_and_facts && b.key_figures_and_facts.length ? `<ul>${b.key_figures_and_facts.map((f) => `<li>${escHtml(f)}</li>`).join("")}</ul>` : ""}
          ${b.implications_or_context ? `<p><strong>Вывод:</strong> ${escHtml(b.implications_or_context)}</p>` : ""}
          ${renderSourcesHtml(b.sources)}
        </div>`),
      ].join("");
      return new Response(renderWebShell("База сохранённых новостей", navHtml, body), {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" },
      });
    }

    const ideas = [...(store.idea_items || [])].reverse();
    const body = [
      `<div class="card"><h1>💡 Моя база идей: автоматизация и локализация (${ideas.length})</h1></div>`,
      ...ideas.map((idea, i) => {
        const srcs = resolveIdeaSourcesJs(idea, []);
        return `<div class="card">
          <h4>${i + 1}. ${escHtml(idea.title)}</h4>
          <div class="meta">${escHtml(idea.digest_date)} &middot; ${escHtml(idea.category_title || idea.category_slug)} &middot; Идея #${idea.idea_index}</div>
          ${idea.user_note ? `<div class="quote"><strong>💬 Моя заметка:</strong> ${escHtml(idea.user_note)}</div>` : ""}
          <p><strong>Сектор / Процесс:</strong> ${escHtml(idea.target_sector_or_process)}</p>
          <p><strong>Решение:</strong> ${escHtml(idea.proposed_solution)}</p>
          <p><strong>Эффект:</strong> ${escHtml(idea.expected_impact)}</p>
          ${idea.inspired_by_source ? `<p class="meta">Основано на: ${escHtml(idea.inspired_by_source)}</p>` : ""}
          ${renderSourcesHtml(srcs)}
        </div>`;
      }),
    ].join("");
    return new Response(renderWebShell("База идей", navHtml, body), {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" },
    });
  }

  return null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // Clean single-page HTML reader for Mac/PC browsers (bypasses ISP telegra.ph blocks)
    if (request.method === "GET") {
      const webResp = await handleWebReader(request, env, url);
      if (webResp) return webResp;
    }

    // Friendly health check on GET /
    if (request.method === "GET" && url.pathname === "/") {
      const cfg = getRepoConfig(env);
      return new Response(
        JSON.stringify(
          {
            status: "ok",
            server: SERVER_INFO,
            mcp_endpoint: `${url.origin}/mcp`,
            web_reader: {
              latest_brief: `${url.origin}/brief`,
              latest_monthly: `${url.origin}/monthly`,
              bookmarks: `${url.origin}/bookmarks`,
              ideas: `${url.origin}/ideas`,
            },
            source_repo: `${cfg.owner}/${cfg.repo}@${cfg.branch}`,
            tools: TOOLS.map((t) => t.name),
          },
          null,
          2,
        ),
        {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
        },
      );
    }

    if (url.pathname === "/mcp" || url.pathname === "/") {
      if (request.method === "DELETE") {
        return new Response(null, { status: 200, headers: CORS_HEADERS });
      }
      if (request.method === "GET") {
        return new Response("Method Not Allowed (use POST for Streamable HTTP MCP)", {
          status: 405,
          headers: { Allow: "POST, DELETE, OPTIONS", ...CORS_HEADERS },
        });
      }
      if (request.method === "POST") {
        let payload;
        try {
          payload = await request.json();
        } catch {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }),
            { status: 400, headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS } },
          );
        }

        if (Array.isArray(payload)) {
          const results = (await Promise.all(payload.map((m) => handleRpcMessage(m, env)))).filter(Boolean);
          if (results.length === 0) {
            return new Response(null, { status: 202, headers: CORS_HEADERS });
          }
          return new Response(JSON.stringify(results), {
            status: 200,
            headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
          });
        }

        const result = await handleRpcMessage(payload, env);
        if (result === null) {
          return new Response(null, { status: 202, headers: CORS_HEADERS });
        }
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
        });
      }
    }

    return new Response("Not Found", { status: 404, headers: CORS_HEADERS });
  },
};
