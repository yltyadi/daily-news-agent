from __future__ import annotations

import re
from datetime import datetime
from typing import Iterable, Literal

from pydantic import BaseModel, Field


class SourceRef(BaseModel):
    """Ссылка на первоисточник для конкретного новостного сюжета."""

    label: str = Field(description="Короткое понятное название источника, например: '@kursivm' или 'Email: Forbes KZ — «Тема»'")
    url: str = Field(description="Прямой URL на пост в Telegram, письмо или статью")


class RawItem(BaseModel):
    """Сырое сообщение из Telegram-канала или письмо из Gmail за последние 24 часа."""

    item_id: str
    source_type: Literal["telegram", "email"]
    source_name: str
    source_title: str
    source_url: str
    published_at: datetime
    text: str
    external_links: list[str] = Field(default_factory=list)
    extra_sources: list[SourceRef] = Field(default_factory=list)
    is_priority: bool = False
    priority_default_category: str = ""


# ==============================================================================
# Шаг 1: Легковесная маршрутизация (экономит ~95% выходных токенов на этапе 1!)
# ==============================================================================


class RouterItemClassification(BaseModel):
    """Компактный результат классификации одного сообщения/письма без лишнего переписывания текста."""

    raw_item_id: str = Field(description="ID исходного сообщения из входного списка")
    is_relevant_news: bool = Field(
        description=(
            "True, если это содержательная новость, аналитика, закон, заявление госдеятеля, статистика или кейс; "
            "False, если это реклама, промо, шоу-бизнес/развлечения, поздравление или бытовой мусор"
        )
    )
    categories: list[str] = Field(
        default_factory=list,
        description="Предпочтительно 1 основная категория из списка в промпте (2 — только если новость явно относится к двум разным сферам)",
    )


class RouterBatchResponse(BaseModel):
    """Ответ модели-маршрутизатора на батч сообщений."""

    results: list[RouterItemClassification] = Field(default_factory=list)


# ==============================================================================
# Шаг 2: Схемы для Независимых Агентов Категорий (Category Agents)
# ==============================================================================


class SynthesizedTopic(BaseModel):
    """Глубоко проработанный сюжет внутри одной категории."""

    subsection: str = Field(
        default="",
        description="Подраздел категории, если он задан в промпте для данной категории; иначе пустая строка.",
    )
    headline: str = Field(description="Заголовок сюжета")
    summary_paragraphs: list[str] = Field(
        description="Подробное изложение сути, контекста и всех деталей (1–3 абзаца без потери фактов)"
    )
    key_figures_and_facts: list[str] = Field(
        default_factory=list,
        description="Ключевые цифры, показатели, даты, номера НПА/статей и конкретные условия",
    )
    implications_or_context: str = Field(
        default="",
        description="Практическое значение: что это значит для отрасли, бизнеса или инвесторов",
    )
    covered_story_ids: list[str] = Field(
        default_factory=list,
        description="Список item_id из входных данных, которые вошли в этот сюжет",
    )
    sources: list[SourceRef] = Field(
        default_factory=list,
        description="Все первоисточники (посты Telegram / письма Email) по этому сюжету",
    )


class AutomationIdea(BaseModel):
    """Прикладная идея для автоматизации или локализации производства в РК."""

    title: str = Field(description="Название идеи, решения или производственной ниши")
    target_sector_or_process: str = Field(description="Где применить (завод, ЖКХ, энергетика, отрасль/рынок в РК и т.д.)")
    proposed_solution: str = Field(description="Что именно внедрить или локализовать (технология, продукт, офтейк-механизм и т.д.)")
    expected_impact: str = Field(description="Какой бизнес-эффект, экономию или рыночный потенциал это даст")
    inspired_by_source: str = Field(
        description="Краткое понятное название кейса/новости-основы (без сырых технических ID вроде tg_...)"
    )
    sources: list[SourceRef] = Field(
        default_factory=list,
        description="Точные первоисточники (label и прямой http(s) url поста Telegram / письма / статьи), на основе которых предложена эта идея",
    )


