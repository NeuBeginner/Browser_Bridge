import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { launchStealthBrowser } from "./browser.mjs";

function parseArgs(argv) {
  const args = { server: false, port: 18923 };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--input") args.input = argv[++i];
    else if (argv[i] === "--output") args.output = argv[++i];
    else if (argv[i] === "--server") args.server = true;
    else if (argv[i] === "--port") args.port = Number(argv[++i]) || 18923;
  }
  if (!args.server && (!args.input || !args.output)) {
    throw new Error("Usage: node src/gemini_ask.mjs (--input <req.json> --output <res.json> | --server [--port 18923])");
  }
  return args;
}

async function firstVisible(page, selectors, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const sel of selectors) {
      const loc = page.locator(sel).first();
      if (await loc.isVisible().catch(() => false)) {
        return loc;
      }
    }
    await page.waitForTimeout(200);
  }
  return null;
}

async function attachFiles(page, filePaths) {
  if (!filePaths.length) return;

  // 1. Кнопка "+" / "Добавить файлы" в панели ввода Gemini
  const triggerSelectors = [
    'uploader button[aria-label*="Добавить"]',
    'uploader button[aria-label*="Загрузить"]',
    'uploader button[aria-label*="Add"]',
    'uploader button[aria-label*="Upload"]',
    'button[aria-label*="Добавить файлы"]',
    'button[aria-label*="Upload files"]',
    'button:has(mat-icon[fonticon="add_2"])',
    'button:has(mat-icon[fonticon="add"])',
  ];

  // 2. Пункт меню "Загрузить файлы" / "Upload files"
  const uploadMenuSelectors = [
    '[data-test-id="local-images-files-uploader-button"]',
    'button[role="menuitem"]:has-text("Загрузить файлы")',
    'button[role="menuitem"]:has-text("Загрузить с устройства")',
    'button[role="menuitem"]:has-text("Upload files")',
    'button[role="menuitem"]:has(mat-icon[fonticon="upload_file"])',
    'button[role="menuitem"]:has(mat-icon[fonticon="attach_file"])',
    'button:has-text("Загрузить файлы")',
    'button:has-text("Upload files")',
  ];

  // Если на странице уже есть input[type="file"], пробуем сначала проверить, откроется ли меню
  const trigger = await firstVisible(page, triggerSelectors, 15000);
  if (!trigger) {
    const directInput = page.locator('input[type="file"]').first();
    if ((await directInput.count()) > 0) {
      await directInput.setInputFiles(filePaths);
    } else {
      throw new Error("Не найдена кнопка добавления файлов в интерфейсе Gemini.");
    }
  } else {
    // Иногда сам клик по триггеру сразу открывает filechooser, а иногда — выпадающее меню
    let chooser = null;
    const immediateChooser = page.waitForEvent("filechooser", { timeout: 2500 }).catch(() => null);
    await trigger.click();
    chooser = await immediateChooser;

    if (chooser) {
      await chooser.setFiles(filePaths);
    } else {
      const menuItem = await firstVisible(page, uploadMenuSelectors, 5000);
      if (menuItem) {
        const [fc] = await Promise.all([
          page.waitForEvent("filechooser", { timeout: 15000 }),
          menuItem.click(),
        ]);
        await fc.setFiles(filePaths);
      } else {
        const directInput = page.locator('input[type="file"]').first();
        if ((await directInput.count()) === 0) {
          throw new Error("Не найден пункт меню загрузки файлов и input[type=file].");
        }
        await directInput.setInputFiles(filePaths);
      }
    }
  }

  // Ждём завершения загрузки всех вложений (исчезновение прогресс-баров/спиннеров)
  await page.waitForTimeout(800);
  const uploadDeadline = Date.now() + 90_000;
  while (Date.now() < uploadDeadline) {
    const uploading = await page.evaluate(() => {
      const bar = document.querySelector("input-area-v2, .input-area-container, form") || document.body;
      const spinners = bar.querySelectorAll(
        'mat-progress-spinner, mat-progress-bar, [role="progressbar"], .loading-indicator'
      );
      return Array.from(spinners).some((el) => {
        const st = window.getComputedStyle(el);
        return st.display !== "none" && st.visibility !== "hidden" && el.getBoundingClientRect().width > 0;
      });
    });
    if (!uploading) break;
    await page.waitForTimeout(400);
  }
  await page.waitForTimeout(500);
}

