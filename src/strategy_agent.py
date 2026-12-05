from __future__ import annotations

import html
import io
import json
import logging
from datetime import datetime, timezone
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.utils import formatdate, make_msgid
from pathlib import Path
from typing import Any, TypeVar
from zoneinfo import ZoneInfo

from google import genai
from google.genai import types
from pydantic import BaseModel

from src.bookmarks import load_bookmarks_store
from src.config import AppConfig, PricingConfig, ROOT_DIR, load_config
from src.cost_tracker import CostTracker, UsageSummaryStats, format_usage_text_ru
from src.gdrive import (
    GDriveDocument,
    apply_in_place_google_doc_updates,
    extract_last_update_date,
    get_gdrive_access_token,
    read_gdrive_document,
)
from src.models import (
    DailyBrief,
    MonthlyBrief,
    StrategyCarbonResponse,
    StrategyPrefilterResponse,
)
from src.publisher import (
    _assemble_safe_telegram_html,
    _post_telegram_message_with_retry,
    _send_smtp_message,
)

logger = logging.getLogger(__name__)

T = TypeVar("T", bound=BaseModel)


def _load_daily_digests_after(config: AppConfig, after_date: str) -> list[DailyBrief]:
    """Загружает все ежедневные дайджесты строго новее after_date (или все, если after_date пусто)."""
    digests_dir = ROOT_DIR / config.general.daily_digests_dir
    if not digests_dir.exists():
        return []

    loaded: list[DailyBrief] = []
    for json_path in sorted(digests_dir.glob("digest_*.json")):
        day_str = json_path.stem.replace("digest_", "")
        if after_date and day_str <= after_date:
            continue
        try:
            loaded.append(DailyBrief.model_validate_json(json_path.read_text(encoding="utf-8")))
        except Exception as exc:
            logger.warning("Не удалось прочитать дайджест %s: %s", json_path.name, exc)

    loaded.sort(key=lambda b: b.generated_at)
    return loaded


def _load_monthly_reports(config: AppConfig) -> list[MonthlyBrief]:
    """Загружает сохранённые ежемесячные стратегические доклады для проверки многомесячных трендов."""
    monthly_dir = ROOT_DIR / config.general.monthly_digests_dir
    if not monthly_dir.exists():
        return []

    loaded: list[MonthlyBrief] = []
    for json_path in sorted(monthly_dir.glob("monthly_*.json")):
        try:
            loaded.append(MonthlyBrief.model_validate_json(json_path.read_text(encoding="utf-8")))
        except Exception as exc:
            logger.warning("Не удалось прочитать месячный доклад %s: %s", json_path.name, exc)
    return loaded[-6:]


async def _call_gemini_structured(
    client: genai.Client,
    cost_tracker: CostTracker,
    stage_name: str,
    model_name: str,
    thinking_level: str,
    temperature: float,
    pricing: PricingConfig,
    system_instruction: str,
    contents: Any,
    schema: type[T],
) -> T:
    thinking_cfg = None
    lvl = (thinking_level or "").strip().lower()
    if lvl in {"minimal", "low", "medium", "high"}:
        try:
            thinking_cfg = types.ThinkingConfig(thinking_level=lvl)  # type: ignore[arg-type]
        except Exception:
            thinking_cfg = None

    gen_config = types.GenerateContentConfig(
        system_instruction=system_instruction,
        temperature=temperature,
        response_mime_type="application/json",
        response_schema=schema,
        thinking_config=thinking_cfg,
    )

    response = await client.aio.models.generate_content(
        model=model_name,
        contents=contents,
        config=gen_config,
    )

    rec = cost_tracker.record_response(
        stage=stage_name,
        response=response,
        model_override=model_name,
        pricing_override=pricing,
    )
    logger.info(
        "[LLM %s | %s] in=%d, out=%d, think=%d | cost=$%.4f",
        stage_name,
        model_name,
        rec.input_tokens,
        rec.output_tokens,
        rec.thinking_tokens,
        rec.cost_usd,
    )

    if getattr(response, "parsed", None) is not None and isinstance(response.parsed, schema):
        return response.parsed
    return schema.model_validate_json((response.text or "").strip())


