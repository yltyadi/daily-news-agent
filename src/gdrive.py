from __future__ import annotations

import base64
import json
import logging
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
from google.auth.transport.requests import Request as GoogleAuthRequest
from google.oauth2 import service_account

from src.models import GoldStandardProposal, StrategyChangelogRow, StrategyInPlaceEdit

logger = logging.getLogger(__name__)

SCOPES = [
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/documents",
]

CURSOR_PREFIX = "Последнее обновление по дайджестам:"
CURSOR_RE = re.compile(r"Последнее обновление по дайджестам:\s*(\d{4}-\d{2}-\d{2})")
CURSOR_LINE_RE = re.compile(r"Последнее обновление по дайджестам:[^\n]*")


@dataclass
class GDriveDocument:
    file_id: str
    title: str
    mime_type: str
    web_url: str
    text: str
    raw_bytes: bytes | None = None
    doc_end_index: int = 1


def extract_gdrive_file_id(raw: str) -> str:
    """Извлекает Google Drive / Docs File ID как из чистого ID, так и из полной ссылки Google Docs/Drive."""
    cleaned = (raw or "").strip()
    if not cleaned:
        return ""
    m = re.search(r"/d/([a-zA-Z0-9_-]{15,})", cleaned)
    if m:
        return m.group(1)
    m2 = re.search(r"[?&]id=([a-zA-Z0-9_-]{15,})", cleaned)
    if m2:
        return m2.group(1)
    return cleaned


def _parse_service_account_info(raw_secret: str) -> dict[str, Any]:
    """Принимает JSON-строку, base64-кодированный JSON или путь к локальному .json файлу сервисного аккаунта."""
    val = (raw_secret or "").strip()
    if not val:
        raise ValueError("GDRIVE_SERVICE_ACCOUNT_JSON не задан.")

    if val.startswith("{"):
        return json.loads(val)

    possible_path = Path(val).expanduser()
    if possible_path.exists() and possible_path.is_file():
        return json.loads(possible_path.read_text(encoding="utf-8"))

    # Пробуем base64
    try:
        decoded = base64.b64decode(val).decode("utf-8")
        if decoded.strip().startswith("{"):
            return json.loads(decoded)
    except Exception:
        pass

    raise ValueError(
        "GDRIVE_SERVICE_ACCOUNT_JSON должен быть JSON-строкой ключа сервисного аккаунта Google, "
        "base64-строкой или путём к локальному .json файлу."
    )


def get_gdrive_access_token(service_account_secret: str) -> str:
    """Получает свежий OAuth2 Bearer-токен Google API через Service Account (никогда не истекает!)."""
    info = _parse_service_account_info(service_account_secret)
    creds = service_account.Credentials.from_service_account_info(info, scopes=SCOPES)
    creds.refresh(GoogleAuthRequest())
    if not creds.token:
        raise RuntimeError("Не удалось получить OAuth2 токен от Google Service Account.")
    return str(creds.token)


def _extract_structural_text(elements: list[dict[str, Any]]) -> str:
    """Извлекает чистый читаемый текст (абзацы + таблицы) из JSON-структуры Google Docs API."""
    chunks: list[str] = []
    for elem in elements:
        if "paragraph" in elem:
            para_runs: list[str] = []
            for pe in elem["paragraph"].get("elements", []):
                tr = pe.get("textRun")
                if tr and tr.get("content"):
                    para_runs.append(tr["content"])
            chunks.append("".join(para_runs))
        elif "table" in elem:
            for row in elem["table"].get("tableRows", []):
                cell_texts: list[str] = []
                for cell in row.get("tableCells", []):
                    cell_str = _extract_structural_text(cell.get("content", [])).strip().replace("\n", " ")
                    cell_texts.append(cell_str)
                chunks.append(" | ".join(cell_texts) + "\n")
    return "".join(chunks)


