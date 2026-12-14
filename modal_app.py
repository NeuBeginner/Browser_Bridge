from __future__ import annotations

import asyncio
import base64
import hmac
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import time
import uuid
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import modal

APP_DIR = Path(__file__).parent
PROFILE_MOUNT_DIR = "/data/profile"
PROTECTED_PROFILES = {"default"}
_LOCK_FILENAMES = (
    "SingletonLock",
    "SingletonCookie",
    "SingletonSocket",
    "DevToolsActivePort",
)

# Heavy caches whose removal does not affect Cookies, Local Storage, or IndexedDB.
CACHE_DIRS = (
    "ShaderCache",
    "GrShaderCache",
    "GraphiteDawnCache",
    "Crashpad",
    "BrowserMetrics",
    "component_crx_cache",
    "Default/Cache",
    "Default/Code Cache",
    "Default/GPUCache",
    "Default/DawnGraphiteCache",
    "Default/DawnWebGPUCache",
    "Default/Service Worker/CacheStorage",
    "Default/Service Worker/ScriptCache",
    "Default/blob_storage",
)

# Attach proxy credentials via Modal Secret (default: "browser-proxy", set MODAL_PROXY_SECRET=none to disable).
_proxy_secret_name = os.environ.get("MODAL_PROXY_SECRET", "browser-proxy").strip()
_use_proxy_secret = bool(_proxy_secret_name) and _proxy_secret_name.lower() not in {"none", "off", "false", "0"}
_secrets = [modal.Secret.from_name(_proxy_secret_name)] if _use_proxy_secret else []

# Persist browser profile (Google session, cookies, storage) on a Modal Volume (set MODAL_PROFILE_VOLUME=none to disable).
_profile_volume_name = os.environ.get("MODAL_PROFILE_VOLUME", "browser-bridge-profile").strip()
_use_profile_volume = bool(_profile_volume_name) and _profile_volume_name.lower() not in {"none", "off", "false", "0"}
profile_volume = (
    modal.Volume.from_name(_profile_volume_name, create_if_missing=True)
    if _use_profile_volume
    else None
)
_volumes = {PROFILE_MOUNT_DIR: profile_volume} if profile_volume is not None else {}

_base_image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("curl", "ca-certificates", "gnupg", "debconf-utils", "fontconfig", "unzip")
    .run_commands(
        "apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "
        "fonts-liberation fonts-liberation2 fonts-liberation-sans-narrow fonts-dejavu-core fonts-dejavu-extra "
        "fonts-freefont-ttf fonts-opensymbol fonts-thai-tlwg fonts-sil-abyssinica "
        "fonts-sil-padauk fonts-noto-mono fonts-noto-color-emoji fonts-noto-cjk "
        "fonts-tibetan-machine fonts-lklug-sinhala fonts-indic fonts-smc fonts-lao "
        "fonts-droid-fallback fonts-sarai",
        "mkdir -p /usr/local/share/fonts/ubuntu && "
        "curl -fsSL https://assets.ubuntu.com/v1/0cef8205-ubuntu-font-family-0.83.zip -o /tmp/ubuntu-fonts.zip && "
        "unzip -q -j /tmp/ubuntu-fonts.zip '*.ttf' -d /usr/local/share/fonts/ubuntu && "
        "rm -f /tmp/ubuntu-fonts.zip && "
        "curl -fsSL https://deb.debian.org/debian/pool/main/f/fonts-kacst/fonts-kacst_2.01+mry-15_all.deb -o /tmp/kacst.deb && "
        "curl -fsSL https://deb.debian.org/debian/pool/main/f/fonts-kacst-one/fonts-kacst-one_5.0+svn11846-10_all.deb -o /tmp/kacst-one.deb && "
        "dpkg -i /tmp/kacst.deb /tmp/kacst-one.deb && rm -f /tmp/kacst.deb /tmp/kacst-one.deb",
        "fc-cache -fv",
        "curl -fsSL https://deb.nodesource.com/setup_22.x | bash -",
        "apt-get install -y nodejs",
        "mkdir -p /app",
    )
    .add_local_file(APP_DIR / "package.json", "/app/package.json", copy=True)
    .add_local_file(APP_DIR / "package-lock.json", "/app/package-lock.json", copy=True)
    .workdir("/app")
    .run_commands(
        "npm ci --omit=dev",
        "npx patchright install --with-deps chromium",
    )
    # Propagate resource selection into the container so local and remote dependency graphs match.
    .env({
        "MODAL_PROXY_SECRET": _proxy_secret_name,
        "MODAL_PROFILE_VOLUME": _profile_volume_name,
    })
)

