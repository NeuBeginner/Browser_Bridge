import readline from 'node:readline/promises';
import fs from 'node:fs/promises';
import path from 'node:path';
import { launchStealthBrowser } from './browser.mjs';
import { humanDelay, simulateHumanPresence } from './behavior.mjs';

function parseArgs(argv) {
  const args = {
    targetUrl: null,
    proxyServer: process.env.PROXY_SERVER || '',
    proxyUsername: process.env.PROXY_USERNAME || '',
    proxyPassword: process.env.PROXY_PASSWORD || '',
    proxyCountry: process.env.PROXY_COUNTRY || '',
    timezoneId: process.env.TIMEZONE_ID || '',
    locale: process.env.LOCALE || '',
    channel: process.env.BROWSER_CHANNEL ?? 'chromium',
    osProfile: process.env.OS_PROFILE ?? 'auto',
    userDataDir: process.env.USER_DATA_DIR || '',
    profileName: process.env.PROFILE_NAME || '',
    cleanProfileLocks: process.env.CLEAN_PROFILE_LOCKS === 'true',
    exportStorage: process.env.EXPORT_STORAGE_STATE || '',
    importStorage: process.env.IMPORT_STORAGE_STATE || '',
    headless: process.env.HEADLESS !== 'false',
    behavior: process.env.ENABLE_BEHAVIOR !== 'false',
    interactive: false,
    waitForClose: process.env.WAIT_FOR_CLOSE === 'true',
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--') && !args.targetUrl) {
      args.targetUrl = token;
      continue;
    }
    const next = argv[i + 1];
    switch (token) {
      case '--url':
      case '--target-url':
        if (next) {
          args.targetUrl = next;
          i++;
        }
        break;
      case '--proxy-server':
        if (next) {
          args.proxyServer = next;
          i++;
        }
        break;
      case '--proxy-username':
        if (next) {
          args.proxyUsername = next;
          i++;
        }
        break;
      case '--proxy-password':
        if (next) {
          args.proxyPassword = next;
          i++;
        }
        break;
      case '--proxy-country':
        if (next) {
          args.proxyCountry = next;
          i++;
        }
        break;
      case '--timezone-id':
        if (next) {
          args.timezoneId = next;
          i++;
        }
        break;
      case '--locale':
        if (next) {
          args.locale = next;
          i++;
        }
        break;
      case '--channel':
        if (next !== undefined) {
          args.channel = next;
          i++;
        }
        break;
      case '--os-profile':
        if (next) {
          args.osProfile = next;
          i++;
        }
        break;
      case '--user-data-dir':
        if (next) {
          args.userDataDir = next;
          i++;
        }
        break;
      case '--profile':
      case '--profile-name':
        if (next) {
          args.profileName = next;
          i++;
        }
        break;
      case '--clean-locks':
        args.cleanProfileLocks = true;
        break;
      case '--export-storage':
        if (next) {
          args.exportStorage = next;
          i++;
        }
        break;
      case '--import-storage':
        if (next) {
          args.importStorage = next;
          i++;
        }
        break;
      case '--headless':
        if (next) {
          args.headless = next !== 'false';
          i++;
        }
        break;
      case '--interactive':
      case '--login':
        args.interactive = true;
        args.headless = false;
        break;
      case '--wait-for-close':
        args.waitForClose = true;
        args.headless = false;
        break;
      case '--no-behavior':
        args.behavior = false;
        break;
      default:
        break;
    }
  }

  if (!args.userDataDir && args.profileName) {
    args.userDataDir = path.resolve('profiles', args.profileName);
  }

  args.targetUrl =
    args.targetUrl ||
    process.env.TARGET_URL ||
    process.env.CHECK_URL ||
    'https://bot.sannysoft.com/';

  return args;
}

function buildScreenshotPath(targetUrl) {
  let slug = 'check';
  try {
    const parsed = new URL(targetUrl);
    const host = parsed.hostname.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '');
    const subPath = parsed.pathname.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '');
    slug = [host, subPath].filter(Boolean).join('_') || 'check';
  } catch {
    slug = 'check';
  }
  return path.resolve(`screenshots/${slug}.png`);
}