def _build_compact_news_index(daily_briefs: list[DailyBrief]) -> list[dict[str, Any]]:
    """Компактный индекс заголовков всех новых дайджестов для быстрого и дешёвого префильтра."""
    index_days: list[dict[str, Any]] = []
    for db in daily_briefs:
        day_str = db.generated_at.strftime("%Y-%m-%d")
        cats: dict[str, list[str]] = {}
        for sec in db.sections:
            if sec.report.topics:
                cats[sec.slug] = [
                    f"{i}. {f'[{t.subsection}] ' if t.subsection else ''}{t.headline}"
                    for i, t in enumerate(sec.report.topics, start=1)
                ]
        index_days.append(
            {
                "date": day_str,
                "summary": db.cross_links.executive_summary if db.cross_links else "",
                "categories": cats,
            }
        )
    return index_days


def _extract_selected_full_stories(
    daily_briefs: list[DailyBrief],
    prefilter: StrategyPrefilterResponse,
) -> list[dict[str, Any]]:
    by_date = {db.generated_at.strftime("%Y-%m-%d"): db for db in daily_briefs}
    selected_full: list[dict[str, Any]] = []
    seen: set[tuple[str, str, int]] = set()

    for ptr in prefilter.selected_stories[:15]:
        key = (ptr.date, ptr.category_slug, ptr.topic_index)
        if key in seen:
            continue
        seen.add(key)

        db = by_date.get(ptr.date)
        if not db:
            continue
        sec = next((s for s in db.sections if s.slug == ptr.category_slug), None)
        if not sec or not (1 <= ptr.topic_index <= len(sec.report.topics)):
            continue
        t = sec.report.topics[ptr.topic_index - 1]
        selected_full.append(
            {
                "date": ptr.date,
                "category": sec.title,
                "subsection": t.subsection,
                "headline": t.headline,
                "paragraphs": t.summary_paragraphs,
                "figures": t.key_figures_and_facts,
                "implications": t.implications_or_context,
                "sources": [s.model_dump() for s in t.sources[:3]],
            }
        )
    return selected_full


async def _send_private_strategy_telegram(
    config: AppConfig,
    living_doc: GDriveDocument,
    result: StrategyCarbonResponse,
    after_date: str,
    latest_date: str,
    applied_in_place: int,
    fallback_appended: int,
    stats: UsageSummaryStats,
    dry_run: bool,
) -> None:
    """Отправляет краткую приватную сводку обновлений стратегии в Telegram (НЕ в публичный Telegraph!)."""
    if not config.delivery.send_telegram_bot or not config.tg_bot_token or not config.tg_chat_id:
        return

    period_lbl = f"после {after_date} → {latest_date}" if after_date else f"все доступные → {latest_date}"
    mode_tag = " [DRY-RUN — Google Doc НЕ изменён]" if dry_run else ""

    lines: list[str] = [
        f"🎯 <b>Обновление Стратегии Компании ({html.escape(config.strategy.model)} / {html.escape(config.strategy.thinking_level)})</b>{mode_tag}",
        f"Период дайджестов: <b>{html.escape(period_lbl)}</b>",
        f"📄 <b><a href=\"{html.escape(living_doc.web_url, quote=True)}\">Открыть живую Стратегию в Google Docs</a></b>",
        "",
        "🧭 <b>Стратегическое резюме:</b>",
        html.escape(result.executive_summary),
        "",
    ]

    if result.has_material_updates and result.in_place_edits:
        lines.append(
            f"✏️ <b>Внесено правок:</b> {len(result.in_place_edits)} "
            f"(in-place: {applied_in_place}, в блок дополнений: {fallback_appended})"
        )
        for idx, ed in enumerate(result.in_place_edits[:8], start=1):
            src_part = ""
            if ed.sources and ed.sources[0].url.startswith("http"):
                src_part = f" (<a href=\"{html.escape(ed.sources[0].url, quote=True)}\">{html.escape(ed.sources[0].label)}</a>)"
            lines.append(f"• <b>{idx}. [{html.escape(ed.section_name)}]</b> {html.escape(ed.rationale[:180])}{src_part}")
    else:
        lines.append("✅ Критичных изменений для пересмотра стратегии за этот период нет.")

    if result.gold_standard_proposals:
        lines.append("")
        lines.append(f"⚠️ <b>Предложения пересмотра «Золотого стандарта» ({len(result.gold_standard_proposals)} шт. — требуют вашего решения):</b>")
        for p in result.gold_standard_proposals[:3]:
            lines.append(f"• <b>{html.escape(p.title)}</b> — {html.escape(p.proposed_revision[:180])}")

    footer_html = html.escape(format_usage_text_ru(stats))
    full_msg = _assemble_safe_telegram_html(lines, footer_html, max_chars=4000)

    api_url = f"https://api.telegram.org/bot{config.tg_bot_token}/sendMessage"
    await _post_telegram_message_with_retry(
        api_url,
        {
            "chat_id": config.tg_chat_id,
            "text": full_msg,
            "parse_mode": "HTML",
            "link_preview_options": {"is_disabled": True},
        },
    )


