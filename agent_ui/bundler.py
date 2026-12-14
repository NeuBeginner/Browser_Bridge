from __future__ import annotations

import io
import zipfile
from dataclasses import dataclass, field
from pathlib import Path

IGNORED_DIRS = {
    ".git",
    ".svn",
    ".hg",
    "node_modules",
    "__pycache__",
    ".venv",
    "venv",
    "env",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".next",
    ".nuxt",
    "dist",
    "build",
    "target",
    ".idea",
    ".vscode",
    "coverage",
}

IGNORED_FILES = {
    ".DS_Store",
    "Thumbs.db",
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "poetry.lock",
}

TEXT_EXTENSIONS = {
    ".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".json", ".jsonc",
    ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".env", ".example",
    ".md", ".txt", ".rst", ".csv", ".tsv", ".log", ".sql", ".graphql",
    ".html", ".htm", ".css", ".scss", ".less", ".xml", ".svg",
    ".sh", ".bash", ".zsh", ".ps1", ".bat", ".cmd",
    ".c", ".h", ".cpp", ".hpp", ".cc", ".cs", ".go", ".rs", ".java", ".kt",
    ".rb", ".php", ".swift", ".dart", ".lua", ".r", ".dockerfile", ".gitignore",
    ".dockerignore", ".editorconfig", ".tf", ".hcl",
}

TEXT_FILENAMES = {
    "Dockerfile",
    "Makefile",
    "README",
    "LICENSE",
    "Procfile",
    "requirements.txt",
}

MAX_ZIP_ENTRIES = 300
MAX_ZIP_UNPACK_BYTES = 20 * 1024 * 1024  # защита от zip-бомб
MAX_SINGLE_TEXT_BYTES = 200 * 1024       # обрезка слишком крупных отдельных текстовых файлов
MAX_BUNDLE_CHARS = 700_000               # общий потолок склеенного контекста


@dataclass
class BundleResult:
    outbound_files: list[tuple[str, bytes, str]] = field(default_factory=list)
    summary_notes: list[str] = field(default_factory=list)
    bundled_count: int = 0
    skipped_count: int = 0


def _normalize_rel_path(raw: str) -> str:
    cleaned = raw.replace("\\", "/").lstrip("/")
    parts = [p for p in cleaned.split("/") if p and p not in {".", ".."}]
    return "/".join(parts)


def _should_ignore(rel_path: str) -> bool:
    parts = rel_path.split("/")
    if any(part in IGNORED_DIRS for part in parts[:-1]):
        return True
    name = parts[-1]
    if name in IGNORED_FILES or name.endswith(".pyc") or name.endswith(".pyo"):
        return True
    return False


def _looks_like_text(rel_path: str, data: bytes) -> bool:
    if not data:
        return True
    if b"\x00" in data[:8192]:
        return False
    p = Path(rel_path)
    if p.suffix.lower() in TEXT_EXTENSIONS or p.name in TEXT_FILENAMES:
        return True
    try:
        data[:8192].decode("utf-8")
        return True
    except UnicodeDecodeError:
        return False


def _decode_text(data: bytes) -> str:
    truncated = False
    if len(data) > MAX_SINGLE_TEXT_BYTES:
        data = data[:MAX_SINGLE_TEXT_BYTES]
        truncated = True
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        text = data.decode("cp1251", errors="replace")
    if truncated:
        text += "\n\n... [файл обрезан из-за размера >200 КБ] ..."
    return text


def _extract_zip(
    zip_name: str, zip_bytes: bytes
) -> tuple[list[tuple[str, bytes, str]], list[str], int]:
    extracted: list[tuple[str, bytes, str]] = []
    notes: list[str] = []
    skipped = 0
    total_unpacked = 0
    prefix = Path(zip_name).stem

    try:
        with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
            infos = [i for i in zf.infolist() if not i.is_dir()]
            for info in infos:
                if len(extracted) >= MAX_ZIP_ENTRIES:
                    skipped += 1
                    continue
                rel = _normalize_rel_path(info.filename)
                if not rel or _should_ignore(rel):
                    skipped += 1
                    continue
                if total_unpacked + info.file_size > MAX_ZIP_UNPACK_BYTES:
                    skipped += 1
                    continue
                raw = zf.read(info)
                total_unpacked += len(raw)
                extracted.append((f"{prefix}/{rel}", raw, "application/octet-stream"))
    except zipfile.BadZipFile:
        notes.append(f"Архив {zip_name} повреждён — отправлен как обычный файл.")
        return [(zip_name, zip_bytes, "application/zip")], notes, 0

    notes.append(f"Распакован архив {zip_name}: {len(extracted)} файлов (пропущено: {skipped}).")
    return extracted, notes, skipped