async function waitForPageChecks(page, targetUrl) {
  const lower = targetUrl.toLowerCase();
  if (lower.includes('browserleaks.com/webrtc')) {
    await page
      .waitForFunction(
        () => {
          const rows = Array.from(document.querySelectorAll('table tr'));
          const leakRow = rows.find((r) => /WebRTC Leak Test/i.test(r.cells?.[0]?.innerText || ''));
          const statusText = leakRow?.cells?.[1]?.innerText?.trim() || '';
          return statusText.length > 0;
        },
        { timeout: 30000 },
      )
      .catch(() => {});
  } else if (lower.includes('iphey.com')) {
    await page
      .waitForFunction(() => /MX SCORE/i.test(document.body?.innerText || ''), { timeout: 15000 })
      .catch(() => {});
  } else if (lower.includes('pixelscan.net')) {
    await page
      .waitForFunction(
        () => {
          const text = document.body?.innerText || '';
          return /Your Browser Fingerprint is|Masking detected|Consistent/i.test(text);
        },
        { timeout: 15000 },
      )
      .catch(() => {});
  } else if (lower.includes('creepjs')) {
    await page
      .waitForFunction(
        () => {
          const text = document.body?.innerText || '';
          return (
            /like headless/i.test(text) &&
            /stealth/i.test(text) &&
            /worker/i.test(text) &&
            /navigator/i.test(text)
          );
        },
        { timeout: 30000 },
      )
      .catch(() => {});
    await page.waitForTimeout(4000);
  }
}