async def read_gdrive_document(token: str, raw_file_id: str) -> GDriveDocument:
    """
    Читает файл из приватного Google Drive в оперативную память:
      - Native Google Doc -> полный текст + endIndex через Google Docs API
      - PDF / изображение (напр. скан рукописной стратегии!) -> бинарные байты для мультимодальной передачи в Gemini
      - Plain text / Markdown -> текст
    """
    file_id = extract_gdrive_file_id(raw_file_id)
    if not file_id:
        raise ValueError("Пустой Google Drive File ID.")

    headers = {"Authorization": f"Bearer {token}"}
    async with httpx.AsyncClient(headers=headers, timeout=30.0) as client:
        meta_resp = await client.get(
            f"https://www.googleapis.com/drive/v3/files/{file_id}",
            params={"fields": "id,name,mimeType,webViewLink"},
        )
        if meta_resp.status_code != 200:
            raise RuntimeError(
                f"Не удалось прочитать файл Google Drive ({file_id}): HTTP {meta_resp.status_code} — {meta_resp.text[:300]}"
            )
        meta = meta_resp.json()
        title = str(meta.get("name") or file_id)
        mime_type = str(meta.get("mimeType") or "")
        web_url = str(meta.get("webViewLink") or f"https://docs.google.com/document/d/{file_id}/edit")

        if mime_type == "application/vnd.google-apps.document":
            doc_resp = await client.get(f"https://docs.googleapis.com/v1/documents/{file_id}")
            if doc_resp.status_code != 200:
                raise RuntimeError(
                    f"Не удалось прочитать Google Doc ({file_id}): HTTP {doc_resp.status_code} — {doc_resp.text[:300]}"
                )
            doc_json = doc_resp.json()
            body_content = doc_json.get("body", {}).get("content", [])
            full_text = _extract_structural_text(body_content)
            end_index = int(body_content[-1].get("endIndex", 1)) if body_content else 1
            return GDriveDocument(
                file_id=file_id,
                title=title,
                mime_type=mime_type,
                web_url=f"https://docs.google.com/document/d/{file_id}/edit",
                text=full_text,
                doc_end_index=end_index,
            )

        # PDF, изображения (скан рукописных заметок!) или текстовый файл
        media_resp = await client.get(
            f"https://www.googleapis.com/drive/v3/files/{file_id}",
            params={"alt": "media"},
            follow_redirects=True,
        )
        if media_resp.status_code != 200:
            raise RuntimeError(f"Не удалось скачать файл ({file_id}): HTTP {media_resp.status_code}")

        raw_bytes = media_resp.content
        text = raw_bytes.decode("utf-8", errors="replace") if mime_type.startswith("text/") else ""
        return GDriveDocument(
            file_id=file_id,
            title=title,
            mime_type=mime_type,
            web_url=web_url,
            text=text,
            raw_bytes=raw_bytes,
        )


def extract_last_update_date(doc_text: str) -> str:
    """Находит в тексте Google Doc дату последнего обработанного дайджеста (YYYY-MM-DD)."""
    m = CURSOR_RE.search(doc_text or "")
    return m.group(1) if m else ""