image = _base_image.pip_install("fastapi[standard]").add_local_dir(APP_DIR / "src", "/app/src", copy=True)
vnc_image = _base_image.apt_install("xvfb", "x11vnc", "novnc", "websockify", "fluxbox").add_local_dir(
    APP_DIR / "src", "/app/src", copy=True
)

with image.imports():
    from fastapi import HTTPException, Request

MAX_FILES = 10
MAX_FILE_BYTES = 25 * 1024 * 1024  # 25 MiB на файл

app = modal.App("playwright-qa-runner", image=image)


class ProxyUnavailableError(RuntimeError):
    """Прокси из окружения контейнера недоступен по TCP (возможно, перезапущен ngrok)."""


def _sanitize_profile_name(profile_name: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "_", (profile_name or "").strip()).strip("._")
    return cleaned or "default"


def _ensure_proxy_ready(
    profile_name: str,
    proxy_server: str,
    *,
    allow_direct: bool = False,
    connect_timeout: float = 5.0,
) -> None:
    """Fail-fast: запрещает прямой выход для защищённого профиля и проверяет TCP-доступность прокси."""
    proxy_server = (proxy_server or "").strip()

    if not proxy_server:
        if profile_name in PROTECTED_PROFILES and not allow_direct:
            raise RuntimeError(
                f"BLOCKED: профиль '{profile_name}' запрещено запускать без прокси "
                f"(риск разлогина Google с дата-центрового IP Modal). "
                f"Запустите start_bridge.ps1 или укажите отдельный тестовый профиль."
            )
        return

    parsed = urlparse(proxy_server)
    host = parsed.hostname
    port = parsed.port
    if not host or not port:
        raise RuntimeError(
            f"Некорректный PROXY_SERVER: не удалось разобрать host:port ({parsed.scheme}://{host}:{port})."
        )

    try:
        with socket.create_connection((host, port), timeout=connect_timeout):
            pass
    except OSError as exc:
        raise ProxyUnavailableError(
            f"Proxy preflight failed: {host}:{port} недоступен ({exc}). "
            f"Браузер не запущен, профиль не затронут. "
            f"Проверьте, что start_bridge.ps1 запущен и секрет browser-proxy актуален."
        ) from exc


def _clean_profile_locks(user_data_dir: Path) -> None:
    """Remove stale Chromium lock files, including broken SingletonLock symlinks."""
    for lock_name in _LOCK_FILENAMES:
        lock_path = user_data_dir / lock_name
        if lock_path.exists() or lock_path.is_symlink():
            lock_path.unlink(missing_ok=True)


def _prune_profile_cache(profile_dir: Path) -> int:
    """Prune heavy browser caches before volume.commit() and return freed bytes."""
    freed = 0
    for rel in CACHE_DIRS:
        target = profile_dir / rel
        if not target.exists():
            continue
        for item in target.rglob("*"):
            if item.is_file() and not item.is_symlink():
                try:
                    freed += item.stat().st_size
                except OSError:
                    pass
        shutil.rmtree(target, ignore_errors=True)
    return freed