async function runCheck() {
  const opts = parseArgs(process.argv.slice(2));
  const screenshotPath = buildScreenshotPath(opts.targetUrl);

  const { browser, context, profile } = await launchStealthBrowser({
    headless: opts.headless,
    channel: opts.channel,
    osProfile: opts.osProfile,
    userDataDir: opts.userDataDir,
    cleanProfileLocks: opts.cleanProfileLocks,
    proxyServer: opts.proxyServer,
    proxyUsername: opts.proxyUsername,
    proxyPassword: opts.proxyPassword,
    proxyCountry: opts.proxyCountry,
    timezoneId: opts.timezoneId,
    locale: opts.locale,
  });

  try {
    if (opts.importStorage) {
      const raw = await fs.readFile(path.resolve(opts.importStorage), 'utf8');
      const state = JSON.parse(raw);
      if (Array.isArray(state.cookies) && state.cookies.length > 0) {
        await context.addCookies(state.cookies);
      }
    }

    const page = context.pages()[0] || (await context.newPage());
    const pixelscanApi = [];
    let pixelscanCoreFonts = [];
    if (opts.targetUrl.toLowerCase().includes('pixelscan.net')) {
      page.on('response', async (resp) => {
        const url = resp.url();
        if (url.includes('/s/api/') && !url.includes('/s/api/m')) {
          try {
            const text = await resp.text();
            pixelscanApi.push({
              endpoint: url.replace('https://pixelscan.net', ''),
              body: text.slice(0, 500),
            });
            if (url.endsWith('/s/api/gf')) {
              const parsed = JSON.parse(text);
              pixelscanCoreFonts = parsed?.value?.core || [];
            } else if (url.endsWith('/s/api/co')) {
              const post = JSON.parse(resp.request().postData() || '{}');
              const detected = new Set(post.fonts || []);
              const missing = pixelscanCoreFonts.filter((f) => !detected.has(f));
              pixelscanApi.push({
                endpoint: '/s/api/co (req fonts)',
                body: `detected=${detected.size}, core=${pixelscanCoreFonts.length}, missing=${JSON.stringify(missing)}`,
              });
            }
          } catch {
            // Ignore unreadable bodies.
          }
        }
      });
    }

    await page.goto(opts.targetUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });

    // Wait for network & async fingerprint scripts to settle.
    await page.waitForLoadState('networkidle', { timeout: 25000 }).catch(() => {});
    await waitForPageChecks(page, opts.targetUrl);
    await humanDelay(2000, 3200);

    if (opts.behavior) {
      await simulateHumanPresence(page);
    }

    if (opts.interactive) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        await rl.question(
          '\nInteractive mode: complete login/consent in the browser window, then press Enter to save profile and close...',
        );
      } finally {
        rl.close();
      }
    } else if (opts.waitForClose) {
      console.log('Waiting for browser window/tab to be closed by user...');
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (!done) {
            done = true;
            resolve();
          }
        };
        context.once('close', finish);
        page.once('close', finish);
      });
    }

    if (opts.exportStorage) {
      const exportPath = path.resolve(opts.exportStorage);
      await fs.mkdir(path.dirname(exportPath), { recursive: true });
      await context.storageState({ path: exportPath });
      console.log(`Storage state exported to: ${exportPath}`);
    }

    if (!page.isClosed()) {
      await fs.mkdir(path.dirname(screenshotPath), { recursive: true });
      await page.screenshot({ path: screenshotPath, fullPage: true });
    }

    const diagnostics = page.isClosed()
      ? {
          url: opts.targetUrl,
          title: 'Closed by user',
          webdriver: null,
          userAgent: profile.userAgent,
          userAgentData: null,
          languages: profile.geo.languages,
          platform: null,
          timezone: profile.geo.timezoneId,
          hardwareConcurrency: null,
          deviceMemory: null,
          pluginsLength: null,
          webgl: profile.webgl,
          worker: null,
          checks: [],
          creepModals: [],
          bodyPreview: '',
        }
      : await page.evaluate(async () => {
      const rows = Array.from(document.querySelectorAll('table tr'));
      const checks = [];

      for (const row of rows) {
        const cells = Array.from(row.querySelectorAll('td, th'));
        if (cells.length >= 2) {
          const name = cells[0].innerText.trim();
          const resultEl = cells[1];
          const value = resultEl.innerText.trim();
          const className = resultEl.className || '';
          const status = className.includes('passed')
            ? 'passed'
            : className.includes('failed')
              ? 'failed'
              : className.includes('warn')
                ? 'warn'
                : 'info';

          if (name && name !== 'Test Name') {
            checks.push({ name, value, status });
          }
        }
      }

      let webgl = null;
      try {
        const canvas = document.createElement('canvas');
        const gl =
          canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
        if (gl) {
          const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
          webgl = {
            vendor: debugInfo
              ? gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL)
              : gl.getParameter(gl.VENDOR),
            renderer: debugInfo
              ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)
              : gl.getParameter(gl.RENDERER),
          };
        }
      } catch (err) {
        webgl = { error: String(err) };
      }

      let uaData = null;
      if (navigator.userAgentData) {
        try {
          uaData = await navigator.userAgentData.getHighEntropyValues([
            'platform',
            'platformVersion',
            'architecture',
            'uaFullVersion',
          ]);
        } catch {
          uaData = {
            platform: navigator.userAgentData.platform,
            mobile: navigator.userAgentData.mobile,
          };
        }
      }

      let worker = null;
      try {
        worker = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ timeout: true }), 3000);
          const blob = new Blob(
            [
              '(async () => {' +
                'const uad = navigator.userAgentData ? await navigator.userAgentData.getHighEntropyValues(["platform","platformVersion","brands"]).catch(() => null) : null;' +
                'postMessage({ ua: navigator.userAgent, platform: navigator.platform, hc: navigator.hardwareConcurrency, langs: navigator.languages, uaData: uad });' +
              '})()',
            ],
            { type: 'application/javascript' },
          );
          const url = URL.createObjectURL(blob);
          const wk = new Worker(url);
          wk.onmessage = (e) => {
            clearTimeout(timer);
            URL.revokeObjectURL(url);
            wk.terminate();
            resolve(e.data);
          };
          wk.onerror = (e) => {
            clearTimeout(timer);
            resolve({ error: String(e.message || e) });
          };
        });
      } catch (err) {
        const msg = err?.message || String(err);
        worker = msg.includes('TrustedScriptURL')
          ? { skipped: 'Trusted Types policy on target origin' }
          : { error: String(err) };
      }

      const isCreepJs = window.location.href.toLowerCase().includes('creepjs');
      const creepModals = isCreepJs
        ? Array.from(document.querySelectorAll('.modal-content > div'))
            .map((el) =>
              el.innerHTML
                .replace(/<br\s*\/?>/gi, '\n')
                .replace(/<[^>]+>/g, '')
                .replace(/\n{2,}/g, '\n')
                .trim(),
            )
            .filter((t) => /^(Like Headless|Headless|Stealth|Lies)/i.test(t))
        : [];
      return {
        url: window.location.href,
        title: document.title,
        webdriver: navigator.webdriver,
        userAgent: navigator.userAgent,
        userAgentData: uaData,
        languages: navigator.languages,
        platform: navigator.platform,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        hardwareConcurrency: navigator.hardwareConcurrency,
        deviceMemory: navigator.deviceMemory ?? null,
        pluginsLength: navigator.plugins.length,
        webgl,
        worker,
        checks,
        creepModals,
        bodyPreview: document.body
          ? isCreepJs
            ? document.body.innerText.trim().slice(0, 16000)
            : document.body.innerText.replace(/\s+/g, ' ').trim().slice(0, 1600)
          : '',
      };
    });

    console.log('=== Session Profile ===');
    console.log('Target URL:', opts.targetUrl);
    console.log('Channel:', profile.channel);
    console.log('OS Profile:', profile.osProfile);
    console.log('Storage:', profile.persistent ? `persistent (${profile.userDataDir})` : 'ephemeral');
    console.log('Proxy:', profile.proxy ? profile.proxy.server : 'none (direct)');
    console.log('Geo:', `${profile.geo.country} | ${profile.geo.locale} | ${profile.geo.timezoneId}`);
    console.log('Behavior layer:', opts.behavior ? 'enabled' : 'disabled');

    console.log('\n=== Direct Runtime Checks ===');
    console.log('Title:', diagnostics.title);
    console.log('navigator.webdriver:', diagnostics.webdriver);
    console.log('userAgent:', diagnostics.userAgent);
    console.log('userAgentData:', JSON.stringify(diagnostics.userAgentData));
    console.log('languages:', diagnostics.languages);
    console.log('platform:', diagnostics.platform);
    console.log('timezone:', diagnostics.timezone);
    console.log('hardwareConcurrency:', diagnostics.hardwareConcurrency);
    console.log('deviceMemory:', diagnostics.deviceMemory);
    console.log('plugins.length:', diagnostics.pluginsLength);
    console.log('WebGL:', diagnostics.webgl);
    console.log('Worker:', JSON.stringify(diagnostics.worker));

    if (pixelscanApi.length > 0) {
      console.log('\n=== Pixelscan API Checks ===');
      for (const item of pixelscanApi) {
        console.log(`${item.endpoint}: ${item.body}`);
      }
    }

    if (diagnostics.creepModals?.length > 0) {
      console.log('\n=== CreepJS Flag Details ===');
      for (const block of diagnostics.creepModals) {
        console.log(block);
        console.log('---');
      }
    }

    if (diagnostics.checks.length > 0) {
      console.log('\n=== Table Results ===');
      for (const item of diagnostics.checks) {
        console.log(`[${item.status.toUpperCase()}] ${item.name}: ${item.value}`);
      }
    } else if (diagnostics.bodyPreview) {
      console.log('\n=== Page Text Preview ===');
      console.log(diagnostics.bodyPreview);
    }

    console.log(`\nScreenshot saved to: ${screenshotPath}`);
  } finally {
    await context.close().catch(() => {});
    if (browser && !profile.persistent) {
      await browser.close().catch(() => {});
    }
  }
}

runCheck().catch((err) => {
  console.error('Check failed:', err);
  process.exitCode = 1;
});
