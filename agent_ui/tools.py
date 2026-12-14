from __future__ import annotations

import fnmatch
import json
import re
from pathlib import Path
from typing import Any

from .bundler import IGNORED_DIRS

MAX_TOOL_OUTPUT_CHARS = 35_000
TOOL_CALL_RE = re.compile(r"<tool_call>\s*(.*?)\s*</tool_call>", re.DOTALL | re.IGNORECASE)


def build_tools_protocol_prompt(workspace_dir: str, allow_write: bool) -> str:
    write_section = ""
    if allow_write:
        write_section = """
4. `write_file`: создать или полностью перезаписать файл.
   Аргументы: `{"path": "относительный/путь", "content": "полный текст файла"}`
5. `replace_in_file`: точечная замена фрагмента в существующем файле (предпочтительнее для правок кода).
   Аргументы: `{"path": "относительный/путь", "old_text": "точный фрагмент", "new_text": "новый фрагмент", "replace_all": false}`
"""
    else:
        write_section = "\nРежим работы: ТОЛЬКО ЧТЕНИЕ (запись и правка файлов отключены пользователем).\n"

    return f"""[Протокол локальных инструментов]
У тебя есть доступ к рабочей папке пользователя: `{workspace_dir}`.
Доступные инструменты:
1. `list_dir`: показать дерево файлов в папке.
   Аргументы: `{{"path": ".", "max_depth": 2}}`
2. `read_file`: прочитать текстовый файл с номерами строк.
   Аргументы: `{{"path": "относительный/путь", "start_line": 1, "end_line": 300}}`
3. `search_text`: найти подстроку или регулярное выражение по файлам.
   Аргументы: `{{"query": "текст_или_regex", "path": ".", "file_glob": "*"}}`
{write_section}
Правила вызова:
- Если для точного ответа нужно посмотреть файлы или внести правки — выведи ТОЛЬКО один или несколько блоков формата:
<tool_call>{{"name": "read_file", "args": {{"path": "package.json", "start_line": 1, "end_line": 100}}}}</tool_call>
- НЕ оборачивай `<tool_call>` в тройные кавычки кода (```) и не пиши финальный ответ, пока не получишь `<tool_result>` в следующем сообщении.
- Когда данных достаточно и все нужные действия выполнены — дай финальный ответ пользователю обычным Markdown без тегов `<tool_call>`.
"""


def parse_tool_calls(text: str) -> list[dict[str, Any]]:
    """Извлекает все блоки <tool_call>{...}</tool_call> из ответа модели."""
    calls: list[dict[str, Any]] = []
    for match in TOOL_CALL_RE.finditer(text or ""):
        raw = match.group(1).strip()
        # На случай если модель всё-таки завернула JSON внутри тега в ```json ... ```
        if raw.startswith("```"):
            raw = re.sub(r"^```(?:json)?\s*", "", raw)
            raw = re.sub(r"\s*```$", "", raw).strip()
        try:
            obj = json.loads(raw)
            if isinstance(obj, dict) and isinstance(obj.get("name"), str):
                calls.append({"name": obj["name"].strip(), "args": obj.get("args") or {}})
            else:
                calls.append({"name": "__parse_error__", "args": {}, "raw": raw, "error": "Ожидался JSON-объект с полем 'name'."})
        except json.JSONDecodeError as exc:
            calls.append({"name": "__parse_error__", "args": {}, "raw": raw[:400], "error": f"Невалидный JSON: {exc}"})
    return calls


def _resolve_in_workspace(workspace: Path, rel_path: str) -> Path:
    root = workspace.resolve()
    rel = (rel_path or ".").strip()
    candidate = (root / rel).resolve() if not Path(rel).is_absolute() else Path(rel).resolve()
    if candidate != root and root not in candidate.parents:
        raise PermissionError(f"Доступ запрещён: путь '{rel_path}' выходит за пределы рабочей папки '{root}'.")
    return candidate


def _truncate(text: str, limit: int = MAX_TOOL_OUTPUT_CHARS) -> str:
    if len(text) <= limit:
        return text
    return text[:limit] + f"\n... [вывод обрезан до {limit} символов] ..."


def _tool_list_dir(workspace: Path, args: dict[str, Any]) -> str:
    target = _resolve_in_workspace(workspace, str(args.get("path") or "."))
    if not target.exists():
        return f"Ошибка: путь не найден: {target}"
    if not target.is_dir():
        return f"Ошибка: это файл, а не папка: {target}"

    max_depth = max(1, min(int(args.get("max_depth") or 2), 5))
    lines: list[str] = []
    max_entries = 250

    def walk(cur: Path, depth: int, prefix: str) -> None:
        if len(lines) >= max_entries:
            return
        try:
            entries = sorted(cur.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))
        except OSError as exc:
            lines.append(f"{prefix}[ошибка чтения: {exc}]")
            return

        for entry in entries:
            if len(lines) >= max_entries:
                lines.append("... [достигнут лимит 250 элементов] ...")
                return
            if entry.is_dir() and entry.name in IGNORED_DIRS:
                continue
            if entry.is_dir():
                lines.append(f"{prefix}{entry.name}/")
                if depth < max_depth:
                    walk(entry, depth + 1, prefix + "  ")
            else:
                size = entry.stat().st_size
                lines.append(f"{prefix}{entry.name} ({size} B)")

    walk(target, 1, "")
    return "\n".join(lines) if lines else "(папка пуста)"


