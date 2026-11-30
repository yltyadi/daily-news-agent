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
  version: "2.0.0",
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
        `✅ Загружены все новые дайджесты по ${latestArchiveDate} включительно. После одобрения правок запиши дату \`${latestArchiveDate}\` в Журнал обновлений .docx как точку последнего анализа.`,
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
          catLines.push("### 💡 Идеи");
          ideas.forEach((idea, i) => {
            catLines.push(
              `${i + 1}. **${idea.title}** (${idea.target_sector_or_process}): ${idea.proposed_solution} → Эффект: ${idea.expected_impact}`,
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
      }
    }

    if (items.length === 0 && ideaItems.length === 0) {
      lines.push(rawAfter ? `Новых закладок после ${rawAfter} нет.` : "Закладок пока нет.");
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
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