def prepare_attachments(
    raw_files: list[tuple[str, bytes, str]],
    *,
    max_gemini_files: int = 10,
    max_file_bytes: int = 25 * 1024 * 1024,
) -> BundleResult:
    """
    Принимает список (relative_path_or_name, bytes, content_type).
    Если есть ZIP, вложенные папки или файлов больше лимита Gemini — склеивает текстовые файлы
    в один context_bundle.txt, а бинарные документы/изображения оставляет отдельными вложениями.
    """
    res = BundleResult()
    if not raw_files:
        return res

    has_zip = any(name.lower().endswith(".zip") for name, _, _ in raw_files)
    has_folders = any("/" in _normalize_rel_path(name) for name, _, _ in raw_files)
    needs_bundling = has_zip or has_folders or len(raw_files) > max_gemini_files

    if not needs_bundling:
        for name, blob, ctype in raw_files:
            res.outbound_files.append((Path(name).name, blob, ctype))
        return res

    expanded: list[tuple[str, bytes, str]] = []
    for name, blob, ctype in raw_files:
        norm = _normalize_rel_path(name)
        if norm.lower().endswith(".zip"):
            items, notes, sk = _extract_zip(Path(norm).name, blob)
            expanded.extend(items)
            res.summary_notes.extend(notes)
            res.skipped_count += sk
        else:
            if _should_ignore(norm):
                res.skipped_count += 1
                continue
            expanded.append((norm, blob, ctype))

    text_entries: list[tuple[str, str]] = []
    binary_entries: list[tuple[str, bytes, str]] = []

    for rel, blob, ctype in expanded:
        if _looks_like_text(rel, blob):
            text_entries.append((rel, _decode_text(blob)))
        else:
            binary_entries.append((Path(rel).name, blob, ctype))

    if text_entries:
        tree_lines = [f"- {rel}" for rel, _ in text_entries]
        parts = [
            "# Склеенный контекст файлов\n",
            f"Всего текстовых/кодовых файлов: {len(text_entries)}\n",
            "## Структура\n",
            "\n".join(tree_lines),
            "\n\n## Содержимое файлов\n",
        ]
        current_len = sum(len(p) for p in parts)
        included = 0

        for rel, content in text_entries:
            block = f"\n===== FILE: {rel} =====\n{content.rstrip()}\n"
            if current_len + len(block) > MAX_BUNDLE_CHARS:
                remaining = MAX_BUNDLE_CHARS - current_len
                if remaining > 500:
                    parts.append(block[:remaining] + "\n... [общий лимит контекста достигнут] ...\n")
                    included += 1
                res.skipped_count += len(text_entries) - included
                res.summary_notes.append(
                    f"Достигнут лимит контекста ({MAX_BUNDLE_CHARS} симв.): включено {included} из {len(text_entries)} текстовых файлов."
                )
                break
            parts.append(block)
            current_len += len(block)
            included += 1

        bundle_bytes = "".join(parts).encode("utf-8")
        if len(bundle_bytes) > max_file_bytes:
            bundle_bytes = bundle_bytes[: max_file_bytes - 1024]
        res.outbound_files.append(("context_bundle.txt", bundle_bytes, "text/plain; charset=utf-8"))
        res.bundled_count = included
        res.summary_notes.append(f"Склеено текстовых файлов в context_bundle.txt: {included}.")

    # Добавляем бинарные файлы (PDF, изображения и т. д.) в оставшиеся слоты Gemini
    slots_left = max(0, max_gemini_files - len(res.outbound_files))
    for fname, blob, ctype in binary_entries[:slots_left]:
        if len(blob) <= max_file_bytes:
            res.outbound_files.append((fname, blob, ctype))
        else:
            res.skipped_count += 1
            res.summary_notes.append(f"Пропущен крупный файл {fname} (>25 МБ).")

    if len(binary_entries) > slots_left:
        extra = len(binary_entries) - slots_left
        res.skipped_count += extra
        res.summary_notes.append(f"Пропущено {extra} бинарных файлов из-за лимита {max_gemini_files} вложений.")

    return res