def _tool_read_file(workspace: Path, args: dict[str, Any]) -> str:
    path_arg = str(args.get("path") or "").strip()
    if not path_arg:
        return "Ошибка: не указан обязательный аргумент 'path'."
    target = _resolve_in_workspace(workspace, path_arg)
    if not target.is_file():
        return f"Ошибка: файл не найден: {path_arg}"

    raw = target.read_bytes()
    if b"\x00" in raw[:4096]:
        return f"Ошибка: файл '{path_arg}' бинарный ({len(raw)} байт), чтение как текста невозможно."

    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        text = raw.decode("cp1251", errors="replace")

    all_lines = text.splitlines()
    total = len(all_lines)
    start = max(1, int(args.get("start_line") or 1))
    end = min(total, int(args.get("end_line") or (start + 299)))
    if start > total and total > 0:
        return f"Файл '{path_arg}' содержит {total} строк; запрошен start_line={start}."

    numbered = [f"{i}: {all_lines[i - 1]}" for i in range(start, end + 1)]
    header = f"FILE: {path_arg} (строки {start}–{end} из {total})\n"
    return _truncate(header + "\n".join(numbered))


def _tool_search_text(workspace: Path, args: dict[str, Any]) -> str:
    query = str(args.get("query") or "")
    if not query:
        return "Ошибка: пустой аргумент 'query'."
    base = _resolve_in_workspace(workspace, str(args.get("path") or "."))
    file_glob = str(args.get("file_glob") or "*")
    max_results = max(1, min(int(args.get("max_results") or 50), 100))

    try:
        pattern = re.compile(query, re.IGNORECASE)
    except re.error:
        pattern = re.compile(re.escape(query), re.IGNORECASE)

    matches: list[str] = []
    root = workspace.resolve()

    candidates = [base] if base.is_file() else base.rglob("*")
    for p in candidates:
        if len(matches) >= max_results:
            break
        if not p.is_file():
            continue
        if any(part in IGNORED_DIRS for part in p.parts):
            continue
        if file_glob != "*" and not fnmatch.fnmatch(p.name, file_glob):
            continue
        try:
            if p.stat().st_size > 2 * 1024 * 1024:
                continue
            raw = p.read_bytes()
            if b"\x00" in raw[:2048]:
                continue
            text = raw.decode("utf-8", errors="ignore")
        except OSError:
            continue

        rel = p.relative_to(root).as_posix()
        for line_no, line in enumerate(text.splitlines(), start=1):
            if pattern.search(line):
                matches.append(f"{rel}:{line_no}: {line.strip()[:220]}")
                if len(matches) >= max_results:
                    break

    if not matches:
        return f"Совпадений для '{query}' не найдено."
    return _truncate("\n".join(matches))


def _tool_write_file(workspace: Path, args: dict[str, Any], allow_write: bool) -> str:
    if not allow_write:
        return "Ошибка: запись файлов отключена. Попросите пользователя включить опцию «Запись файлов»."
    path_arg = str(args.get("path") or "").strip()
    if not path_arg:
        return "Ошибка: не указан аргумент 'path'."
    content = str(args.get("content") if args.get("content") is not None else "")
    target = _resolve_in_workspace(workspace, path_arg)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    return f"OK: записан файл '{path_arg}' ({len(content.encode('utf-8'))} байт)."


def _tool_replace_in_file(workspace: Path, args: dict[str, Any], allow_write: bool) -> str:
    if not allow_write:
        return "Ошибка: запись файлов отключена. Попросите пользователя включить опцию «Запись файлов»."
    path_arg = str(args.get("path") or "").strip()
    old_text = args.get("old_text")
    new_text = args.get("new_text")
    replace_all = bool(args.get("replace_all", False))

    if not path_arg or not isinstance(old_text, str) or not isinstance(new_text, str):
        return "Ошибка: требуются строковые аргументы 'path', 'old_text' и 'new_text'."

    target = _resolve_in_workspace(workspace, path_arg)
    if not target.is_file():
        return f"Ошибка: файл не найден: {path_arg}"

    original = target.read_text(encoding="utf-8")
    count = original.count(old_text)
    if count == 0:
        return f"Ошибка: фрагмент old_text не найден в файле '{path_arg}'."
    if count > 1 and not replace_all:
        return f"Ошибка: найдено {count} вхождений old_text в '{path_arg}'. Уточните контекст или передайте replace_all=true."

    updated = original.replace(old_text, new_text) if replace_all else original.replace(old_text, new_text, 1)
    target.write_text(updated, encoding="utf-8")
    return f"OK: обновлено вхождений ({count if replace_all else 1}) в '{path_arg}'."


def execute_tool(
    workspace_dir: str,
    name: str,
    args: dict[str, Any],
    *,
    allow_write: bool = False,
) -> dict[str, Any]:
    if name == "__parse_error__":
        return {"ok": False, "output": args.get("error", "Ошибка разбора JSON в <tool_call>.")}

    workspace = Path(workspace_dir)
    if not workspace_dir or not workspace.is_dir():
        return {"ok": False, "output": f"Рабочая папка не найдена: '{workspace_dir}'."}

    try:
        if name == "list_dir":
            out = _tool_list_dir(workspace, args)
        elif name == "read_file":
            out = _tool_read_file(workspace, args)
        elif name == "search_text":
            out = _tool_search_text(workspace, args)
        elif name == "write_file":
            out = _tool_write_file(workspace, args, allow_write)
        elif name == "replace_in_file":
            out = _tool_replace_in_file(workspace, args, allow_write)
        else:
            return {"ok": False, "output": f"Неизвестный инструмент: '{name}'."}
        return {"ok": not out.startswith("Ошибка:"), "output": out}
    except Exception as exc:
        return {"ok": False, "output": f"Ошибка выполнения {name}: {exc}"}