def resolve_idea_sources(
    inspired_by_source: str,
    title: str,
    existing_sources: Iterable[SourceRef] = (),
    topics: Iterable[SynthesizedTopic] = (),
    raw_items: Iterable[RawItem] = (),
) -> list[SourceRef]:
    """
    Возвращает валидные кликабельные первоисточники для прикладной идеи.
    Если LLM уже заполнила `sources` валидными http(s)-ссылками — очищает/дедуплицирует их.
    Иначе детерминированно восстанавливает ссылки по:
      1) явным URL в inspired_by_source,
      2) ID постов (`tg_channel_12345`, `@channel_12345`, `channel_12345`, `@channel #12345`),
      3) совпадению @канала и ключевых слов среди сюжетов/сырых постов того же дня.
    """
    found: list[SourceRef] = []
    seen_urls: set[str] = set()

    topics_list = list(topics)
    raw_list = list(raw_items)

    # Индекс url -> человекочитаемый label из сырых постов и сюжетов
    url_to_label: dict[str, str] = {}
    id_to_sources: dict[str, list[SourceRef]] = {}
    for it in raw_list:
        primary = SourceRef(label=it.source_name or it.source_title, url=it.source_url)
        refs = [primary, *it.extra_sources]
        id_to_sources[it.item_id.lower()] = refs
        for r in refs:
            if r.url and r.label:
                url_to_label.setdefault(r.url, r.label)
    for t in topics_list:
        for s in t.sources:
            if s.url and s.label:
                url_to_label.setdefault(s.url, s.label)

    def _add(label: str, url: str) -> None:
        clean_url = (url or "").strip().rstrip(".,;)]")
        if not clean_url.startswith(("http://", "https://")) or clean_url in seen_urls:
            return
        seen_urls.add(clean_url)
        best_label = (label or "").strip() or url_to_label.get(clean_url) or clean_url
        found.append(SourceRef(label=best_label, url=clean_url))

    # 0. Уже заполненные LLM ссылки
    for s in existing_sources:
        _add(s.label, s.url)
    if found:
        return found

    text = inspired_by_source or ""

    # 1. Прямые http(s) URL внутри inspired_by_source
    for url in re.findall(r"https?://[^\s\)\],;]+", text):
        clean = url.rstrip(".,;)]")
        _add(url_to_label.get(clean, clean), clean)

    # 2. Сырые item_id (tg_channel_12345, email_123) или @channel_12345 / channel_12345
    for m in re.finditer(r"\b(tg_[A-Za-z0-9_]+_\d+|email_\d+)\b", text, flags=re.IGNORECASE):
        key = m.group(1).lower()
        if key in id_to_sources:
            for r in id_to_sources[key]:
                _add(r.label, r.url)

    for m in re.finditer(r"(?:tg_|@|\b)([A-Za-z][A-Za-z0-9_]{2,}?)_(\d{3,})\b", text):
        ch, pid = m.group(1), m.group(2)
        if ch.lower() in {"email", "http", "https"}:
            continue
        url = f"https://t.me/{ch}/{pid}"
        _add(url_to_label.get(url, f"@{ch} (Пост #{pid})"), url)

    # 3. Упоминания вида "@channel #12345" или "@channel (Название) (Пост #12345)"
    for m in re.finditer(r"@([A-Za-z0-9_]{3,})(?:[^@]{0,55}?)#(\d{2,})\b", text):
        ch, pid = m.group(1), m.group(2)
        url = f"https://t.me/{ch}/{pid}"
        _add(url_to_label.get(url, f"@{ch} (Пост #{pid})"), url)

    if found:
        return found

    # 4. Фоллбек: сопоставление по упомянутым @каналам и пересечению слов с сюжетами того же дня
    mentioned_channels = {m.lower() for m in re.findall(r"@([A-Za-z0-9_]{3,})", text)}
    query_words = set(re.findall(r"[a-zа-яё0-9]{4,}", f"{text} {title}".lower()))

    scored: list[tuple[int, int, list[SourceRef]]] = []
    for t in topics_list:
        if not t.sources:
            continue
        t_channels = {
            m.lower()
            for s in t.sources
            for m in re.findall(r"t\.me/([A-Za-z0-9_]+)/", s.url or "")
        }
        t_words = set(
            re.findall(
                r"[a-zа-яё0-9]{4,}",
                f"{t.headline} {' '.join(t.summary_paragraphs)}".lower(),
            )
        )
        overlap = len(query_words & t_words)
        ch_match = len(mentioned_channels & t_channels)
        score = overlap + (ch_match * 6)
        if score >= 2:
            scored.append((score, ch_match, list(t.sources)))

    scored.sort(key=lambda x: (x[0], x[1]), reverse=True)
    for _score, _ch_match, t_sources in scored[:2]:
        for s in t_sources:
            if mentioned_channels:
                u_ch = re.findall(r"t\.me/([A-Za-z0-9_]+)/", s.url or "")
                if u_ch and u_ch[0].lower() in mentioned_channels:
                    _add(s.label, s.url)
            else:
                _add(s.label, s.url)
        if found and len(mentioned_channels) <= 1:
            break

    if not found and scored:
        for s in scored[0][2][:2]:
            _add(s.label, s.url)

    return found