def _send_private_strategy_email(
    config: AppConfig,
    living_doc: GDriveDocument,
    result: StrategyCarbonResponse,
    after_date: str,
    latest_date: str,
    stats: UsageSummaryStats,
) -> None:
    """Отправляет подробный приватный HTML-отчёт о внесённых правках в стратегию на Email."""
    if not config.delivery.send_email_digest or not config.gmail_user or not config.gmail_app_password or not config.recipient_email:
        return

    period_lbl = f"после {after_date} по {latest_date}" if after_date else f"по {latest_date}"
    parts: list[str] = [
        "<!DOCTYPE html><html><head><meta charset='utf-8'><style>",
        "body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #1f2937; line-height: 1.6; max-width: 840px; margin: 0 auto; padding: 20px; background: #f9fafb; }",
        ".card { background: #fff; border-radius: 12px; padding: 22px; margin-bottom: 18px; border: 1px solid #e5e7eb; }",
        ".overview { background: #eff6ff; border-left: 4px solid #2563eb; padding: 12px 16px; border-radius: 6px; }",
        ".warn { background: #fef3c7; border-left: 4px solid #d97706; padding: 12px 16px; border-radius: 6px; margin-top: 12px; }",
        ".meta { color: #4b5563; font-size: 13.5px; }",
        "</style></head><body>",
        "<div class='card'>",
        f"<h1>🎯 Обновление Глобальной Стратегии ({html.escape(latest_date)})</h1>",
        f"<p class='meta'>Документ: <b>{html.escape(living_doc.title)}</b> | Период дайджестов: <b>{html.escape(period_lbl)}</b></p>",
        f"<div class='overview'><b>🧭 Резюме ({html.escape(config.strategy.model)} / {html.escape(config.strategy.thinking_level)}):</b><br>{html.escape(result.executive_summary)}</div>",
        "</div>",
    ]

    if result.in_place_edits:
        parts.append(f"<div class='card'><h2>✏️ Внесённые правки в Google Doc ({len(result.in_place_edits)})</h2>")
        for idx, ed in enumerate(result.in_place_edits, start=1):
            src_labels = " | ".join(f"<b>{html.escape(s.label)}</b>" for s in ed.sources if s.label)
            parts.append(
                f"<h3>{idx}. [{html.escape(ed.section_name)}]</h3>"
                f"<p><b>Обоснование:</b> {html.escape(ed.rationale)}</p>"
                f"<p><b>Добавленный текст:</b> {html.escape(ed.new_text)}</p>"
                + (f"<p class='meta'>📌 Источники: {src_labels}</p>" if src_labels else "")
                + "<hr style='border:none;border-top:1px solid #f3f4f6;'>"
            )
        parts.append("</div>")

    if result.gold_standard_proposals:
        parts.append("<div class='card'><h2>⚠️ Предложения пересмотра «Золотого стандарта»</h2>")
        for prop in result.gold_standard_proposals:
            parts.append(
                "<div class='warn'>"
                f"<b>{html.escape(prop.title)}</b><br>"
                f"<b>Многомесячные основания:</b> {html.escape(prop.multi_month_evidence)}<br>"
                f"<b>Предложение:</b> {html.escape(prop.proposed_revision)}"
                "</div>"
            )
        parts.append("</div>")

    cur = stats.current_run
    parts.append(
        "<div class='card'><h3>💰 Расход запуска</h3>"
        f"<p class='meta'>Модели: <b>{html.escape(cur.model)}</b> | Токены: <b>{cur.total_tokens:,}</b> "
        f"(in: {cur.input_tokens:,}, out: {cur.output_tokens:,}, think: {cur.thinking_tokens:,}) | "
        f"Стоимость: <b>${cur.cost_usd:.4f}</b></p></div></body></html>"
    )

    msg = MIMEMultipart("alternative")
    msg["Subject"] = f"Обновление Глобальной Стратегии Компании ({latest_date})"
    msg["From"] = f"Daily News Strategy <{config.gmail_user}>"
    msg["To"] = config.recipient_email
    msg["Date"] = formatdate(localtime=True)
    msg["Message-ID"] = make_msgid(domain="gmail.com")
    msg.attach(MIMEText(result.executive_summary, "plain", "utf-8"))
    msg.attach(MIMEText("\n".join(parts), "html", "utf-8"))

    _send_smtp_message(config, msg)