def _find_screenshot(stdout: str) -> Path | None:
    match = re.search(r"Screenshot saved to:\s*(.+\.png)", stdout)
    if match:
        candidate = Path(match.group(1).strip())
        if candidate.is_file():
            return candidate

    for path in [
        Path("/app/screenshots/sannysoft.png"),
        Path("/app/screenshot.png"),
    ]:
        if path.is_file():
            return path

    screenshots_dir = Path("/app/screenshots")
    if screenshots_dir.is_dir():
        pngs = sorted(
            screenshots_dir.glob("*.png"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        if pngs:
            return pngs[0]

    return None


@app.function(
    timeout=180,
    secrets=_secrets,
    volumes=_volumes,
    max_containers=1 if profile_volume is not None else None,
)
def run_check(
    target_url: str = "https://example.com",
    proxy_country: str = "",
    timezone_id: str = "",
    locale: str = "",
    channel: str = "chromium",
    os_profile: str = "auto",
    profile_name: str = "default",
    ephemeral: bool = False,
    enable_behavior: bool = True,
    allow_direct: bool = False,
) -> dict:
    """Run the Playwright check against target_url using Secret proxy config and Volume profile."""
    effective_profile = "ephemeral" if ephemeral else _sanitize_profile_name(profile_name)
    _ensure_proxy_ready(
        profile_name=effective_profile,
        proxy_server=os.environ.get("PROXY_SERVER", ""),
        allow_direct=allow_direct,
    )

    env = os.environ.copy()
    if proxy_country:
        env["PROXY_COUNTRY"] = proxy_country
    if timezone_id:
        env["TIMEZONE_ID"] = timezone_id
    if locale:
        env["LOCALE"] = locale
    if channel:
        env["BROWSER_CHANNEL"] = channel
    if os_profile:
        env["OS_PROFILE"] = os_profile
    env["ENABLE_BEHAVIOR"] = "true" if enable_behavior else "false"

    user_data_dir: Path | None = None
    seed_state_path: Path | None = None
    if profile_volume is not None and not ephemeral:
        profile_volume.reload()
        user_data_dir = Path(PROFILE_MOUNT_DIR) / _sanitize_profile_name(profile_name)
        user_data_dir.mkdir(parents=True, exist_ok=True)
        _clean_profile_locks(user_data_dir)
        env["USER_DATA_DIR"] = str(user_data_dir)
        env["CLEAN_PROFILE_LOCKS"] = "true"
        candidate_seed = user_data_dir / "storage_state.json"
        if candidate_seed.is_file():
            seed_state_path = candidate_seed
            env["IMPORT_STORAGE_STATE"] = str(seed_state_path)

    try:
        result = subprocess.run(
            ["node", "/app/src/index.mjs", target_url],
            cwd="/app",
            env=env,
            capture_output=True,
            text=True,
            timeout=150,
            check=False,
        )
    finally:
        if profile_volume is not None and user_data_dir is not None:
            if seed_state_path is not None and seed_state_path.exists():
                seed_state_path.unlink(missing_ok=True)
            _clean_profile_locks(user_data_dir)
            freed_bytes = _prune_profile_cache(user_data_dir)
            profile_volume.commit()
            print(f"Volume committed (pruned cache: {freed_bytes / (1024 * 1024):.1f} MiB)")

    if result.returncode != 0:
        raise RuntimeError(
            f"Node exited with {result.returncode}\n"
            f"STDOUT:\n{result.stdout}\n"
            f"STDERR:\n{result.stderr}"
        )

    parsed_json = None
    stripped = result.stdout.strip()
    if stripped.startswith("{") or stripped.startswith("["):
        try:
            parsed_json = json.loads(stripped)
        except json.JSONDecodeError:
            parsed_json = None

    screenshot_path = _find_screenshot(result.stdout)
    screenshot_name = screenshot_path.name if screenshot_path else None
    screenshot_bytes = screenshot_path.read_bytes() if screenshot_path else None

    return {
        "stdout": result.stdout,
        "stderr": result.stderr,
        "json": parsed_json,
        "screenshot_name": screenshot_name,
        "screenshot_bytes": screenshot_bytes,
    }


@app.function(
    image=vnc_image,
    timeout=900,
    secrets=_secrets,
    volumes=_volumes,
    max_containers=1 if profile_volume is not None else None,
)
def login_vnc(
    target_url: str = "https://gemini.google.com/",
    proxy_country: str = "",
    timezone_id: str = "",
    locale: str = "",
    channel: str = "chromium",
    os_profile: str = "auto",
    profile_name: str = "default",
    reset_profile: bool = False,
) -> dict:
    """Launch headed Linux Chromium inside Modal exposed over noVNC for one-time Google login."""
    if profile_volume is None:
        raise RuntimeError("MODAL_PROFILE_VOLUME must be enabled for login_vnc.")

    _ensure_proxy_ready(
        profile_name=_sanitize_profile_name(profile_name),
        proxy_server=os.environ.get("PROXY_SERVER", ""),
        allow_direct=False,
    )

    profile_volume.reload()
    user_data_dir = Path(PROFILE_MOUNT_DIR) / _sanitize_profile_name(profile_name)
    if reset_profile and user_data_dir.exists():
        shutil.rmtree(user_data_dir, ignore_errors=True)
    user_data_dir.mkdir(parents=True, exist_ok=True)
    _clean_profile_locks(user_data_dir)

    env = os.environ.copy()
    if proxy_country:
        env["PROXY_COUNTRY"] = proxy_country
    if timezone_id:
        env["TIMEZONE_ID"] = timezone_id
    if locale:
        env["LOCALE"] = locale
    if channel:
        env["BROWSER_CHANNEL"] = channel
    if os_profile:
        env["OS_PROFILE"] = os_profile
    env["DISPLAY"] = ":99"
    env["HEADLESS"] = "false"
    env["ENABLE_BEHAVIOR"] = "false"
    env["USER_DATA_DIR"] = str(user_data_dir)
    env["CLEAN_PROFILE_LOCKS"] = "true"
    env["WAIT_FOR_CLOSE"] = "true"

    vnc_password = secrets.token_urlsafe(8)
    procs: list[subprocess.Popen] = []

    try:
        procs.append(
            subprocess.Popen(
                ["Xvfb", ":99", "-screen", "0", "1366x768x24", "-ac"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        )
        time.sleep(1.0)
        procs.append(
            subprocess.Popen(
                ["fluxbox"],
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        )
        procs.append(
            subprocess.Popen(
                [
                    "x11vnc",
                    "-display",
                    ":99",
                    "-passwd",
                    vnc_password,
                    "-listen",
                    "127.0.0.1",
                    "-rfbport",
                    "5900",
                    "-forever",
                    "-shared",
                    "-quiet",
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        )
        procs.append(
            subprocess.Popen(
                ["websockify", "--web=/usr/share/novnc", "6080", "127.0.0.1:5900"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        )
        time.sleep(1.0)

        with modal.forward(6080) as tunnel:
            print("\n=== Interactive Linux Browser (noVNC) ===", flush=True)
            print(f"Open URL:     {tunnel.url}/vnc.html?autoconnect=1&resize=scale", flush=True)
            print(f"VNC Password: {vnc_password}", flush=True)
            print("Complete Google login & cookie consent, then close the browser window to save and commit.\n", flush=True)

            result = subprocess.run(
                ["node", "/app/src/index.mjs", target_url, "--wait-for-close", "--no-behavior"],
                cwd="/app",
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
    finally:
        for proc in reversed(procs):
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
        _clean_profile_locks(user_data_dir)
        freed_bytes = _prune_profile_cache(user_data_dir)
        profile_volume.commit()
        print(f"Volume committed (pruned cache: {freed_bytes / (1024 * 1024):.1f} MiB)")

    if result.returncode != 0:
        raise RuntimeError(
            f"Node exited with {result.returncode}\n"
            f"STDOUT:\n{result.stdout}\n"
            f"STDERR:\n{result.stderr}"
        )

    return {"stdout": result.stdout, "stderr": result.stderr}


@app.local_entrypoint()
def main(
    target_url: str = "https://example.com",
    proxy_country: str = "",
    timezone_id: str = "",
    locale: str = "",
    channel: str = "chromium",
    os_profile: str = "auto",
    profile_name: str = "default",
    ephemeral: bool = False,
    no_behavior: bool = False,
    login_vnc_mode: bool = False,
    reset_profile: bool = False,
    allow_direct: bool = False,
):
    """CLI entrypoint for `modal run modal_app.py --target-url ...`."""
    if login_vnc_mode:
        output = login_vnc.remote(
            target_url=target_url,
            proxy_country=proxy_country or os.environ.get("PROXY_COUNTRY", ""),
            timezone_id=timezone_id or os.environ.get("TIMEZONE_ID", ""),
            locale=locale or os.environ.get("LOCALE", ""),
            channel=channel or os.environ.get("BROWSER_CHANNEL", "chromium"),
            os_profile=os_profile or os.environ.get("OS_PROFILE", "auto"),
            profile_name=profile_name or os.environ.get("PROFILE_NAME", "default"),
            reset_profile=reset_profile,
        )
        print(output["stdout"])
        if output["stderr"]:
            print("STDERR:\n" + output["stderr"])
        return

    output = run_check.remote(
        target_url=target_url,
        proxy_country=proxy_country or os.environ.get("PROXY_COUNTRY", ""),
        timezone_id=timezone_id or os.environ.get("TIMEZONE_ID", ""),
        locale=locale or os.environ.get("LOCALE", ""),
        channel=channel or os.environ.get("BROWSER_CHANNEL", "chromium"),
        os_profile=os_profile or os.environ.get("OS_PROFILE", "auto"),
        profile_name=profile_name or os.environ.get("PROFILE_NAME", "default"),
        ephemeral=ephemeral,
        enable_behavior=not no_behavior,
        allow_direct=allow_direct,
    )

    if output["json"] is not None:
        print(json.dumps(output["json"], indent=2, ensure_ascii=False))
    else:
        print(output["stdout"])

    if output["stderr"]:
        print("STDERR:\n" + output["stderr"])

    if output["screenshot_bytes"] and output["screenshot_name"]:
        local_dir = APP_DIR / "screenshots"
        local_dir.mkdir(parents=True, exist_ok=True)
        local_path = local_dir / output["screenshot_name"]
        local_path.write_bytes(output["screenshot_bytes"])
        print(f"Local screenshot saved to: {local_path}")


def _safe_filename(name: str, index: int) -> str:
    base = Path(name or f"file_{index}").name
    cleaned = "".join(ch if ch.isalnum() or ch in "._- " else "_" for ch in base).strip()
    return cleaned or f"file_{index}.bin"


@app.cls(
    timeout=300,
    scaledown_window=300,
    max_containers=1 if profile_volume is not None else None,
    volumes=_volumes,
    secrets=_secrets,
)
class GeminiRunner:
    """Тёплый контейнер с постоянно запущенным Chromium для быстрых последовательных запросов к Gemini."""

    worker_port: int = 18923

    @modal.enter()
    def startup(self) -> None:
        self.profile_name: str = ""
        self.worker_proc: subprocess.Popen[str] | None = None
        self.user_data_dir: Path | None = None
        self._volume_committed: bool = False
        self._volume_reloaded: bool = False
        try:
            self._start_worker("default")
        except ProxyUnavailableError as exc:
            # Не валим @modal.enter(): иначе Modal уходит в crash-loop backoff на 330с
            # вместо быстрого ответа PROXY_UNAVAILABLE и дренажа устаревшего контейнера.
            print(f"Warmup skipped during startup (proxy unavailable): {exc}")

    @modal.exit()
    def shutdown(self) -> None:
        self._flush_and_commit_volume()

    def _start_worker(self, profile_name: str) -> None:
        effective_profile = _sanitize_profile_name(profile_name)
        proxy_server = os.environ.get("PROXY_SERVER", "").strip()
        _ensure_proxy_ready(profile_name=effective_profile, proxy_server=proxy_server, allow_direct=False)

        env = os.environ.copy()
        user_data_dir: Path | None = None
        if profile_volume is not None:
            if not getattr(self, "_volume_reloaded", False):
                profile_volume.reload()
                self._volume_reloaded = True
            user_data_dir = Path(PROFILE_MOUNT_DIR) / effective_profile
            user_data_dir.mkdir(parents=True, exist_ok=True)
            _clean_profile_locks(user_data_dir)
            env["PROFILE_DIR"] = str(user_data_dir)
            env["USER_DATA_DIR"] = str(user_data_dir)
            env["CLEAN_PROFILE_LOCKS"] = "true"

        proc = subprocess.Popen(
            ["node", "/app/src/gemini_ask.mjs", "--server", "--port", str(self.worker_port)],
            cwd="/app",
            env=env,
            text=True,
        )
        self.worker_proc = proc
        self.user_data_dir = user_data_dir

        deadline = time.monotonic() + 45.0
        health_url = f"http://127.0.0.1:{self.worker_port}/health"
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                self._stop_worker()
                raise RuntimeError(f"Gemini worker завершился при старте с кодом {proc.returncode}.")
            try:
                with urllib.request.urlopen(health_url, timeout=2.0) as resp:
                    if resp.status == 200:
                        self.profile_name = effective_profile
                        self._volume_committed = False
                        return
            except Exception:
                time.sleep(0.3)

        self._stop_worker()
        raise RuntimeError("Таймаут запуска тёплого воркера Gemini (45 сек).")

    def _stop_worker(self) -> None:
        proc = getattr(self, "worker_proc", None)
        self.worker_proc = None
        if proc is not None and proc.poll() is None:
            try:
                req = urllib.request.Request(
                    f"http://127.0.0.1:{self.worker_port}/shutdown",
                    data=b"{}",
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=5.0) as resp:
                    resp.read()
                proc.wait(timeout=8)
            except Exception:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=3)

        if self.user_data_dir is not None:
            _clean_profile_locks(self.user_data_dir)

    def _restart_worker(self, profile_name: str = "default") -> None:
        print("Restarting local Node worker after failure...")
        self._stop_worker()
        self._start_worker(profile_name)

    def _flush_and_commit_volume(self) -> None:
        if getattr(self, "_volume_committed", False):
            return
        self._stop_worker()
        if profile_volume is not None and self.user_data_dir is not None:
            _clean_profile_locks(self.user_data_dir)
            freed = _prune_profile_cache(self.user_data_dir)
            profile_volume.commit()
            print(f"Volume committed (pruned cache: {freed / (1024 * 1024):.1f} MiB)")
        self._volume_committed = True

    @modal.method()
    def ask(
        self,
        prompt: str,
        files: list[dict[str, Any]] | None = None,
        chat_url: str = "https://gemini.google.com/app",
        model: str = "",
        timeout_sec: int = 180,
        return_screenshot: bool = False,
        profile_name: str = "default",
    ) -> dict[str, Any]:
        """Отправляет промпт и файлы в тёплый браузер Gemini и возвращает Markdown/текст."""
        effective_profile = _sanitize_profile_name(profile_name)

        # 1. Проверяем актуальность прокси на тёплом контейнере
        proxy_server = os.environ.get("PROXY_SERVER", "").strip()
        try:
            _ensure_proxy_ready(profile_name=effective_profile, proxy_server=proxy_server, allow_direct=False)
        except ProxyUnavailableError as exc:
            # Секрет browser-proxy мог обновиться после рестарта start_bridge.ps1 —
            # сохраняем профиль и помечаем контейнер на дренаж, чтобы Modal поднял свежий.
            self._flush_and_commit_volume()
            try:
                modal.experimental.stop_fetching_inputs()
            except Exception as drain_exc:
                print(f"stop_fetching_inputs unavailable: {drain_exc}")
            return {
                "ok": False,
                "error_code": "PROXY_UNAVAILABLE",
                "retryable": True,
                "error": str(exc),
            }

        # 2. Проверяем, что локальный Node-воркер жив
        if (
            self.worker_proc is None
            or self.worker_proc.poll() is not None
            or effective_profile != self.profile_name
        ):
            self._restart_worker(effective_profile)

        # 3. Подготовка job_dir и вложений
        job_dir = Path("/tmp") / f"gemini_job_{uuid.uuid4().hex}"
        uploads_dir = job_dir / "uploads"
        uploads_dir.mkdir(parents=True, exist_ok=True)

        saved_paths: list[str] = []
        for idx, item in enumerate(files or []):
            raw_bytes: bytes = item["bytes"]
            if len(raw_bytes) > MAX_FILE_BYTES:
                raise ValueError(f"Файл {item.get('name')} превышает лимит {MAX_FILE_BYTES} байт.")
            slot_dir = uploads_dir / f"{idx:02d}"
            slot_dir.mkdir(parents=True, exist_ok=True)
            target = slot_dir / _safe_filename(item.get("name", ""), idx)
            target.write_bytes(raw_bytes)
            saved_paths.append(str(target))

        shot_path = job_dir / "gemini_result.png"
        req_body = {
            "prompt": prompt,
            "files": saved_paths,
            "chatUrl": chat_url,
            "model": model,
            "timeoutSec": timeout_sec,
            "screenshotPath": str(shot_path) if return_screenshot else "",
        }
        http_req = urllib.request.Request(
            f"http://127.0.0.1:{self.worker_port}/ask",
            data=json.dumps(req_body, ensure_ascii=False).encode("utf-8"),
            headers={"Content-Type": "application/json; charset=utf-8"},
            method="POST",
        )

        need_worker_restart = False
        try:
            try:
                with urllib.request.urlopen(http_req, timeout=timeout_sec + 45) as resp:
                    payload = json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as http_err:
                raw = http_err.read().decode("utf-8", errors="replace")
                try:
                    payload = json.loads(raw)
                except Exception:
                    payload = {"ok": False, "error": f"Worker HTTP {http_err.code}: {raw}"}
                if payload.get("fatal"):
                    need_worker_restart = True
            except Exception as conn_err:
                # Таймаут сокета или падение процесса Node
                need_worker_restart = True
                return {
                    "ok": False,
                    "error_code": "WORKER_CRASHED",
                    "error": f"Local worker request failed: {conn_err}",
                }

            if not payload.get("ok"):
                err_shot = Path(payload.get("error_screenshot", ""))
                err_shot_b64 = (
                    base64.b64encode(err_shot.read_bytes()).decode("ascii")
                    if err_shot.is_file()
                    else None
                )
                return {
                    "ok": False,
                    "fatal": bool(payload.get("fatal", False)),
                    "error": payload.get("error") or "Unknown Gemini worker error",
                    "page_url": payload.get("page_url"),
                    "dom_debug": payload.get("dom_debug"),
                    "error_screenshot_base64": err_shot_b64,
                }

            if return_screenshot and shot_path.is_file():
                payload["screenshot_base64"] = base64.b64encode(shot_path.read_bytes()).decode("ascii")

            return payload
        finally:
            shutil.rmtree(job_dir, ignore_errors=True)
            if need_worker_restart:
                self._restart_worker(effective_profile)


@app.function(
    timeout=330,
    secrets=[modal.Secret.from_name("browser-bridge-api")],
)
@modal.fastapi_endpoint(method="POST")
async def api_gemini_ask(request: Request) -> dict[str, Any]:
    """
    Защищённый HTTP-эндпоинт:
    Header: Authorization: Bearer <BRIDGE_API_KEY>
    Поддерживает multipart/form-data (prompt, chat_url, model, files) и application/json (files[].content_base64).
    """
    expected_key = os.environ.get("BRIDGE_API_KEY", "").strip()
    auth_header = request.headers.get("authorization", "")
    provided_key = auth_header[7:].strip() if auth_header.lower().startswith("bearer ") else ""

    if not expected_key or not provided_key or not hmac.compare_digest(provided_key, expected_key):
        raise HTTPException(status_code=401, detail="Unauthorized")

    content_type = (request.headers.get("content-type") or "").lower()
    prompt = ""
    chat_url = "https://gemini.google.com/app"
    model = ""
    timeout_sec = 180
    return_screenshot = False
    files_payload: list[dict[str, Any]] = []

    if "multipart/form-data" in content_type:
        form = await request.form()
        prompt = str(form.get("prompt") or "").strip()
        chat_url = str(form.get("chat_url") or chat_url).strip()
        model = str(form.get("model") or "").strip()
        timeout_sec = int(form.get("timeout_sec") or timeout_sec)
        return_screenshot = str(form.get("return_screenshot") or "").lower() in {"1", "true", "yes"}

        uploaded = form.getlist("files")
        if len(uploaded) > MAX_FILES:
            raise HTTPException(status_code=400, detail=f"Too many files (max {MAX_FILES})")
        for item in uploaded:
            if hasattr(item, "read"):
                data = await item.read()
                if len(data) > MAX_FILE_BYTES:
                    raise HTTPException(status_code=413, detail=f"File too large: {item.filename}")
                files_payload.append({"name": item.filename or "upload.bin", "bytes": data})
    else:
        body = await request.json()
        prompt = str(body.get("prompt") or "").strip()
        chat_url = str(body.get("chat_url") or chat_url).strip()
        model = str(body.get("model") or "").strip()
        timeout_sec = int(body.get("timeout_sec") or timeout_sec)
        return_screenshot = bool(body.get("return_screenshot", False))

        raw_files = body.get("files") or []
        if len(raw_files) > MAX_FILES:
            raise HTTPException(status_code=400, detail=f"Too many files (max {MAX_FILES})")
        for idx, f in enumerate(raw_files):
            raw_bytes = base64.b64decode(f["content_base64"])
            if len(raw_bytes) > MAX_FILE_BYTES:
                raise HTTPException(status_code=413, detail=f"File too large: {f.get('name')}")
            files_payload.append({"name": f.get("name") or f"file_{idx}.bin", "bytes": raw_bytes})

    if not prompt and not files_payload:
        raise HTTPException(status_code=400, detail="Provide 'prompt' or at least one file.")

    result = await GeminiRunner().ask.remote.aio(
        prompt=prompt,
        files=files_payload,
        chat_url=chat_url,
        model=model,
        timeout_sec=timeout_sec,
        return_screenshot=return_screenshot,
    )

    # Если тёплый контейнер держал старый порт ngrok — он уже ушёл на дренаж,
    # пробуем один раз на свежем контейнере с новым browser-proxy.
    if not result.get("ok") and result.get("error_code") == "PROXY_UNAVAILABLE":
        await asyncio.sleep(2.0)
        result = await GeminiRunner().ask.remote.aio(
            prompt=prompt,
            files=files_payload,
            chat_url=chat_url,
            model=model,
            timeout_sec=timeout_sec,
            return_screenshot=return_screenshot,
        )

    if not result.get("ok"):
        status = 503 if result.get("error_code") == "PROXY_UNAVAILABLE" else 502
        raise HTTPException(status_code=status, detail=result)

    return result


@app.local_entrypoint()
def ask(
    prompt: str = "",
    files: str = "",
    chat_url: str = "https://gemini.google.com/app",
    model: str = "",
    timeout_sec: int = 180,
    screenshot: bool = False,
):
    """
    CLI: modal run modal_app.py::ask --prompt "Сделай саммари" --files "doc.pdf;chart.png" --model Fast
    """
    files_payload: list[dict[str, Any]] = []
    if files.strip():
        raw_list = [p.strip() for p in files.split(";") if p.strip()]
        for p_str in raw_list:
            p = Path(p_str)
            if not p.is_file():
                raise FileNotFoundError(f"Файл не найден: {p}")
            files_payload.append({"name": p.name, "bytes": p.read_bytes()})

    result = GeminiRunner().ask.remote(
        prompt=prompt,
        files=files_payload,
        chat_url=chat_url,
        model=model,
        timeout_sec=timeout_sec,
        return_screenshot=screenshot,
    )

    # Сохраняем скриншот локально, если запрашивался или произошла ошибка
    for key, fname in (
        ("screenshot_base64", "gemini_ask.png"),
        ("error_screenshot_base64", "gemini_ask_error.png"),
    ):
        b64 = result.pop(key, None)
        if b64:
            out_dir = APP_DIR / "screenshots"
            out_dir.mkdir(parents=True, exist_ok=True)
            out_path = out_dir / fname
            out_path.write_bytes(base64.b64decode(b64))
            result[f"saved_{fname}"] = str(out_path)

    print(json.dumps(result, indent=2, ensure_ascii=False))