class CategoryAgentResponse(BaseModel):
    """Ответ независимого профильного агента по одной категории."""

    category_overview: str = Field(
        description="Краткое резюме главных тенденций в этой категории за последние 24 часа (2–3 предложения)"
    )
    topics: list[SynthesizedTopic] = Field(
        default_factory=list,
        description="Полный перечень детально разобранных сюжетов категории (дубликаты одной новости из разных каналов объединяются в один сюжет со всеми ссылками)",
    )
    automation_ideas: list[AutomationIdea] = Field(
        default_factory=list,
        description="Заполняется для категорий «Автоматизация» и «Локализация и производство в РК»: конкретные прикладные идеи на основе новостей",
    )


# ==============================================================================
# Шаг 3: Схема для Финального Агента Межкатегорийных Связей (Cross-Category Linker)
# ==============================================================================


class CrossCategoryConnection(BaseModel):
    """Связь или инсайт на стыке двух и более категорий."""

    title: str = Field(description="Заголовок инсайта или связки")
    involved_categories: list[str] = Field(
        description="Названия категорий, которые пересекаются в этом выводе (минимум 2)"
    )
    analysis: str = Field(
        description="Подробное объяснение взаимосвязи, цепной реакции или системного тренда с опорой на факты дня"
    )
    actionable_takeaway: str = Field(
        description="Практический вывод, идея для бизнеса/инвестиций/автоматизации/локализации или предупреждение о риске"
    )
    sources: list[SourceRef] = Field(
        default_factory=list,
        description="Ссылки на ключевые источники, подтверждающие эту связку",
    )


class CrossLinksAgentResponse(BaseModel):
    """Ответ финального мета-аналитика по связям между категориями."""

    executive_summary: str = Field(
        description="Общая картина дня в 3–4 предложениях: главный вектор событий за сутки (включая ключевые заявления Президента/Правительства РК)"
    )
    connections: list[CrossCategoryConnection] = Field(
        default_factory=list,
        description="Межкатегорийные связи, пересечения и стратегические выводы",
    )
    key_risks_and_signals: list[str] = Field(
        default_factory=list,
        description="2–4 главных риска или сигнала дня, за которыми стоит следить",
    )


# ==============================================================================
# Итоговый объект ежедневной сводки
# ==============================================================================


class CompletedCategorySection(BaseModel):
    slug: str
    title: str
    stories_count: int
    report: CategoryAgentResponse


class DailyBrief(BaseModel):
    generated_at: datetime
    window_hours: int
    total_raw_telegram_posts: int
    total_raw_emails: int
    total_extracted_stories: int
    sections: list[CompletedCategorySection]
    cross_links: CrossLinksAgentResponse | None = None
    telegraph_url: str | None = None


# ==============================================================================
# Схемы для Ежемесячного Итогового Агента (Monthly Digest — 1-го числа в 09:00)
# ==============================================================================


class MonthlyCategoryTrend(BaseModel):
    category_slug: str = Field(description="Slug категории")
    category_title: str = Field(description="Название категории")
    main_trend_summary: str = Field(
        description="Глубокое резюме главного вектора и динамики в категории за прошедший месяц (2–3 абзаца)"
    )
    key_milestones_and_events: list[str] = Field(
        default_factory=list,
        description="Ключевые события, принятые законы/решения, крупные проекты и сделки месяца с точными цифрами и датами",
    )
    notable_numbers: list[str] = Field(
        default_factory=list,
        description="Главные цифры, суммы, тарифы, ставки и показатели месяца в этой категории",
    )
    sources: list[SourceRef] = Field(
        default_factory=list,
        description="Ссылки на ключевые первоисточники месяца",
    )