async def run_strategy_pipeline(dry_run: bool = False) -> int:
    """
    Приватный on-demand пайплайн актуализации Глобальной Стратегии компании:
      1. Читает приватные Google Docs (Золотой Стандарт + Живая Стратегия) из Google Drive в RAM.
      2. Берёт ТОЛЬКО новые ежедневные дайджесты и закладки после курсора `after_date` из документа (+ месячные отчёты).
      3. Префильтр (gemini-3.8-flash) отбирает <=15 релевантных сюжетов.
      4. Главный стратег (gemini-4-carbon, thinking_level='high') формирует точечные правки in-place.
      5. Атомарно обновляет живой Google Doc (1 запись в Version History) и шлёт приватную сводку в Telegram и Email.
      НИЧЕГО из стратегии не сохраняется в публичный GitHub и не публикуется в Telegraph!
    """
    config = load_config()
    if not config.gemini_api_key:
        logger.error("ОШИБКА: GEMINI_API_KEY не задан!")
        return 1
    if not config.gdrive_service_account_json or not config.strategy_living_doc_id:
        logger.error(
            "ОШИБКА: для режима --mode strategy необходимо задать GDRIVE_SERVICE_ACCOUNT_JSON "
            "и STRATEGY_LIVING_DOC_ID в .env или GitHub Secrets! См. GOOGLE_DRIVE_STRATEGY_SETUP.md."
        )
        return 1

    try:
        local_tz = ZoneInfo(config.schedule.timezone)
        now_local = datetime.now(timezone.utc).astimezone(local_tz)
    except Exception:
        now_local = datetime.now(timezone.utc)
    run_date_str = now_local.strftime("%Y-%m-%d")

    logger.info("Шаг 1/4: Подключение к приватному Google Drive (в RAM, без сохранения в git)...")
    gdrive_token = get_gdrive_access_token(config.gdrive_service_account_json)
    living_doc = await read_gdrive_document(gdrive_token, config.strategy_living_doc_id)
    logger.info("Загружена живая стратегия Google Doc: '%s' (%d символов)", living_doc.title, len(living_doc.text))

    original_doc: GDriveDocument | None = None
    if config.strategy_original_doc_id:
        original_doc = await read_gdrive_document(gdrive_token, config.strategy_original_doc_id)
        logger.info(
            "Загружен оригинал «Золотой стандарт» (read-only): '%s' (%s)",
            original_doc.title,
            original_doc.mime_type,
        )

    after_date = extract_last_update_date(living_doc.text)
    daily_briefs = _load_daily_digests_after(config, after_date=after_date)
    monthly_reports = _load_monthly_reports(config)

    store = load_bookmarks_store()
    new_bookmarks = [
        b.model_dump(mode="json")
        for b in store.items
        if not after_date or b.digest_date > after_date or b.saved_at[:10] > after_date
    ]
    new_ideas = [
        i.model_dump(mode="json")
        for i in store.idea_items
        if not after_date or i.digest_date > after_date or i.saved_at[:10] > after_date
    ]

    if not daily_briefs and not new_bookmarks and not new_ideas:
        logger.info("Новых дайджестов и закладок после %s нет — обновление не требуется.", after_date)
        return 0

    latest_date = (
        daily_briefs[-1].generated_at.strftime("%Y-%m-%d") if daily_briefs else run_date_str
    )
    logger.info(
        "Период анализа: после '%s' -> '%s' (новых дайджестов: %d, закладок: %d, идей: %d, месячных отчётов: %d)",
        after_date or "первый запуск",
        latest_date,
        len(daily_briefs),
        len(new_bookmarks),
        len(new_ideas),
        len(monthly_reports),
    )

    client = genai.Client(api_key=config.gemini_api_key)
    cost_tracker = CostTracker(
        model=config.strategy.model,
        pricing=config.strategy.pricing_per_1m_tokens,
        history_file=config.usage_history_file,
    )

    # Шаг 2/4: Быстрый и дешёвый префильтр релевантных сюжетов (gemini-3.8-flash)
    selected_stories: list[dict[str, Any]] = []
    if daily_briefs:
        logger.info("Шаг 2/4: Отбор релевантных для стратегии сюжетов (%s)...", config.strategy.prefilter_model)
        news_index = _build_compact_news_index(daily_briefs)
        prefilter_prompt = (
            "Ниже приведён Глобальный стратегический план компании и компактный индекс новостей за прошедший период.\n"
            "Выбери от 0 до 15 НАИБОЛЕЕ ЗНАЧИМЫХ сюжетов, которые прямо влияют на вертикали, рынки, налоги, риски "
            "или возможности компании. Не выбирай второстепенный шум.\n\n"
            f"=== ТЕКУЩАЯ СТРАТЕГИЯ КОМПАНИИ ===\n{living_doc.text[:35000]}\n\n"
            f"=== ИНДЕКС НОВОСТЕЙ ===\n{json.dumps(news_index, ensure_ascii=False, separators=(',', ':'))}"
        )
        prefilter_res = await _call_gemini_structured(
            client=client,
            cost_tracker=cost_tracker,
            stage_name="strategy_prefilter",
            model_name=config.strategy.prefilter_model,
            thinking_level=config.strategy.prefilter_thinking_level,
            temperature=0.1,
            pricing=config.llm.pricing_per_1m_tokens,
            system_instruction="Ты — точный аналитик-фильтр, отбирающий новости под конкретную стратегию компании.",
            contents=prefilter_prompt,
            schema=StrategyPrefilterResponse,
        )
        selected_stories = _extract_selected_full_stories(daily_briefs, prefilter_res)
        logger.info("Отобрано %d полных сюжетов для глубокого разбора в Gemini 4 Carbon.", len(selected_stories))

    # Шаг 3/4: Глубокий стратегический синтез (gemini-4-carbon, thinking_level="high")
    logger.info(
        "Шаг 3/4: Глубокий стратегический анализ и подготовка in-place правок (%s, thinking=%s)...",
        config.strategy.model,
        config.strategy.thinking_level,
    )
    monthly_brief_payload = [
        {
            "month": m.report.month_label,
            "macro_overview": m.report.executive_macro_overview,
            "structural_shifts": [c.model_dump() for c in m.report.cross_category_structural_shifts],
            "watch_next_month": m.report.watch_next_month,
        }
        for m in monthly_reports
    ]

    context_text = (
        f"Дата запуска: {run_date_str}\n"
        f"Период новых дайджестов: после '{after_date or 'первый запуск'}' по '{latest_date}'\n\n"
        f"=== ЖИВОЙ ДОКУМЕНТ СТРАТЕГИИ (Google Doc '{living_doc.title}' — используй дословные цитаты из него для anchor_text!) ===\n"
        f"{living_doc.text}\n\n"
        f"=== ОТОБРАННЫЕ ПОЛНЫЕ СЮЖЕТЫ ({len(selected_stories)} шт.) ===\n"
        f"{json.dumps(selected_stories, ensure_ascii=False, separators=(',', ':'))}\n\n"
        f"=== ЛИЧНЫЕ ЗАКЛАДКИ ВЛАДЕЛЬЦА ({len(new_bookmarks)} новостей, {len(new_ideas)} идей) ===\n"
        f"{json.dumps({'saved_news': new_bookmarks, 'saved_ideas': new_ideas}, ensure_ascii=False, separators=(',', ':'))}\n\n"
        f"=== ЕЖЕМЕСЯЧНЫЕ СТРАТЕГИЧЕСКИЕ ТРЕНДЫ ({len(monthly_brief_payload)} мес., для оценки устойчивых сдвигов госполитики) ===\n"
        f"{json.dumps(monthly_brief_payload, ensure_ascii=False, separators=(',', ':'))}"
    )

    contents: list[Any] = []
    uploaded_file_name: str | None = None
    if original_doc:
        if original_doc.text:
            contents.append(
                f"=== ОРИГИНАЛЬНАЯ РУКОПИСНАЯ СТРАТЕГИЯ ВЛАДЕЛЬЦА («ЗОЛОТОЙ СТАНДАРТ» — READ-ONLY) ===\n"
                f"{original_doc.text}"
            )
        elif original_doc.raw_bytes and original_doc.mime_type:
            contents.append("Ниже приложен оригинал рукописной стратегии владельца («ЗОЛОТОЙ СТАНДАРТ» — READ-ONLY):")
            if len(original_doc.raw_bytes) > 2_000_000:
                logger.info(
                    "Загрузка крупного PDF/скана (%.1f МБ) через Gemini Files API (будет удалён сразу после анализа)...",
                    len(original_doc.raw_bytes) / (1024 * 1024),
                )
                uploaded = await client.aio.files.upload(
                    file=io.BytesIO(original_doc.raw_bytes),
                    config={"mime_type": original_doc.mime_type},
                )
                uploaded_file_name = uploaded.name
                contents.append(uploaded)
            else:
                contents.append(types.Part.from_bytes(data=original_doc.raw_bytes, mime_type=original_doc.mime_type))
    contents.append(context_text)

    try:
        strategy_result = await _call_gemini_structured(
            client=client,
            cost_tracker=cost_tracker,
            stage_name=f"strategy_{config.strategy.model}",
            model_name=config.strategy.model,
            thinking_level=config.strategy.thinking_level,
            temperature=config.strategy.temperature,
            pricing=config.strategy.pricing_per_1m_tokens,
            system_instruction=config.strategy.load_skill_text(),
            contents=contents,
            schema=StrategyCarbonResponse,
        )
    finally:
        if uploaded_file_name:
            try:
                await client.aio.files.delete(name=uploaded_file_name)
                logger.info("Временный файл %s удалён из Gemini Files API.", uploaded_file_name)
            except Exception as exc:
                logger.warning("Не удалось удалить временный файл %s: %s", uploaded_file_name, exc)

    usage_stats = cost_tracker.finalize_and_save()
    logger.info("\n%s", format_usage_text_ru(usage_stats))

    # Шаг 4/4: Точечное обновление приватного Google Doc + приватное уведомление в Telegram & Email
    applied_in_place, fallback_appended = 0, 0
    if not dry_run:
        if strategy_result.has_material_updates or strategy_result.gold_standard_proposals or latest_date != after_date:
            applied_in_place, fallback_appended = await apply_in_place_google_doc_updates(
                token=gdrive_token,
                doc=living_doc,
                edits=strategy_result.in_place_edits if strategy_result.has_material_updates else [],
                changelog_rows=strategy_result.changelog_rows if strategy_result.has_material_updates else [],
                new_last_date=latest_date,
                run_date_str=run_date_str,
                gold_standard_proposals=strategy_result.gold_standard_proposals,
            )

        await _send_private_strategy_telegram(
            config=config,
            living_doc=living_doc,
            result=strategy_result,
            after_date=after_date,
            latest_date=latest_date,
            applied_in_place=applied_in_place,
            fallback_appended=fallback_appended,
            stats=usage_stats,
            dry_run=False,
        )
        _send_private_strategy_email(
            config=config,
            living_doc=living_doc,
            result=strategy_result,
            after_date=after_date,
            latest_date=latest_date,
            stats=usage_stats,
        )
    else:
        # В dry-run режиме сохраняем предпросмотр ТОЛЬКО в локальную untracked папку output/
        out_dir = ROOT_DIR / "output"
        out_dir.mkdir(parents=True, exist_ok=True)
        preview_path = out_dir / f"strategy_preview_{run_date_str}.json"
        preview_path.write_text(
            json.dumps(strategy_result.model_dump(mode="json"), ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        logger.info("DRY-RUN: предпросмотр правок сохранён локально в %s (Google Doc не изменён).", preview_path)

    return 0