const RESPONSE_SELECTOR = 'model-response, [data-test-id="model-response"]';

async function waitForResponseComplete(page, prevCount, timeoutMs) {
  const deadline = Date.now() + timeoutMs;

  // Ждём появления нового контейнера ответа модели
  while (Date.now() < deadline) {
    const count = await page.locator(RESPONSE_SELECTOR).count();
    if (count > prevCount) break;
    await page.waitForTimeout(250);
  }

  const finalCount = await page.locator(RESPONSE_SELECTOR).count();
  if (finalCount <= prevCount) {
    throw new Error("Таймаут ожидания начала ответа Gemini (контейнер ответа не появился).");
  }

  let lastText = "";
  let stableSince = 0;

  while (Date.now() < deadline) {
    const state = await page.evaluate((respSel) => {
      const responses = document.querySelectorAll(respSel);
      const last = responses[responses.length - 1];
      if (!last) return { streaming: true, hasFooter: false, text: "" };

      // Признак активного стриминга — кнопка Stop в панели ввода
      const stopCandidates = document.querySelectorAll(
        'button[aria-label*="Остановить"], button[aria-label*="Stop"], button:has(mat-icon[fonticon="stop"]), .stop-icon'
      );
      const streaming = Array.from(stopCandidates).some((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });

      // Кнопки под завершённым ответом (Copy / Like / More)
      const hasFooter = Boolean(
        last.querySelector(
          'copy-button button, button[data-test-id="copy-button"], button[aria-label*="Скопировать ответ"], button[aria-label*="Copy response"], button[aria-label*="Хороший ответ"], button[aria-label*="Good response"], button:has(mat-icon[fonticon="content_copy"]), button:has(mat-icon[fonticon="thumb_up"])'
        )
      );

      // Текст именно ответа, без скрытого блока рассуждений
      const articles = last.querySelectorAll("article");
      const contentEl =
        last.querySelector("message-content .markdown, message-content") ||
        (articles.length ? articles[articles.length - 1] : null) ||
        last;
      const text = (contentEl.innerText || "").trim();

      return { streaming, hasFooter, text };
    }, RESPONSE_SELECTOR);

    if (state.text && state.text === lastText) {
      if (!stableSince) stableSince = Date.now();
    } else {
      lastText = state.text;
      stableSince = 0;
    }

    const stableMs = stableSince ? Date.now() - stableSince : 0;

    // Условие завершения: нет кнопки Stop, есть текст и (появились кнопки действий ИЛИ текст не меняется 2.5 сек)
    if (!state.streaming && state.text.length > 0 && ((state.hasFooter && stableMs >= 800) || stableMs >= 2500)) {
      await page.waitForTimeout(300);
      return;
    }

    await page.waitForTimeout(350);
  }

  throw new Error(`Таймаут ожидания окончания генерации (${timeoutMs} мс).`);
}

