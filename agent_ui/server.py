from __future__ import annotations

import json
import os
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, PlainTextResponse
from pydantic import BaseModel

from .bundler import prepare_attachments
from .tools import build_tools_protocol_prompt, execute_tool, parse_tool_calls

BASE_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = BASE_DIR.parent
STATIC_DIR = BASE_DIR / "static"
DB_PATH = BASE_DIR / "agent.db"

DEFAULT_BRIDGE_URL = (
    "https://iozornick14--playwright-qa-runner-api-gemini-ask.us-east.modal.run"
)
MAX_GEMINI_FILES = 10
MAX_RAW_UPLOAD_FILES = 300
MAX_FILE_BYTES = 25 * 1024 * 1024
MAX_TOTAL_UPLOAD_BYTES = 60 * 1024 * 1024
DEFAULT_MAX_TOOL_STEPS = 8
AVAILABLE_MODELS = ["Fast", "Pro", "Thinking", "Auto"]


def _load_env_file(path: Path) -> None:
    if not path.is_file():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


_load_env_file(PROJECT_ROOT / ".env")
_load_env_file(BASE_DIR / ".env")

BRIDGE_API_URL = os.environ.get("BRIDGE_API_URL", DEFAULT_BRIDGE_URL).strip()
BRIDGE_API_KEY = os.environ.get("BRIDGE_API_KEY", "").strip()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def _ensure_column(conn: sqlite3.Connection, table: str, col: str, col_def: str) -> None:
    cols = {r["name"] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}
    if col not in cols:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} {col_def}")