class MonthlyAgentResponse(BaseModel):
    month_label: str = Field(description="Название периода, например: 'Итоги за последние 30 дней'")
    executive_macro_overview: str = Field(
        description="Масштабная картина месяца (3–4 абзаца): главные политические, макроэкономические, производственные, регуляторные и технологические сдвиги"
    )
    category_trends: list[MonthlyCategoryTrend] = Field(
        default_factory=list,
        description="Подробный разбор трендов и главных событий месяца по каждой категории",
    )
    cross_category_structural_shifts: list[CrossCategoryConnection] = Field(
        default_factory=list,
        description="Сквозные структурные связи месяца между секторами",
    )
    top_automation_and_business_ideas: list[AutomationIdea] = Field(
        default_factory=list,
        description="Топ прикладных идей для автоматизации, локализации и бизнеса по итогам месяца",
    )
    watch_next_month: list[str] = Field(
        default_factory=list,
        description="За чем следить в следующем месяце: вступающие в силу законы, дедлайны, риски и тренды",
    )


class MonthlyBrief(BaseModel):
    generated_at: datetime
    days_covered: int
    daily_digests_count: int
    total_stories_in_month: int
    report: MonthlyAgentResponse
    telegraph_url: str | None = None


# ==============================================================================
# Схемы для Агента Глобальной Стратегии Компании (Gemini 4 Carbon High + Google Docs)
# ==============================================================================


class StrategyStoryPointer(BaseModel):
    date: str = Field(description="Дата дайджеста YYYY-MM-DD")
    category_slug: str = Field(description="Slug категории")
    topic_index: int = Field(description="1-based номер сюжета в категории", ge=1)
    why_relevant: str = Field(description="Кратко: почему это влияет на стратегию компании")


class StrategyPrefilterResponse(BaseModel):
    selected_stories: list[StrategyStoryPointer] = Field(
        default_factory=list,
        description="От 0 до 15 наиболее значимых для стратегии компании сюжетов за указанный период",
    )


class StrategyInPlaceEdit(BaseModel):
    edit_type: Literal["append_after_paragraph", "replace_exact_snippet"] = Field(
        description="'append_after_paragraph' (добавить новый абзац сразу после anchor_text, ничего не удаляя — предпочтительно!) или 'replace_exact_snippet' (точечно обновить устаревшую цифру/дату)"
    )
    section_name: str = Field(description="Название раздела стратегии, куда вносится правка")
    anchor_text: str = Field(
        description="ТОЧНАЯ дословная цитата (40–220 символов) существующего текста из живого Google Doc стратегии"
    )
    new_text: str = Field(
        description="Новый текст для вставки после anchor_text (при append_after_paragraph) или замены (при replace_exact_snippet), с цифрами и источником"
    )
    rationale: str = Field(description="Почему эта правка важна для стратегии компании")
    sources: list[SourceRef] = Field(default_factory=list, description="Первоисточники, подтверждающие правку")


class StrategyChangelogRow(BaseModel):
    event_date: str = Field(description="Дата события или дайджеста (YYYY-MM-DD)")
    event_and_source: str = Field(description="Суть события + название источника")
    affected_section: str = Field(description="Затронутый раздел стратегии")
    change_summary: str = Field(description="Краткое описание внесённого дополнения")


class GoldStandardProposal(BaseModel):
    title: str = Field(description="Суть предлагаемого пересмотра исходного золотого стандарта")
    multi_month_evidence: str = Field(description="Доказательная база устойчивой тенденции госполитики за несколько месяцев")
    proposed_revision: str = Field(description="Что именно предлагается скорректировать (требует личного согласия владельца)")
    sources: list[SourceRef] = Field(default_factory=list)


class StrategyCarbonResponse(BaseModel):
    has_material_updates: bool = Field(
        description="True, если есть реально значимые для стратегии события; False — если за период ничего существенного не произошло"
    )
    executive_summary: str = Field(
        description="Ёмкое резюме для владельца (2–4 предложения): что нового для стратегии за прошедший период"
    )
    in_place_edits: list[StrategyInPlaceEdit] = Field(
        default_factory=list,
        description="Точечные правки, вносимые в живой Google Doc стратегии",
    )
    changelog_rows: list[StrategyChangelogRow] = Field(
        default_factory=list,
        description="Записи для таблицы «Журнал стратегических обновлений» в конце документа",
    )
    gold_standard_proposals: list[GoldStandardProposal] = Field(
        default_factory=list,
        description="ТОЛЬКО при устойчивом сдвиге госполитики на горизонте нескольких месяцев: предложения пересмотра исходного золотого стандарта (не вносятся в ядро автоматически!)",
    )