async function extractMarkdown(page, cdp = null) {
  // Способ 1: нативная кнопка Copy в последнем model-response (чистый Markdown, таблицы, LaTeX)
  let clipboardMarkdown = "";
  let clipboardError = "";
  let debugInfo = [];
  try {
    await page.bringToFront().catch(() => {});

    // Перехватываем запись в буфер обмена в MAIN world страницы
    const hookScript = `(() => {
      window.__bbCopiedText = "";
      if (!window.__bbClipboardHooked && navigator.clipboard) {
        window.__bbClipboardHooked = true;
        const origWriteText = navigator.clipboard.writeText?.bind(navigator.clipboard);
        if (origWriteText) {
          navigator.clipboard.writeText = async (text) => {
            window.__bbCopiedText = String(text ?? "");
            return origWriteText(text);
          };
        }
        const origWrite = navigator.clipboard.write?.bind(navigator.clipboard);
        if (origWrite) {
          navigator.clipboard.write = async (items) => {
            try {
              for (const item of items || []) {
                if (item?.types?.includes("text/plain")) {
                  const blob = await item.getType("text/plain");
                  window.__bbCopiedText = await blob.text();
                  break;
                }
              }
            } catch {}
            return origWrite(items);
          };
        }
      }
      if (!window.__bbExecCopyHooked) {
        window.__bbExecCopyHooked = true;
        const origExec = document.execCommand?.bind(document);
        if (origExec) {
          document.execCommand = function(cmd, ...args) {
            if (String(cmd).toLowerCase() === "copy") {
              const sel = window.getSelection()?.toString() || "";
              const active = document.activeElement;
              const val = (active && "value" in active) ? active.value : "";
              window.__bbCopiedText = sel || val || window.__bbCopiedText || "";
            }
            return origExec(cmd, ...args);
          };
        }
      }
    })()`;
    if (cdp) {
      await cdp.send("Runtime.evaluate", { expression: hookScript }).catch(() => {});
    } else {
      await page.evaluate(hookScript).catch(() => {});
    }

    const sentinel = `__CLIPBOARD_SENTINEL_${Date.now()}__`;
    // Не фатально: если документ ещё без фокуса, сам клик по Copy даст ему фокус
    await page
      .evaluate((s) => navigator.clipboard.writeText(s), sentinel)
      .catch(() => {});

    const modelRespCount = await page.locator("model-response").count();
    const lastResponse =
      modelRespCount > 0 ? page.locator("model-response").last() : page.locator(RESPONSE_SELECTOR).last();
    debugInfo.push(`modelRespCount=${modelRespCount}`);

    const copySelectors = [
      'button[data-test-id="copy-button"]',
      "copy-button button",
      'message-actions button:has(mat-icon[fonticon="content_copy"])',
      'button[aria-label*="Скопировать ответ"]',
      'button[aria-label*="Copy response"]',
      'button:has(mat-icon[fonticon="content_copy"])',
      'button[aria-label*="Копировать"]',
      'button[aria-label*="Copy"]',
    ];

    for (const sel of copySelectors) {
      let btn = lastResponse.locator(sel).filter({ visible: true }).last();
      let cnt = await btn.count();
      if (cnt === 0) {
        // Если кнопка Copy вынесена за пределы [data-test-id="model-response"], ищем последнюю видимую на странице
        // (исключая кнопки копирования внутри code-block)
        const pageVis = page.locator(sel).filter({ visible: true });
        const pageVisCnt = await pageVis.count();
        const pageBtn = pageVis.last();
        if (pageVisCnt > 0 && !sel.includes("Copy") && !sel.includes("Копировать")) {
          const inCode = await pageBtn.evaluate((el) => Boolean(el.closest("code-block, pre"))).catch(() => false);
          if (!inCode) {
            btn = pageBtn;
            cnt = pageVisCnt;
          }
        } else if (pageVisCnt > 0 && (sel.includes("ответ") || sel.includes("response"))) {
          btn = pageBtn;
          cnt = pageVisCnt;
        }
      }
      if (cnt === 0) continue;

      await btn.scrollIntoViewIfNeeded().catch(() => {});
      const vis = await btn.isVisible().catch(() => false);
      debugInfo.push(`sel=${sel}:cnt=${cnt},vis=${vis}`);
      if (!vis) continue;

      await btn.click();

      // Ждём асинхронную запись в буфер (до 1.5 сек)
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        await page.waitForTimeout(150);
        let hooked = "";
        if (cdp) {
          const res = await cdp.send("Runtime.evaluate", { expression: "window.__bbCopiedText || ''", returnByValue: true }).catch(() => null);
          hooked = res?.result?.value || "";
        } else {
          hooked = await page.evaluate(() => window.__bbCopiedText || "").catch(() => "");
        }
        if (hooked && hooked !== sentinel) {
          clipboardMarkdown = hooked.trim();
          break;
        }
        const copied = await page
          .evaluate(() => navigator.clipboard.readText())
          .catch((e) => {
            clipboardError = e?.message || String(e);
            return "";
          });
        if (copied && copied !== sentinel) {
          clipboardMarkdown = copied.trim();
          break;
        }
      }
      if (clipboardMarkdown) break;
    }
  } catch (err) {
    clipboardError = err?.message || String(err);
  }

  if (!clipboardMarkdown) {
    console.error("Clipboard extraction skipped:", clipboardError || "empty clipboard after Copy click", debugInfo.join(" | "));
  }

  // Способ 2 (fallback) + чистый plain text без кнопок, чипов файлов и лигатур mat-icon
  const domResult = await page.evaluate((respSel) => {
    const responses = document.querySelectorAll(respSel);
    const last = responses[responses.length - 1];
    if (!last) return { markdown: "", text: "" };

    const articles = last.querySelectorAll("article");
    const root =
      last.querySelector("message-content .markdown-main-panel") ||
      last.querySelector("message-content .markdown") ||
      last.querySelector("message-content") ||
      (articles.length ? articles[articles.length - 1] : null) ||
      last;

    const SKIP_TAGS = new Set([
      "button",
      "mat-icon",
      "svg",
      "style",
      "script",
      "noscript",
      "message-actions",
      "response-footer",
      "model-thoughts",
      "copy-button",
    ]);

    const BLOCK_TAGS = new Set([
      "p",
      "div",
      "section",
      "article",
      "li",
      "ul",
      "ol",
      "pre",
      "blockquote",
      "table",
      "tr",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "hr",
    ]);

    function shouldSkip(node) {
      if (node.nodeType !== Node.ELEMENT_NODE) return false;
      const tag = node.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag)) return true;
      if (node.getAttribute("role") === "toolbar") return true;
      if (
        node.classList?.contains("response-footer") ||
        node.classList?.contains("buttons-container") ||
        node.classList?.contains("code-block-decoration") ||
        node.classList?.contains("thoughts-container")
      ) {
        return true;
      }
      return false;
    }

    function nodeToText(node) {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent || "";
      if (node.nodeType !== Node.ELEMENT_NODE || shouldSkip(node)) return "";

      const tag = node.tagName.toLowerCase();
      if (tag === "br") return "\n";

      if (tag === "code-block" || node.classList?.contains("code-block")) {
        const code = (node.querySelector("pre code, pre")?.textContent || "").replace(/\n$/, "");
        return `\n${code}\n`;
      }

      const content = Array.from(node.childNodes).map(nodeToText).join("");
      if (BLOCK_TAGS.has(tag)) {
        const trimmed = content.trim();
        return trimmed ? `${trimmed}\n` : "";
      }
      return content;
    }

    function nodeToMd(node, listDepth = 0) {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent || "";
      if (node.nodeType !== Node.ELEMENT_NODE || shouldSkip(node)) return "";

      const tag = node.tagName.toLowerCase();

      if (tag === "code-block" || node.classList?.contains("code-block")) {
        const lang = (node.querySelector(".code-block-decoration span")?.textContent || "").trim();
        const code = (node.querySelector("pre code, pre")?.textContent || "").replace(/\n$/, "");
        return `\n\`\`\`${lang}\n${code}\n\`\`\`\n\n`;
      }
      if (tag === "pre") {
        const codeEl = node.querySelector("code");
        const langMatch = (codeEl?.className || "").match(/language-([\w+-]+)/);
        const lang = langMatch ? langMatch[1] : "";
        const code = (codeEl ? codeEl.textContent : node.textContent || "").replace(/\n$/, "");
        return `\n\`\`\`${lang}\n${code}\n\`\`\`\n\n`;
      }
      if (tag === "code") return `\`${node.textContent}\``;

      const children = () => Array.from(node.childNodes).map((c) => nodeToMd(c, listDepth)).join("");

      if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        return `\n${"#".repeat(level)} ${children().trim()}\n\n`;
      }
      if (tag === "p") return `${children().trim()}\n\n`;
      if (tag === "br") return "\n";
      if (tag === "hr") return "\n---\n\n";
      if (tag === "strong" || tag === "b") return `**${children()}**`;
      if (tag === "em" || tag === "i") return `*${children()}*`;
      if (tag === "a") {
        const href = node.getAttribute("href") || "";
        const label = children().trim() || href;
        return href ? `[${label}](${href})` : label;
      }
      if (tag === "blockquote") {
        return (
          children()
            .trim()
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n") + "\n\n"
        );
      }
      if (tag === "ul" || tag === "ol") {
        const items = Array.from(node.children).filter((el) => el.tagName.toLowerCase() === "li");
        const indent = "  ".repeat(listDepth);
        const lines = items.map((li, idx) => {
          const prefix = tag === "ol" ? `${idx + 1}. ` : "- ";
          const body = Array.from(li.childNodes)
            .map((c) => nodeToMd(c, listDepth + 1))
            .join("")
            .trim();
          return `${indent}${prefix}${body}`;
        });
        return `${lines.join("\n")}\n\n`;
      }
      if (tag === "table") {
        const rows = Array.from(node.querySelectorAll("tr")).map((tr) =>
          Array.from(tr.querySelectorAll("th, td")).map((cell) =>
            cell.innerText.replace(/\s+/g, " ").trim()
          )
        );
        if (!rows.length) return "";
        const header = `| ${rows[0].join(" | ")} |`;
        const sep = `| ${rows[0].map(() => "---").join(" | ")} |`;
        const body = rows.slice(1).map((r) => `| ${r.join(" | ")} |`).join("\n");
        return `\n${header}\n${sep}${body ? `\n${body}` : ""}\n\n`;
      }

      return children();
    }

    const md = nodeToMd(root).replace(/\n{3,}/g, "\n\n").trim();
    const text = nodeToText(root).replace(/\n{3,}/g, "\n\n").trim();
    return { markdown: md, text };
  }, RESPONSE_SELECTOR);

  return {
    markdown: clipboardMarkdown || domResult.markdown,
    text: domResult.text,
    markdownSource: clipboardMarkdown ? "clipboard" : "dom",
  };
}

