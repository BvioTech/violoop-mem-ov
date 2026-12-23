"""Readable legacy migration sources; no model calls or archive/file writes."""
import json
import re
from typing import NamedTuple


class MigrationLabels(NamedTuple):
    summary: str
    sources: str
    entry: str
    entity: str
    relation: str
    confidence: str
    until: str
    recorded: str


_LABELS = {
    "en": MigrationLabels("Summary", "Migration sources", "Legacy memory", "Entity", "Relation", "Confidence", "Valid until", "Recorded at"),
    "zh": MigrationLabels("摘要", "迁移来源", "旧记忆", "实体", "关系", "置信度", "有效期至", "记录时间"),
    "ja": MigrationLabels("要約", "移行元", "以前の記憶", "エンティティ", "関係", "信頼度", "有効期限", "記録日時"),
    "ko": MigrationLabels("요약", "이전 출처", "기존 기억", "개체", "관계", "신뢰도", "유효 기한", "기록 일시"),
    "fr": MigrationLabels("Résumé", "Sources de la migration", "Ancienne mémoire", "Entité", "Relation", "Confiance", "Valide jusqu’au", "Enregistré le"),
    "es": MigrationLabels("Resumen", "Fuentes de migración", "Recuerdo anterior", "Entidad", "Relación", "Confianza", "Válido hasta", "Fecha de registro"),
    "de": MigrationLabels("Zusammenfassung", "Migrationsquellen", "Frühere Erinnerung", "Entität", "Beziehung", "Konfidenz", "Gültig bis", "Erfasst am"),
    "ru": MigrationLabels("Сводка", "Источники переноса", "Прежняя запись", "Сущность", "Связь", "Уверенность", "Действует до", "Дата записи"),
    "pt": MigrationLabels("Resumo", "Fontes da migração", "Memória anterior", "Entidade", "Relação", "Confiança", "Válido até", "Data de registro"),
    "it": MigrationLabels("Riepilogo", "Fonti della migrazione", "Memoria precedente", "Entità", "Relazione", "Attendibilità", "Valido fino al", "Registrato il"),
    "ar": MigrationLabels("الملخص", "مصادر الترحيل", "ذاكرة سابقة", "كيان", "علاقة", "الثقة", "صالح حتى", "تاريخ التسجيل"),
    "id": MigrationLabels("Ringkasan", "Sumber migrasi", "Memori lama", "Entitas", "Relasi", "Keyakinan", "Berlaku hingga", "Dicatat pada"),
    "sv": MigrationLabels("Sammanfattning", "Migreringskällor", "Tidigare minne", "Entitet", "Relation", "Tillförlitlighet", "Giltig till", "Registrerat"),
    "kn": MigrationLabels("ಸಾರಾಂಶ", "ವರ್ಗಾವಣೆಯ ಮೂಲಗಳು", "ಹಿಂದಿನ ನೆನಪು", "ಘಟಕ", "ಸಂಬಂಧ", "ವಿಶ್ವಾಸ ಮಟ್ಟ", "ಮಾನ್ಯತೆಯ ಕೊನೆಯ ದಿನ", "ದಾಖಲಿಸಿದ ಸಮಯ"),
}


def migration_labels(language):
    primary = str(language or "").lower().replace("_", "-").split("-")[0]
    return _LABELS.get(primary, _LABELS["en"])


_HIDDEN_KEY = re.compile(r"^(id|.*_id|.*Id|key|curated|decay|embedding|vector)$")


def _text(value):
    return value if isinstance(value, str) else ""


def _readable(value):
    if value is None or value == "":
        return ""
    if isinstance(value, list):
        return "; ".join(filter(None, (_readable(v) for v in value)))
    if isinstance(value, dict):
        return "\n".join(f"{k}: {body}" for k, v in value.items()
                         if not _HIDDEN_KEY.fullmatch(k) and (body := _readable(v)))
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


def _records(message, labels):
    source_ids = getattr(message, "source_message_ids", None)
    if not source_ids or not all(str(i).startswith("violoop-legacy-migration:") for i in source_ids):
        raise ValueError("Expected a verified legacy migration source")
    body = "\n".join(p.text for p in message.parts if getattr(p, "type", None) == "text")
    start = body.find("\n{")
    if start < 0:
        raise ValueError("Migration source has no structured record")
    payload = json.loads(body[start + 1:])
    records = []

    def add(kind, title, content, date=""):
        records.append((kind, _text(title), content, _text(date)))

    def entity(e):
        observations = "\n\n".join(filter(None, (_readable(o) for o in e.get("observations", []))))
        facts = "\n\n".join(filter(None, [observations, _readable(e.get("properties"))]))
        add(labels.entity, e.get("name"), facts)

    def relation(r):
        title = " → ".join(filter(None, [_text(r.get("source", {}).get("name")),
                                        _text(r.get("relationType")), _text(r.get("target", {}).get("name"))]))
        facts = [_readable(r.get("properties"))]
        if r.get("confidence") is not None:
            facts.append(f"{labels.confidence}: {r['confidence']}")
        if r.get("validUntil"):
            facts.append(f"{labels.until}: {r['validUntil']}")
        add(labels.relation, title, "\n\n".join(filter(None, facts)))

    if isinstance(payload.get("entry"), dict):
        entry = payload["entry"]
        add(labels.entry, entry.get("title"), _text(entry.get("content")), entry.get("updatedAt"))
        for e in payload.get("entities", []):
            entity(e)
        for r in payload.get("relations", []):
            relation(r)
    elif "source" in payload and "target" in payload:
        relation(payload)
    elif "name" in payload:
        entity(payload)
    else:
        raise ValueError("Unsupported legacy migration record")
    return records


def render_migration_sources(messages, message_ids, labels=_LABELS["en"]):
    """Render full referenced records, deduplicated, in source-message order."""
    by_id = {m.id: m for m in messages}
    sections, seen = [], set()
    for mid in dict.fromkeys(message_ids):
        if mid not in by_id:
            raise ValueError("Referenced original migration message is missing")
        for kind, title, content, date in _records(by_id[mid], labels):
            record = (kind, title, content, date)
            if record in seen:
                continue
            seen.add(record)
            # Titles are data, not Markdown instructions. Keep them on one line.
            title = re.sub(r"[\r\n]+", " ", title)
            title = re.sub(r"([\\`*_{}\[\]<>])", r"\\\1", title)
            section = f"## {kind}: {title}"
            if date:
                section += f"\n\n{labels.recorded}: {date}"
            if content:
                section += "\n\n" + content
            sections.append(section)
    return "\n\n".join(sections)
