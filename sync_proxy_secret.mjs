import { spawnSync } from "node:child_process";

const NGROK_API = process.env.NGROK_API || "http://127.0.0.1:4040/api/tunnels";
const SECRET_NAME = process.env.MODAL_SECRET_NAME || "browser-proxy";
const MODAL_PROFILE = (process.env.MODAL_PROFILE || "").trim();
const PROXY_USER = process.env.PROXY_USER || "bridge";
const PROXY_PASS = process.env.PROXY_PASS || process.argv[2] || "";
const PROXY_COUNTRY = (process.env.PROXY_COUNTRY || "SI").toUpperCase();

if (!PROXY_PASS) {
  console.error("Укажите пароль прокси через PROXY_PASS или первый аргумент CLI:");
  console.error("  node sync_proxy_secret.mjs <PROXY_PASS>");
  process.exit(1);
}

async function waitForTcpTunnel(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  let apiReachable = false;

  while (Date.now() < deadline) {
    try {
      const res = await fetch(NGROK_API);
      if (res.ok) {
        apiReachable = true;
        const data = await res.json();
        const tcp = (data.tunnels || []).find(
          (t) => t.proto === "tcp" && typeof t.public_url === "string"
        );
        if (tcp) return tcp.public_url; // tcp://host:port
        lastError = `API ${NGROK_API} доступен, но активный TCP-туннель отсутствует`;
      } else {
        lastError = `HTTP ${res.status} от ${NGROK_API}`;
      }
    } catch (err) {
      lastError = err?.cause?.code || err?.message || String(err);
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  const hint = apiReachable
    ? "Убедитесь, что запущен именно TCP-туннель (ngrok tcp <PORT>)."
    : "API ngrok на 127.0.0.1:4040 недоступен (внешний ngrok CLI не запущен). " +
      "Если используете встроенный @ngrok/ngrok, запускайте: " +
      "node src/local_proxy.mjs --ngrok --ngrok-token <TOKEN> --sync-modal";

  throw new Error(
    `TCP-туннель не найден в ${NGROK_API} за ${timeoutMs} мс (${lastError}). ${hint}`
  );
}

function updateModalSecret(proxyUrl) {
  const args = [
    "secret",
    "create",
    SECRET_NAME,
    `PROXY_SERVER=${proxyUrl}`,
    `PROXY_COUNTRY=${PROXY_COUNTRY}`,
    "--force",
  ];
  if (MODAL_PROFILE) {
    args.push("--profile", MODAL_PROFILE);
  }

  // Пробуем прямой вызов modal, при отсутствии в PATH — через python -m modal
  let run = spawnSync("modal", args, { stdio: "inherit" });
  if (run.error?.code === "ENOENT") {
    run = spawnSync("python", ["-m", "modal", ...args], { stdio: "inherit" });
  }

  if (run.status !== 0) {
    process.exit(run.status ?? 1);
  }
}

const publicUrl = await waitForTcpTunnel();
const hostPort = publicUrl.replace(/^tcp:\/\//, "");
const proxyUrl = `http://${encodeURIComponent(PROXY_USER)}:${encodeURIComponent(PROXY_PASS)}@${hostPort}`;

console.log(`Ngrok tunnel: ${publicUrl}`);
console.log(`Updating Modal secret "${SECRET_NAME}" (country=${PROXY_COUNTRY})...`);
updateModalSecret(proxyUrl);
console.log("Done. Ready: modal run modal_app.py --target-url https://gemini.google.com/");