function buildModelMatcher(modelName) {
  const raw = String(modelName || "").trim();
  const lower = raw.toLowerCase();
  if (lower === "auto" || lower === "авто") {
    return (txt, testId) => /\bauto\b|авто|адаптируется/i.test(txt) || /\bauto\b/i.test(testId);
  }
  if (lower === "fast" || lower === "flash" || lower === "быстрая" || lower === "hydrogen") {
    return (txt, testId) => /\bfast\b|быстр|flash|hydrogen|повседнев/i.test(txt) || /fast|flash|hydrogen/i.test(testId);
  }
  if (lower === "thinking" || lower === "think" || lower === "думающая") {
    return (txt, testId) =>
      /\bthinking\b|думающ|neon|глубок/i.test(txt) || /thinking|reason|neon/i.test(testId);
  }
  if (lower === "pro" || lower === "neon") {
    return (txt, testId) => /\bpro\b|neon|глубок/i.test(txt) || /\bpro\b|neon/i.test(testId);
  }
  return (txt, testId) => txt.toLowerCase().includes(lower) || testId.toLowerCase().includes(lower);
}

async function selectModel(page, modelName) {
  if (!modelName || !String(modelName).trim()) {
    return null;
  }

  const matcher = buildModelMatcher(modelName);
  const triggerSelectors = [
    'bard-mode-switcher button',
    'button[data-test-id="bard-mode-menu-button"]',
    '[data-test-id="bard-mode-switcher"] button',
    'button.input-area-switch',
    'button[aria-haspopup="menu"]:has-text("Fast")',
    'button[aria-haspopup="menu"]:has-text("Thinking")',
    'button[aria-haspopup="menu"]:has-text("Pro")',
    'button[aria-haspopup="menu"]:has-text("Быстрая")',
    'button[aria-haspopup="menu"]:has-text("Думающая")',
    'button[aria-haspopup="menu"]:has-text("2.5")',
    'button[aria-haspopup="menu"]:has-text("Gemini")',
  ];

  const trigger = await firstVisible(page, triggerSelectors, 8_000);
  if (!trigger) {
    throw new Error(`Не найден переключатель модели Gemini для выбора "${modelName}".`);
  }

  const currentText = ((await trigger.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
  const currentTestId = (await trigger.getAttribute("data-test-id").catch(() => "")) || "";
  if (matcher(currentText, currentTestId)) {
    return currentText || modelName;
  }

  await trigger.click();

  const menuItemLoc = page
    .locator('[role="menuitem"], [role="menuitemradio"], [role="option"], .mat-mdc-menu-panel button, mat-option')
    .filter({ visible: true });

  const menuDeadline = Date.now() + 5_000;
  while (Date.now() < menuDeadline) {
    if ((await menuItemLoc.count()) > 0) break;
    await page.waitForTimeout(100);
  }

  const count = await menuItemLoc.count();
  const available = [];
  for (let i = 0; i < count; i++) {
    const item = menuItemLoc.nth(i);
    const txt = ((await item.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
    const aria = (await item.getAttribute("aria-label").catch(() => "")) || "";
    const testId = (await item.getAttribute("data-test-id").catch(() => "")) || "";
    const combined = `${txt} ${aria}`.trim();
    if (combined) available.push(txt || aria);
    // Пропускаем подменю (например, «Уровень рассуждений >»)
    if (txt.includes("keyboard_arrow_right") || /уровень рассужден|reasoning level/i.test(combined)) continue;
    if (matcher(combined, testId)) {
      await item.click();
      await page.waitForTimeout(300);
      return txt || aria || String(modelName);
    }
  }

  await page.keyboard.press("Escape").catch(() => {});
  throw new Error(
    `Модель "${modelName}" не найдена в меню Gemini. Доступные пункты: ${available.join(" | ") || "(пусто)"}`
  );
}

function normalizeGeminiUrl(urlStr) {
  return String(urlStr || "").trim().replace(/\/+$/, "");
}

async function ensureGeminiPageReady(page, chatUrl) {
  const target = normalizeGeminiUrl(chatUrl || "https://gemini.google.com/app");
  const current = normalizeGeminiUrl(page.url());
  const isNewChat = target === "https://gemini.google.com/app";
  const respCount = await page.locator(RESPONSE_SELECTOR).count().catch(() => 0);

  const alreadyOnTarget = isNewChat
    ? current === target && respCount === 0
    : current === target;

  if (!alreadyOnTarget) {
    await page.goto(chatUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => {});
  }

  if (page.url().includes("accounts.google.com")) {
    throw new Error("Сессия Google разлогинена (редирект на accounts.google.com). Обновите профиль через login_vnc.");
  }

  const editorSelectors = [
    'rich-textarea div.ql-editor[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"]',
  ];

  let editor = await firstVisible(page, editorSelectors, 25_000);
  if (!editor && alreadyOnTarget) {
    // Если страница была кэширована, но редактор не виден — перезагружаем
    await page.goto(chatUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => {});
    editor = await firstVisible(page, editorSelectors, 25_000);
  }
  if (!editor) {
    throw new Error("Не найдено поле ввода промпта Gemini (возможно, изменился DOM или сессия не авторизована).");
  }
  return editor;
}

async function runSingleRequest(page, cdpClip, req) {
  const prompt = (req.prompt || "").trim();
  const files = Array.isArray(req.files) ? req.files : [];
  const chatUrl = req.chatUrl || "https://gemini.google.com/app";
  const model = (req.model || "").trim();
  const timeoutMs = (req.timeoutSec || 180) * 1000;
  const screenshotPath = req.screenshotPath || "";
  const startedAt = Date.now();

  if (!prompt && !files.length) {
    throw new Error("Нужно передать prompt или хотя бы один файл.");
  }

  const editor = await ensureGeminiPageReady(page, chatUrl);

  // Переключаем модель перед отправкой, если указана
  const modelSelected = model ? await selectModel(page, model) : null;

  const prevResponseCount = await page.locator(RESPONSE_SELECTOR).count();

  // Загружаем вложенные файлы (если есть)
  if (files.length > 0) {
    await attachFiles(page, files);
  }

  // Вводим промпт (insertText безопасен для многострочного текста — не отправляет по Enter)
  if (prompt) {
    await editor.click();
    await page.keyboard.insertText(prompt);
    await page.waitForTimeout(300);
  }

  // Жмём кнопку отправки
  const sendBtn = await firstVisible(
    page,
    [
      'button.send-button:not([aria-disabled="true"]):not([disabled])',
      'button[aria-label*="Отправить"]:not([aria-disabled="true"]):not([disabled])',
      'button[aria-label*="Send"]:not([aria-disabled="true"]):not([disabled])',
      'button:has(mat-icon[fonticon="send"]):not([aria-disabled="true"]):not([disabled])',
    ],
    15_000
  );
  if (!sendBtn) {
    throw new Error("Кнопка отправки не стала активной (проверьте загрузку вложений или текст промпта).");
  }
  await sendBtn.click();

  // Ждём завершения генерации
  await waitForResponseComplete(page, prevResponseCount, timeoutMs);

  // Забираем чистый Markdown и текст
  const extracted = await extractMarkdown(page, cdpClip);

  if (screenshotPath) {
    fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
    await page.screenshot({ path: screenshotPath, fullPage: false });
  }

  return {
    ok: true,
    chat_url: page.url(),
    ...(modelSelected ? { model_selected: modelSelected } : {}),
    markdown: extracted.markdown,
    text: extracted.text,
    markdown_source: extracted.markdownSource,
    attached_files: files.map((f) => path.basename(f)),
    elapsed_ms: Date.now() - startedAt,
  };
}

async function buildErrorPayload(page, err, screenshotPath, startedAt) {
  const errShot = screenshotPath || "/tmp/gemini_error.png";
  let domDebug = null;
  const pageAlive = Boolean(page && !page.isClosed());
  if (pageAlive) {
    try {
      fs.mkdirSync(path.dirname(errShot), { recursive: true });
    } catch {}
    await page.screenshot({ path: errShot, fullPage: true, timeout: 10_000 }).catch(() => {});
    domDebug = await Promise.race([
      page
        .evaluate(() => {
          const island = document.querySelector("declared-route-island-page, bard-sidenav-content") || document.body;
          const allBtns = Array.from(island.querySelectorAll("button")).map((b) => ({
            aria: b.getAttribute("aria-label"),
            testId: b.getAttribute("data-test-id"),
            cls: typeof b.className === "string" ? b.className.slice(0, 60) : "",
            icon: b.querySelector("mat-icon")?.getAttribute("fonticon") || b.querySelector("mat-icon")?.textContent?.trim() || "",
            text: (b.innerText || "").trim().slice(0, 30),
          }));
          const sampleP = island.querySelector("p, ul, li, h1, h2, h3");
          const pAncestors = [];
          let cur = sampleP;
          while (cur && cur !== document.body && pAncestors.length < 10) {
            pAncestors.push({
              tag: cur.tagName.toLowerCase(),
              cls: typeof cur.className === "string" ? cur.className.slice(0, 80) : "",
              testId: cur.getAttribute("data-test-id") || "",
              role: cur.getAttribute("role") || "",
            });
            cur = cur.parentElement;
          }
          const testIds = Array.from(island.querySelectorAll("[data-test-id]"))
            .map((el) => ({ tag: el.tagName.toLowerCase(), id: el.getAttribute("data-test-id") }))
            .slice(0, 40);
          return { allBtns: allBtns.slice(-20), pAncestors, testIds };
        })
        .catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);
  }
  return {
    ok: false,
    error: err?.message || String(err),
    page_url: pageAlive ? page.url() : "",
    error_screenshot: errShot,
    dom_debug: domDebug,
    elapsed_ms: Date.now() - startedAt,
  };
}

async function initClipboardCdp(context, page) {
  const cdpClip = await context.newCDPSession(page);
  await cdpClip
    .send("Browser.grantPermissions", {
      origin: "https://gemini.google.com",
      permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
    })
    .catch(() => {});
  await cdpClip
    .send("Emulation.setFocusEmulationEnabled", { enabled: true })
    .catch(() => {});
  return cdpClip;
}

async function sanitizeBrowserState(context, currentPage, currentCdpClip) {
  // Закрываем случайно открытые попапы/вкладки
  const pages = context.pages();
  for (const p of pages) {
    if (p !== currentPage && !p.isClosed()) {
      await p.close().catch(() => {});
    }
  }

  if (!currentPage || currentPage.isClosed()) {
    // context.newPage() уже обёрнут в browser.mjs и применяет applyCdpOverrides
    const fresh = await context.newPage();
    const freshCdp = await initClipboardCdp(context, fresh);
    return { page: fresh, cdpClip: freshCdp };
  }

  // Закрываем возможные модалки и сбрасываем SPA, чтобы следующий запрос не унаследовал битый DOM
  await currentPage.keyboard.press("Escape").catch(() => {});
  await currentPage.goto("about:blank", { waitUntil: "domcontentloaded", timeout: 10_000 });
  return { page: currentPage, cdpClip: currentCdpClip };
}

async function openGeminiSession() {
  const { browser, context } = await launchStealthBrowser({
    headless: process.env.HEADLESS !== "false",
    channel: process.env.BROWSER_CHANNEL ?? "chromium",
    osProfile: process.env.OS_PROFILE || "auto",
    userDataDir: process.env.PROFILE_DIR || process.env.USER_DATA_DIR || "/data/profile/default",
    cleanProfileLocks: true,
    proxyServer: process.env.PROXY_SERVER || "",
    proxyUsername: process.env.PROXY_USERNAME || "",
    proxyPassword: process.env.PROXY_PASSWORD || "",
    proxyCountry: process.env.PROXY_COUNTRY || "",
    timezoneId: process.env.TIMEZONE_ID || "",
    locale: process.env.LOCALE || "",
  });

  const page = context.pages()[0] || (await context.newPage());

  // Разрешаем чтение/запись буфера обмена для кнопки Copy на gemini.google.com
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: "https://gemini.google.com",
  });

  const cdpClip = await initClipboardCdp(context, page);

  return { browser, context, page, cdpClip };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

async function startServer(port) {
  let { browser, context, page, cdpClip } = await openGeminiSession();

  // Прогреваем стартовую страницу Gemini сразу при запуске контейнера
  await page.goto("https://gemini.google.com/app", { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});

  let busy = Promise.resolve();
  const enqueue = (fn) => {
    const next = busy.then(fn, fn);
    busy = next.catch(() => {});
    return next;
  };

  const server = http.createServer(async (req, res) => {
    const sendJson = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(obj));
    };

    if (req.method === "GET" && req.url === "/health") {
      return sendJson(200, { ok: true, url: page && !page.isClosed() ? page.url() : "" });
    }

    if (req.method === "POST" && req.url === "/shutdown") {
      await enqueue(async () => {
        await context.close().catch(() => {});
        if (browser) await browser.close().catch(() => {});
      });
      sendJson(200, { ok: true });
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1000).unref();
      return;
    }

    if (req.method === "POST" && req.url === "/ask") {
      try {
        const body = await readJsonBody(req);
        const result = await enqueue(async () => {
          if (!page || page.isClosed()) {
            page = context.pages()[0] || (await context.newPage());
            cdpClip = await initClipboardCdp(context, page);
          }
          const startedAt = Date.now();
          try {
            return await runSingleRequest(page, cdpClip, body);
          } catch (err) {
            const errPayload = await buildErrorPayload(page, err, body.screenshotPath || "", startedAt);

            let fatal = false;
            try {
              const sanitized = await sanitizeBrowserState(context, page, cdpClip);
              page = sanitized.page;
              cdpClip = sanitized.cdpClip;
            } catch (resetErr) {
              console.error("Failed to sanitize browser state:", resetErr?.message || resetErr);
              fatal = true;
            }

            return {
              ...errPayload,
              fatal,
              page_url: page && !page.isClosed() ? page.url() : errPayload.page_url || "",
            };
          }
        });
        return sendJson(result.ok ? 200 : 500, result);
      } catch (err) {
        return sendJson(400, { ok: false, error: err?.message || String(err) });
      }
    }

    sendJson(404, { ok: false, error: "Not found" });
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  console.error(`Gemini warm worker listening on 127.0.0.1:${port}`);
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.server) {
    await startServer(args.port);
    return;
  }

  const req = JSON.parse(fs.readFileSync(args.input, "utf8"));
  const startedAt = Date.now();
  const { browser, context, page, cdpClip } = await openGeminiSession();

  try {
    const payload = await runSingleRequest(page, cdpClip, req);
    fs.writeFileSync(args.output, JSON.stringify(payload, null, 2), "utf8");
  } catch (err) {
    const failPayload = await buildErrorPayload(page, err, req.screenshotPath || "", startedAt);
    fs.writeFileSync(args.output, JSON.stringify(failPayload, null, 2), "utf8");
    process.exitCode = 1;
  } finally {
    await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