def init_db() -> None:
    with _db() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS profiles (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                system_prompt TEXT NOT NULL DEFAULT '',
                default_model TEXT NOT NULL DEFAULT 'Pro',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                profile_id TEXT,
                chat_url TEXT NOT NULL DEFAULT '',
                model TEXT NOT NULL DEFAULT 'Pro',
                workspace_dir TEXT NOT NULL DEFAULT '',
                tools_enabled INTEGER NOT NULL DEFAULT 0,
                allow_write INTEGER NOT NULL DEFAULT 0,
                tools_announced INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE SET NULL
            );

            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                attachments_json TEXT NOT NULL DEFAULT '[]',
                tool_steps_json TEXT NOT NULL DEFAULT '[]',
                model_selected TEXT NOT NULL DEFAULT '',
                markdown_source TEXT NOT NULL DEFAULT '',
                elapsed_ms INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            """
        )

        # Безопасная миграция, если agent.db уже существовала от v1
        _ensure_column(conn, "sessions", "workspace_dir", "TEXT NOT NULL DEFAULT ''")
        _ensure_column(conn, "sessions", "tools_enabled", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(conn, "sessions", "allow_write", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(conn, "sessions", "tools_announced", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(conn, "messages", "tool_steps_json", "TEXT NOT NULL DEFAULT '[]'")

        count = conn.execute("SELECT COUNT(*) FROM profiles").fetchone()[0]
        if count == 0:
            now = _now_iso()
            defaults = [
                (
                    "general",
                    "Универсальный ассистент",
                    "Отвечай чётко, структурно и по делу на языке пользователя. Если приложены файлы, опирайся на точные факты из них.",
                    "Pro",
                    now,
                ),
                (
                    "analyst",
                    "Аналитик документов",
                    "Ты аналитик документов, таблиц и отчётов. Разбирай вложенные файлы максимально предметно: ключевые выводы, цифры, риски, несоответствия и конкретные рекомендации в структурированном Markdown.",
                    "Pro",
                    now,
                ),
                (
                    "engineer",
                    "Инженер / Код-ревью",
                    "Ты старший инженер-разработчик. При анализе кода, логов и конфигов находи корневые причины, уязвимости и крайние случаи. Давай минимальные, готовые к применению патчи без воды.",
                    "Thinking",
                    now,
                ),
                (
                    "raw",
                    "Без системного промпта",
                    "",
                    "Fast",
                    now,
                ),
            ]
            conn.executemany(
                "INSERT INTO profiles (id, name, system_prompt, default_model, created_at) VALUES (?, ?, ?, ?, ?)",
                defaults,
            )


init_db()

app = FastAPI(title="Browser Bridge Local Agent")


class ProfileIn(BaseModel):
    name: str
    system_prompt: str = ""
    default_model: str = "Pro"


class WorkspaceCheckIn(BaseModel):
    path: str


async def _call_bridge(
    *,
    prompt: str,
    chat_url: str,
    model: str,
    timeout_sec: int,
    files: list[tuple[str, bytes, str]] | None = None,
) -> dict[str, Any]:
    headers = {"Authorization": f"Bearer {BRIDGE_API_KEY}"}
    target_url = chat_url or "https://gemini.google.com/app"

    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(float(timeout_sec) + 120.0, connect=20.0),
            follow_redirects=True,
        ) as client:
            if files:
                form_data = {
                    "prompt": prompt,
                    "chat_url": target_url,
                    "model": model,
                    "timeout_sec": str(timeout_sec),
                    "return_screenshot": "false",
                }
                multipart_files = [("files", (fname, blob, ctype)) for fname, blob, ctype in files]
                resp = await client.post(BRIDGE_API_URL, headers=headers, data=form_data, files=multipart_files)
            else:
                json_body = {
                    "prompt": prompt,
                    "chat_url": target_url,
                    "model": model,
                    "timeout_sec": timeout_sec,
                    "return_screenshot": False,
                }
                resp = await client.post(BRIDGE_API_URL, headers=headers, json=json_body)
    except httpx.TimeoutException as exc:
        raise HTTPException(status_code=504, detail=f"Таймаут ожидания ответа от Modal/Gemini: {exc}") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"Ошибка сети при обращении к Browser Bridge: {exc}") from exc

    if resp.status_code >= 400:
        detail: Any
        try:
            detail = resp.json().get("detail", resp.text)
        except Exception:
            detail = resp.text[:1000]
        if isinstance(detail, dict):
            msg = detail.get("error") or json.dumps(detail, ensure_ascii=False)
            if detail.get("error_code") == "PROXY_UNAVAILABLE":
                msg = f"Прокси-мост недоступен (проверьте start_bridge.ps1): {msg}"
        else:
            msg = str(detail)
        raise HTTPException(status_code=resp.status_code, detail=msg)

    return resp.json()


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/config")
def get_config() -> dict[str, Any]:
    return {
        "bridge_configured": bool(BRIDGE_API_KEY and BRIDGE_API_URL),
        "bridge_url": BRIDGE_API_URL,
        "default_workspace": str(PROJECT_ROOT),
        "models": AVAILABLE_MODELS,
        "max_files": MAX_GEMINI_FILES,
        "max_raw_files": MAX_RAW_UPLOAD_FILES,
        "max_file_mb": MAX_FILE_BYTES // (1024 * 1024),
    }


@app.post("/api/workspace/check")
def check_workspace(body: WorkspaceCheckIn) -> dict[str, Any]:
    raw = body.path.strip()
    if not raw:
        return {"ok": False, "detail": "Укажите путь к папке."}
    p = Path(raw).expanduser()
    if not p.exists() or not p.is_dir():
        return {"ok": False, "detail": f"Папка не найдена: {raw}"}
    resolved = str(p.resolve())
    items = sum(1 for _ in p.iterdir())
    return {"ok": True, "path": resolved, "entries": items}


@app.get("/api/profiles")
def list_profiles() -> list[dict[str, Any]]:
    with _db() as conn:
        rows = conn.execute(
            "SELECT id, name, system_prompt, default_model, created_at FROM profiles ORDER BY rowid ASC"
        ).fetchall()
    return [dict(r) for r in rows]


@app.post("/api/profiles")
def create_profile(body: ProfileIn) -> dict[str, Any]:
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Название профиля не может быть пустым.")
    pid = uuid.uuid4().hex[:10]
    now = _now_iso()
    with _db() as conn:
        conn.execute(
            "INSERT INTO profiles (id, name, system_prompt, default_model, created_at) VALUES (?, ?, ?, ?, ?)",
            (pid, name, body.system_prompt.strip(), body.default_model or "Pro", now),
        )
    return {
        "id": pid,
        "name": name,
        "system_prompt": body.system_prompt.strip(),
        "default_model": body.default_model or "Pro",
        "created_at": now,
    }


@app.put("/api/profiles/{profile_id}")
def update_profile(profile_id: str, body: ProfileIn) -> dict[str, Any]:
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Название профиля не может быть пустым.")
    with _db() as conn:
        cur = conn.execute(
            "UPDATE profiles SET name = ?, system_prompt = ?, default_model = ? WHERE id = ?",
            (name, body.system_prompt.strip(), body.default_model or "Pro", profile_id),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Профиль не найден.")
        row = conn.execute(
            "SELECT id, name, system_prompt, default_model, created_at FROM profiles WHERE id = ?",
            (profile_id,),
        ).fetchone()
    return dict(row)


@app.delete("/api/profiles/{profile_id}")
def delete_profile(profile_id: str) -> dict[str, bool]:
    with _db() as conn:
        cur = conn.execute("DELETE FROM profiles WHERE id = ?", (profile_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Профиль не найден.")
    return {"ok": True}


@app.get("/api/sessions")
def list_sessions() -> list[dict[str, Any]]:
    with _db() as conn:
        rows = conn.execute(
            """
            SELECT s.id, s.title, s.profile_id, s.chat_url, s.model,
                   s.workspace_dir, s.tools_enabled, s.allow_write,
                   s.created_at, s.updated_at, p.name AS profile_name
            FROM sessions s
            LEFT JOIN profiles p ON p.id = s.profile_id
            ORDER BY s.updated_at DESC
            """
        ).fetchall()
    return [dict(r) for r in rows]


@app.get("/api/sessions/{session_id}")
def get_session(session_id: str) -> dict[str, Any]:
    with _db() as conn:
        sess = conn.execute(
            """
            SELECT s.id, s.title, s.profile_id, s.chat_url, s.model,
                   s.workspace_dir, s.tools_enabled, s.allow_write,
                   s.created_at, s.updated_at, p.name AS profile_name
            FROM sessions s
            LEFT JOIN profiles p ON p.id = s.profile_id
            WHERE s.id = ?
            """,
            (session_id,),
        ).fetchone()
        if not sess:
            raise HTTPException(status_code=404, detail="Сессия не найдена.")
        msgs = conn.execute(
            """
            SELECT id, role, content, attachments_json, tool_steps_json,
                   model_selected, markdown_source, elapsed_ms, created_at
            FROM messages
            WHERE session_id = ?
            ORDER BY id ASC
            """,
            (session_id,),
        ).fetchall()

    messages = []
    for m in msgs:
        item = dict(m)
        item["attachments"] = json.loads(item.pop("attachments_json") or "[]")
        item["tool_steps"] = json.loads(item.pop("tool_steps_json") or "[]")
        messages.append(item)

    return {"session": dict(sess), "messages": messages}


@app.delete("/api/sessions/{session_id}")
def delete_session(session_id: str) -> dict[str, bool]:
    with _db() as conn:
        cur = conn.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Сессия не найдена.")
    return {"ok": True}


@app.get("/api/sessions/{session_id}/export.md")
def export_session_md(session_id: str) -> PlainTextResponse:
    data = get_session(session_id)
    sess = data["session"]
    lines = [
        f"# {sess['title']}",
        "",
        f"- **Профиль:** {sess.get('profile_name') or '—'}",
        f"- **Модель:** {sess.get('model') or '—'}",
        f"- **Рабочая папка:** {sess.get('workspace_dir') or '—'}",
        f"- **Gemini URL:** {sess.get('chat_url') or '—'}",
        "",
        "---",
        "",
    ]
    for msg in data["messages"]:
        header = "## Пользователь" if msg["role"] == "user" else "## Агент"
        lines.append(header)
        if msg["attachments"]:
            names = ", ".join(f"`{a['name']}`" for a in msg["attachments"])
            lines.append(f"*Вложения: {names}*")
            lines.append("")
        if msg.get("tool_steps"):
            lines.append(f"*Выполнено локальных инструментов: {len(msg['tool_steps'])}*")
            lines.append("")
        lines.append(msg["content"])
        lines.append("")
        lines.append("---")
        lines.append("")

    filename = f"session_{session_id}.md"
    return PlainTextResponse(
        content="\n".join(lines),
        media_type="text/markdown; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.post("/api/chat")
async def chat(
    prompt: str = Form(""),
    session_id: str = Form(""),
    profile_id: str = Form(""),
    model: str = Form("Pro"),
    workspace_dir: str = Form(""),
    tools_enabled: str = Form("false"),
    allow_write: str = Form("false"),
    max_steps: int = Form(DEFAULT_MAX_TOOL_STEPS),
    timeout_sec: int = Form(180),
    file_paths: str = Form("[]"),
    files: list[UploadFile] = File(default=[]),
) -> dict[str, Any]:
    if not BRIDGE_API_KEY:
        raise HTTPException(
            status_code=500,
            detail="BRIDGE_API_KEY не задан. Проверьте файл D:\\AI\\Browser_Bridge\\.env",
        )

    prompt_clean = prompt.strip()
    valid_files = [f for f in files if f and f.filename]
    if not prompt_clean and not valid_files:
        raise HTTPException(status_code=400, detail="Введите сообщение или прикрепите хотя бы один файл.")
    if len(valid_files) > MAX_RAW_UPLOAD_FILES:
        raise HTTPException(status_code=400, detail=f"Слишком много файлов (максимум {MAX_RAW_UPLOAD_FILES}).")

    use_tools = tools_enabled.lower() in {"1", "true", "yes", "on"}
    can_write = use_tools and (allow_write.lower() in {"1", "true", "yes", "on"})
    ws_clean = workspace_dir.strip()
    if use_tools:
        if not ws_clean or not Path(ws_clean).expanduser().is_dir():
            raise HTTPException(
                status_code=400,
                detail=f"Включены инструменты, но рабочая папка не найдена: '{ws_clean}'.",
            )
        ws_clean = str(Path(ws_clean).expanduser().resolve())

    try:
        rel_paths = json.loads(file_paths or "[]")
        if not isinstance(rel_paths, list):
            rel_paths = []
    except json.JSONDecodeError:
        rel_paths = []

    raw_blobs: list[tuple[str, bytes, str]] = []
    total_bytes = 0
    for idx, f in enumerate(valid_files):
        content = await f.read()
        total_bytes += len(content)
        if total_bytes > MAX_TOTAL_UPLOAD_BYTES:
            raise HTTPException(status_code=413, detail="Суммарный размер загрузки превышает 60 МБ.")
        if len(content) > MAX_FILE_BYTES:
            raise HTTPException(status_code=413, detail=f"Файл '{f.filename}' больше 25 МБ.")
        rel_name = str(rel_paths[idx]) if idx < len(rel_paths) and rel_paths[idx] else f.filename
        ctype = f.content_type or "application/octet-stream"
        raw_blobs.append((rel_name, content, ctype))

    # Распаковка ZIP и склейка папок с кодом
    bundle = prepare_attachments(
        raw_blobs,
        max_gemini_files=MAX_GEMINI_FILES,
        max_file_bytes=MAX_FILE_BYTES,
    )
    attachments_meta = [{"name": fname, "size": len(blob)} for fname, blob, _ in bundle.outbound_files]

    existing_chat_url = ""
    system_prompt = ""
    prev_tools_announced = False
    prev_allow_write = False
    resolved_profile_id = profile_id.strip() or None
    resolved_session_id = session_id.strip()

    with _db() as conn:
        if resolved_session_id:
            sess = conn.execute(
                "SELECT id, profile_id, chat_url, tools_announced, allow_write FROM sessions WHERE id = ?",
                (resolved_session_id,),
            ).fetchone()
            if not sess:
                raise HTTPException(status_code=404, detail="Сессия не найдена.")
            existing_chat_url = sess["chat_url"] or ""
            resolved_profile_id = sess["profile_id"] or resolved_profile_id
            prev_tools_announced = bool(sess["tools_announced"])
            prev_allow_write = bool(sess["allow_write"])

        if resolved_profile_id:
            prof = conn.execute(
                "SELECT system_prompt FROM profiles WHERE id = ?",
                (resolved_profile_id,),
            ).fetchone()
            if prof:
                system_prompt = (prof["system_prompt"] or "").strip()

    # Формирование первого промпта с учётом роли, бандлера и протокола инструментов
    sections: list[str] = []
    if not existing_chat_url and system_prompt:
        sections.append(f"[Инструкция роли]\n{system_prompt}")

    announced_now = prev_tools_announced
    if use_tools and (not prev_tools_announced or prev_allow_write != can_write):
        sections.append(build_tools_protocol_prompt(ws_clean, can_write))
        announced_now = True

    if bundle.summary_notes:
        sections.append("[Подготовка вложений]\n" + "\n".join(f"- {n}" for n in bundle.summary_notes))

    user_body = prompt_clean or "Проанализируй приложенные файлы."
    if sections:
        outbound_prompt = "\n\n".join(sections) + f"\n\n[Запрос пользователя]\n{user_body}"
    else:
        outbound_prompt = user_body

    # ReAct-цикл: если инструменты выключены, выполнится ровно 1 запрос
    step_limit = max(1, min(max_steps, 12)) if use_tools else 1
    current_chat_url = existing_chat_url
    current_prompt = outbound_prompt
    current_files: list[tuple[str, bytes, str]] | None = bundle.outbound_files or None

    tool_steps: list[dict[str, Any]] = []
    total_elapsed_ms = 0
    final_md = ""
    model_selected = model
    markdown_source = ""

    for step_idx in range(step_limit):
        result = await _call_bridge(
            prompt=current_prompt,
            chat_url=current_chat_url,
            model=model,
            timeout_sec=timeout_sec,
            files=current_files,
        )
        current_files = None  # вложения передаются только на первом шаге
        current_chat_url = (result.get("chat_url") or current_chat_url or "").strip()
        final_md = (result.get("markdown") or result.get("text") or "").strip()
        model_selected = str(result.get("model_selected") or model_selected or "")
        markdown_source = str(result.get("markdown_source") or "")
        total_elapsed_ms += int(result.get("elapsed_ms") or 0)

        if not use_tools:
            break

        calls = parse_tool_calls(final_md)
        if not calls:
            break

        if step_idx == step_limit - 1:
            final_md += f"\n\n> *Достигнут лимит шагов инструментов ({step_limit}).*"
            break

        result_blocks: list[str] = []
        for call in calls:
            tool_name = call["name"]
            tool_args = call.get("args") or {}
            if tool_name == "__parse_error__":
                exec_res = {"ok": False, "output": call.get("error", "Ошибка JSON в <tool_call>.")}
            else:
                exec_res = execute_tool(ws_clean, tool_name, tool_args, allow_write=can_write)

            tool_steps.append(
                {
                    "step": step_idx + 1,
                    "name": tool_name,
                    "args": tool_args,
                    "ok": exec_res["ok"],
                    "output_preview": exec_res["output"][:1200],
                }
            )
            result_blocks.append(
                f'<tool_result name="{tool_name}" ok="{str(exec_res["ok"]).lower()}">\n'
                f'{exec_res["output"]}\n</tool_result>'
            )

        current_prompt = (
            "\n\n".join(result_blocks)
            + "\n\nПродолжай: вызови следующий инструмент через <tool_call> или дай финальный ответ пользователю."
        )

    now = _now_iso()
    with _db() as conn:
        if not resolved_session_id:
            resolved_session_id = uuid.uuid4().hex[:12]
            raw_title = prompt_clean or (attachments_meta[0]["name"] if attachments_meta else "Новый диалог")
            title = raw_title.replace("\n", " ").strip()[:64]
            conn.execute(
                """
                INSERT INTO sessions (
                    id, title, profile_id, chat_url, model,
                    workspace_dir, tools_enabled, allow_write, tools_announced,
                    created_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    resolved_session_id,
                    title,
                    resolved_profile_id,
                    current_chat_url,
                    model,
                    ws_clean,
                    int(use_tools),
                    int(can_write),
                    int(announced_now),
                    now,
                    now,
                ),
            )
        else:
            conn.execute(
                """
                UPDATE sessions
                SET chat_url = ?, model = ?, workspace_dir = ?,
                    tools_enabled = ?, allow_write = ?, tools_announced = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    current_chat_url,
                    model,
                    ws_clean,
                    int(use_tools),
                    int(can_write),
                    int(announced_now),
                    now,
                    resolved_session_id,
                ),
            )

        conn.execute(
            """
            INSERT INTO messages (session_id, role, content, attachments_json, created_at)
            VALUES (?, 'user', ?, ?, ?)
            """,
            (
                resolved_session_id,
                prompt_clean or "(отправлены файлы)",
                json.dumps(attachments_meta, ensure_ascii=False),
                now,
            ),
        )
        conn.execute(
            """
            INSERT INTO messages (
                session_id, role, content, attachments_json, tool_steps_json,
                model_selected, markdown_source, elapsed_ms, created_at
            )
            VALUES (?, 'assistant', ?, '[]', ?, ?, ?, ?, ?)
            """,
            (
                resolved_session_id,
                final_md,
                json.dumps(tool_steps, ensure_ascii=False),
                model_selected,
                markdown_source,
                total_elapsed_ms,
                _now_iso(),
            ),
        )

    return get_session(resolved_session_id)