async def apply_in_place_google_doc_updates(
    token: str,
    doc: GDriveDocument,
    edits: list[StrategyInPlaceEdit],
    changelog_rows: list[StrategyChangelogRow],
    new_last_date: str,
    run_date_str: str,
    gold_standard_proposals: list[GoldStandardProposal] | None = None,
) -> tuple[int, int]:
    """
    Атомарно вносит точечные правки в живой Google Doc (одним вызовом batchUpdate ->
    одна чистая точка в Version History Google Docs!).
    Возвращает кортеж (applied_in_place_count, fallback_appended_count).
    """
    if doc.mime_type != "application/vnd.google-apps.document":
        raise ValueError(
            f"Живой документ стратегии должен быть Native Google Doc, а получен mimeType={doc.mime_type}."
        )

    requests: list[dict[str, Any]] = []
    applied_in_place = 0
    fallback_edits: list[StrategyInPlaceEdit] = []

    # 1. Точечные in-place правки через replaceAllText (сохраняют шрифт, стиль и отступы абзаца!)
    for edit in edits:
        anchor = edit.anchor_text.strip()
        new_body = edit.new_text.strip()
        if not anchor or not new_body:
            continue

        if anchor in doc.text:
            replacement = (
                f"{anchor}\n{new_body}" if edit.edit_type == "append_after_paragraph" else new_body
            )
            requests.append(
                {
                    "replaceAllText": {
                        "containsText": {"text": anchor, "matchCase": True},
                        "replaceText": replacement,
                    }
                }
            )
            applied_in_place += 1
        else:
            fallback_edits.append(edit)

    # 2. Обновляем дату курсора (если строка уже есть в документе)
    cursor_match = CURSOR_LINE_RE.search(doc.text)
    new_cursor_line = f"{CURSOR_PREFIX} {new_last_date}"
    if cursor_match:
        requests.append(
            {
                "replaceAllText": {
                    "containsText": {"text": cursor_match.group(0), "matchCase": True},
                    "replaceText": new_cursor_line,
                }
            }
        )

    # 3. Формируем хвостовой блок для вставки в конец документа (fallback-дополнения + журнал + предложения по стандарту)
    tail_parts: list[str] = []

    if fallback_edits:
        tail_parts.append(f"\n\n📌 Стратегические дополнения ({run_date_str}):")
        for ed in fallback_edits:
            tail_parts.append(f"• [{ed.section_name}] {ed.new_text}")

    if gold_standard_proposals:
        tail_parts.append(
            f"\n\n⚠️ ПРЕДЛОЖЕНИЯ ПЕРЕСМОТРА «ЗОЛОТОГО СТАНДАРТА» ({run_date_str} — требуют прямого согласия владельца):"
        )
        for idx, prop in enumerate(gold_standard_proposals, start=1):
            src_str = " | ".join(s.label for s in prop.sources if s.label)
            tail_parts.append(
                f"{idx}. {prop.title}\n"
                f"   Доказательная база (устойчивый тренд): {prop.multi_month_evidence}\n"
                f"   Предлагаемая корректировка: {prop.proposed_revision}"
                + (f"\n   Источники: {src_str}" if src_str else "")
            )

    if not cursor_match:
        tail_parts.append(
            f"\n\n{'─' * 50}\nЖурнал стратегических обновлений\n{new_cursor_line}\n"
            "Дата | Событие и источник | Затронутый раздел | Внесённое изменение"
        )

    for row in changelog_rows:
        tail_parts.append(
            f"• {row.event_date} | {row.event_and_source} | {row.affected_section} | {row.change_summary}"
        )

    if tail_parts:
        # Важно: в batchUpdate вставка в конец должна идти ДО replaceAllText,
        # либо отдельным запросом после — чтобы endIndex оставался точным!
        # Поэтому отправляем вставку в конец ПЕРВОЙ (до смещения длин от replaceAllText),
        # и Google Docs гарантированно вставит текст точно перед финальным '\n'!
        insert_idx = max(1, doc.doc_end_index - 1)
        requests.insert(
            0,
            {
                "insertText": {
                    "location": {"index": insert_idx},
                    "text": "\n" + "\n".join(tail_parts) + "\n",
                }
            },
        )

    if not requests:
        return 0, 0

    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    async with httpx.AsyncClient(headers=headers, timeout=30.0) as client:
        resp = await client.post(
            f"https://docs.googleapis.com/v1/documents/{doc.file_id}:batchUpdate",
            json={"requests": requests},
        )
        if resp.status_code != 200:
            raise RuntimeError(
                f"Ошибка Google Docs batchUpdate ({doc.file_id}): HTTP {resp.status_code} — {resp.text[:400]}"
            )

    logger.info(
        "Google Doc '%s' обновлён in-place: %d точечных правок, %d дополнений в конец, %d записей в журнал.",
        doc.title,
        applied_in_place,
        len(fallback_edits),
        len(changelog_rows),
    )
    return applied_in_place, len(fallback_edits)
