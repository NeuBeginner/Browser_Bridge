import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'patchright';

const require = createRequire(import.meta.url);

const COUNTRY_PROFILES = {
  US: { locale: 'en-US', languages: ['en-US', 'en'], timezoneId: 'America/New_York' },
  GB: { locale: 'en-GB', languages: ['en-GB', 'en'], timezoneId: 'Europe/London' },
  UK: { locale: 'en-GB', languages: ['en-GB', 'en'], timezoneId: 'Europe/London' },
  DE: { locale: 'de-DE', languages: ['de-DE', 'de', 'en-US', 'en'], timezoneId: 'Europe/Berlin' },
  FR: { locale: 'fr-FR', languages: ['fr-FR', 'fr', 'en-US', 'en'], timezoneId: 'Europe/Paris' },
  NL: { locale: 'nl-NL', languages: ['nl-NL', 'nl', 'en-US', 'en'], timezoneId: 'Europe/Amsterdam' },
  ES: { locale: 'es-ES', languages: ['es-ES', 'es', 'en-US', 'en'], timezoneId: 'Europe/Madrid' },
  IT: { locale: 'it-IT', languages: ['it-IT', 'it', 'en-US', 'en'], timezoneId: 'Europe/Rome' },
  PL: { locale: 'pl-PL', languages: ['pl-PL', 'pl', 'en-US', 'en'], timezoneId: 'Europe/Warsaw' },
  CA: { locale: 'en-CA', languages: ['en-CA', 'en', 'fr-CA'], timezoneId: 'America/Toronto' },
  AU: { locale: 'en-AU', languages: ['en-AU', 'en'], timezoneId: 'Australia/Sydney' },
  JP: { locale: 'ja-JP', languages: ['ja-JP', 'ja', 'en-US', 'en'], timezoneId: 'Asia/Tokyo' },
  SG: { locale: 'en-SG', languages: ['en-SG', 'en'], timezoneId: 'Asia/Singapore' },
  BR: { locale: 'pt-BR', languages: ['pt-BR', 'pt', 'en-US', 'en'], timezoneId: 'America/Sao_Paulo' },
  TR: { locale: 'tr-TR', languages: ['tr-TR', 'tr', 'en-US', 'en'], timezoneId: 'Europe/Istanbul' },
  SI: { locale: 'sl-SI', languages: ['sl-SI', 'sl', 'en-US', 'en'], timezoneId: 'Europe/Ljubljana' },
  UA: { locale: 'uk-UA', languages: ['uk-UA', 'uk', 'en-US', 'en'], timezoneId: 'Europe/Kyiv' },
  RU: { locale: 'ru-RU', languages: ['ru-RU', 'ru', 'en-US', 'en'], timezoneId: 'Europe/Moscow' },
};

const DEFAULT_WEBGL = {
  windows: {
    vendor: 'Google Inc. (Intel)',
    renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E92) Direct3D11 vs_5_0 ps_5_0, D3D11)',
  },
  linux: {
    vendor: 'Google Inc. (Intel)',
    renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)',
  },
};

function resolveBundledChromiumVersion() {
  try {
    const pkgPath = require.resolve('patchright-core/package.json');
    const browsersPath = path.join(path.dirname(pkgPath), 'browsers.json');
    const data = JSON.parse(fs.readFileSync(browsersPath, 'utf8'));
    const entry = data.browsers?.find((b) => b.name === 'chromium');
    if (entry?.browserVersion) return entry.browserVersion;
  } catch {
    // Fallback below if package layout differs.
  }
  return '160.0.8195.19';
}

/**
 * Resolves locale, Accept-Language list, and timezoneId from country code and/or explicit overrides.
 */
export function resolveGeoProfile({ country, locale, timezoneId } = {}) {
  const code = country ? String(country).trim().toUpperCase() : '';
  const base = COUNTRY_PROFILES[code] ?? COUNTRY_PROFILES.US;

  const finalLocale = locale || base.locale;
  const finalTimezone = timezoneId || base.timezoneId;

  let languages = base.languages;
  if (locale && locale !== base.locale) {
    const shortLang = locale.split('-')[0];
    languages = Array.from(new Set([locale, shortLang, 'en-US', 'en']));
  }

  return {
    country: code || 'US',
    locale: finalLocale,
    languages,
    timezoneId: finalTimezone,
  };
}

/**
 * Parses PROXY_SERVER (optionally with embedded user:pass) and separate credentials into Playwright proxy config.
 */
export function parseProxyConfig({ server, username, password } = {}) {
  if (!server || !String(server).trim()) {
    return null;
  }

  const raw = String(server).trim();
  const withScheme = /^[a-z0-9+.-]+:\/\//i.test(raw) ? raw : `http://${raw}`;
  const url = new URL(withScheme);

  const resolvedUser = username || decodeURIComponent(url.username || '');
  const resolvedPass = password || decodeURIComponent(url.password || '');

  url.username = '';
  url.password = '';

  const proxy = { server: url.origin };
  if (resolvedUser) {
    proxy.username = resolvedUser;
    proxy.password = resolvedPass;
  }
  return proxy;
}

function buildFingerprintMeta({ chromeVersion, channel, isLinuxProfile, userAgentOverride, browser }) {
  const fullVersion =
    chromeVersion ||
    process.env.CHROME_VERSION ||
    browser?.version() ||
    (!channel || channel === 'chromium' ? resolveBundledChromiumVersion() : '') ||
    '160.0.8195.19';
  const majorVersion = fullVersion.split('.')[0] || '160';

  const userAgent =
    userAgentOverride ??
    (isLinuxProfile
      ? `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`
      : `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`);

  const navigatorPlatform = isLinuxProfile ? 'Linux x86_64' : 'Win32';

  const userAgentMetadata = {
    brands: [
      { brand: 'Google Chrome', version: majorVersion },
      { brand: 'Chromium', version: majorVersion },
      { brand: 'Not?A_Brand', version: '99' },
    ],
    fullVersionList: [
      { brand: 'Google Chrome', version: fullVersion },
      { brand: 'Chromium', version: fullVersion },
      { brand: 'Not?A_Brand', version: '99.0.0.0' },
    ],
    fullVersion,
    platform: isLinuxProfile ? 'Linux' : 'Windows',
    platformVersion: isLinuxProfile ? '6.8.0' : '15.0.0',
    architecture: 'x86',
    model: '',
    mobile: false,
    bitness: '64',
    wow64: false,
  };

  return { fullVersion, majorVersion, userAgent, navigatorPlatform, userAgentMetadata };
}

function cleanStaleProfileLocks(userDataDir) {
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try {
      fs.rmSync(path.join(userDataDir, name), { force: true });
    } catch {
      // Ignore missing or unremovable lock entries.
    }
  }
}

/**
 * Configures and launches Chromium via Patchright (no Runtime.enable CDP leak),
 * with proxy, WebRTC leak protection, optional persistent profile, and consistent fingerprint.
 */
export async function launchStealthBrowser(options = {}) {
  const proxy = parseProxyConfig({
    server: options.proxyServer,
    username: options.proxyUsername,
    password: options.proxyPassword,
  });

  const geo = resolveGeoProfile({
    country: options.proxyCountry,
    locale: options.locale,
    timezoneId: options.timezoneId,
  });

  const channel = options.channel ?? process.env.BROWSER_CHANNEL ?? 'chromium';
  const acceptLanguageList = geo.languages.join(',');

  const rawOsProfile = String(options.osProfile || process.env.OS_PROFILE || 'auto').toLowerCase();
  const osProfile =
    rawOsProfile === 'auto'
      ? process.platform === 'linux'
        ? 'linux'
        : 'windows'
      : rawOsProfile;
  const isLinuxProfile = osProfile === 'linux';

  const preMeta = buildFingerprintMeta({
    chromeVersion: options.chromeVersion,
    channel,
    isLinuxProfile,
    userAgentOverride: options.userAgent,
  });

  const launchArgs = [
    '--disable-blink-features=AutomationControlled',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    // Prevent WebRTC local/public IP leaks outside the proxy tunnel.
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--enforce-webrtc-ip-permission-check',
    `--lang=${geo.locale}`,
    `--accept-lang=${acceptLanguageList}`,
    ...(preMeta.userAgent ? [`--user-agent=${preMeta.userAgent}`] : []),
    ...(options.args ?? []),
  ];

  const viewport = options.viewport ?? { width: 1366, height: 768 };
  const rawUserDataDir = options.userDataDir ?? process.env.USER_DATA_DIR ?? '';
  const resolvedUserDataDir = rawUserDataDir ? path.resolve(String(rawUserDataDir).trim()) : '';

  let browser = null;
  let context = null;
  let meta = preMeta;

  if (resolvedUserDataDir) {
    fs.mkdirSync(resolvedUserDataDir, { recursive: true });
    if (options.cleanProfileLocks ?? process.env.CLEAN_PROFILE_LOCKS === 'true') {
      cleanStaleProfileLocks(resolvedUserDataDir);
    }

    context = await chromium.launchPersistentContext(resolvedUserDataDir, {
      headless: options.headless ?? true,
      ...(channel ? { channel } : {}),
      args: launchArgs,
      ...(proxy ? { proxy } : {}),
      viewport,
      userAgent: preMeta.userAgent,
      locale: geo.locale,
      timezoneId: geo.timezoneId,
      deviceScaleFactor: 1,
      hasTouch: false,
      isMobile: false,
    });
    browser = context.browser();
    if (browser) {
      meta = buildFingerprintMeta({
        chromeVersion: options.chromeVersion,
        channel,
        isLinuxProfile,
        userAgentOverride: options.userAgent,
        browser,
      });
    }
  } else {
    browser = await chromium.launch({
      headless: options.headless ?? true,
      ...(channel ? { channel } : {}),
      args: launchArgs,
      ...(proxy ? { proxy } : {}),
    });

    meta = buildFingerprintMeta({
      chromeVersion: options.chromeVersion,
      channel,
      isLinuxProfile,
      userAgentOverride: options.userAgent,
      browser,
    });

    context = await browser.newContext({
      viewport,
      userAgent: meta.userAgent,
      locale: geo.locale,
      timezoneId: geo.timezoneId,
      deviceScaleFactor: 1,
      hasTouch: false,
      isMobile: false,
    });
  }

  const { userAgent, navigatorPlatform, userAgentMetadata } = meta;

  const defaultWebgl = isLinuxProfile ? DEFAULT_WEBGL.linux : DEFAULT_WEBGL.windows;
  const webglVendor = options.webglVendor ?? defaultWebgl.vendor;
  const webglRenderer = options.webglRenderer ?? defaultWebgl.renderer;

  // Shared init function executed both in Window/iframe contexts (via addInitScript)
  // and in Worker/ServiceWorker contexts (via CDP Runtime.evaluate before execution resumes).
  const applyEnvMasking = ({
    navigatorPlatform,
    webglVendor,
    webglRenderer,
    languages,
    userAgent,
    userAgentMetadata,
  }) => {
    const origToString = Function.prototype.toString;
    const maskedFns = new WeakMap();
    const fnSources = new Map();

    const registerMask = (fn, nativeStr) => {
      maskedFns.set(fn, nativeStr);
      fnSources.set(origToString.call(fn), { name: fn.name, nativeStr });
    };

    // Non-constructible method shorthand avoids `'prototype' in fn` and cross-realm leaks.
    const fakeToString = ({
      toString() {
        if (this === fakeToString) return 'function toString() { [native code] }';
        if (maskedFns.has(this)) return maskedFns.get(this);
        const res = origToString.call(this);
        if (typeof this === 'function') {
          const hit = fnSources.get(res);
          if (hit && this.name === hit.name) return hit.nativeStr;
        }
        return res;
      },
    }).toString;

    registerMask(fakeToString, 'function toString() { [native code] }');
    Object.defineProperty(Function.prototype, 'toString', {
      value: fakeToString,
      writable: true,
      configurable: true,
    });

    const patchWebGL = (Ctx) => {
      if (!Ctx || !Ctx.prototype || !Ctx.prototype.getParameter) return;
      const originalGetParameter = Ctx.prototype.getParameter;
      const wrappedGetParameter = ({
        getParameter(param) {
          if (param === 0x9245) return webglVendor;
          if (param === 0x9246) return webglRenderer;
          return originalGetParameter.call(this, param);
        },
      }).getParameter;
      registerMask(wrappedGetParameter, 'function getParameter() { [native code] }');
      Object.defineProperty(Ctx.prototype, 'getParameter', {
        value: wrappedGetParameter,
        writable: true,
        configurable: true,
      });
    };

    patchWebGL(typeof WebGLRenderingContext !== 'undefined' ? WebGLRenderingContext : null);
    patchWebGL(typeof WebGL2RenderingContext !== 'undefined' ? WebGL2RenderingContext : null);

    // Report a realistic desktop taskbar inset in Window contexts (`availHeight < height`).
    if (typeof Screen !== 'undefined' && Screen.prototype) {
      const desc = Object.getOwnPropertyDescriptor(Screen.prototype, 'availHeight');
      if (desc && desc.get) {
        const origAvail = desc.get;
        const wrappedAvail = Object.getOwnPropertyDescriptor(
          {
            get availHeight() {
              const val = origAvail.call(this);
              return val > 40 ? val - 40 : val;
            },
          },
          'availHeight',
        ).get;
        registerMask(wrappedAvail, 'function get availHeight() { [native code] }');
        Object.defineProperty(Screen.prototype, 'availHeight', {
          get: wrappedAvail,
          enumerable: desc.enumerable,
          configurable: desc.configurable,
        });
      }
    }

    // Align Worker / ServiceWorker navigator fields only when Chromium leaves them mismatched.
    if (typeof WorkerNavigator !== 'undefined' && WorkerNavigator.prototype) {
      const defineWorkerGetter = (prop, getter) => {
        const desc = Object.getOwnPropertyDescriptor(WorkerNavigator.prototype, prop);
        if (!desc || !desc.get || !desc.configurable) return;
        registerMask(getter, `function get ${prop}() { [native code] }`);
        Object.defineProperty(WorkerNavigator.prototype, prop, {
          get: getter,
          enumerable: desc.enumerable,
          configurable: true,
        });
      };

      if (navigator.userAgent !== userAgent) {
        defineWorkerGetter(
          'userAgent',
          Object.getOwnPropertyDescriptor(
            {
              get userAgent() {
                if (!(this instanceof WorkerNavigator)) throw new TypeError('Illegal invocation');
                return userAgent;
              },
            },
            'userAgent',
          ).get,
        );
      }

      if (navigator.platform !== navigatorPlatform) {
        defineWorkerGetter(
          'platform',
          Object.getOwnPropertyDescriptor(
            {
              get platform() {
                if (!(this instanceof WorkerNavigator)) throw new TypeError('Illegal invocation');
                return navigatorPlatform;
              },
            },
            'platform',
          ).get,
        );
      }

      // Always align languages/userAgentData in Worker contexts so context-level overrides
      // (which lack full accept-language lists and userAgentMetadata) cannot clobber them.
      if (Array.isArray(languages) && languages.length > 0) {
        const frozenLangs = Object.freeze([...languages]);
        defineWorkerGetter(
          'languages',
          Object.getOwnPropertyDescriptor(
            {
              get languages() {
                if (!(this instanceof WorkerNavigator)) throw new TypeError('Illegal invocation');
                return frozenLangs;
              },
            },
            'languages',
          ).get,
        );
      }

      if (navigator.userAgentData && userAgentMetadata) {
        const uaData = {
          brands: userAgentMetadata.brands,
          mobile: userAgentMetadata.mobile,
          platform: userAgentMetadata.platform,
          getHighEntropyValues: async (hints) => {
            const res = {
              brands: userAgentMetadata.brands,
              mobile: userAgentMetadata.mobile,
              platform: userAgentMetadata.platform,
            };
            if (Array.isArray(hints)) {
              if (hints.includes('platformVersion')) res.platformVersion = userAgentMetadata.platformVersion;
              if (hints.includes('architecture')) res.architecture = userAgentMetadata.architecture;
              if (hints.includes('bitness')) res.bitness = userAgentMetadata.bitness;
              if (hints.includes('model')) res.model = userAgentMetadata.model;
              if (hints.includes('uaFullVersion')) res.uaFullVersion = userAgentMetadata.fullVersion;
              if (hints.includes('fullVersionList')) res.fullVersionList = userAgentMetadata.fullVersionList;
              if (hints.includes('wow64')) res.wow64 = userAgentMetadata.wow64;
            }
            return res;
          },
          toJSON() {
            return {
              brands: userAgentMetadata.brands,
              mobile: userAgentMetadata.mobile,
              platform: userAgentMetadata.platform,
            };
          },
        };
        Object.defineProperty(uaData, Symbol.toStringTag, { value: 'NavigatorUAData' });
        defineWorkerGetter(
          'userAgentData',
          Object.getOwnPropertyDescriptor(
            {
              get userAgentData() {
                if (!(this instanceof WorkerNavigator)) throw new TypeError('Illegal invocation');
                return uaData;
              },
            },
            'userAgentData',
          ).get,
        );
      }
    }
  };

  const maskPayload = {
    navigatorPlatform,
    webglVendor,
    webglRenderer,
    languages: geo.languages,
    userAgent,
    userAgentMetadata,
  };
  const workerPatchExpr = `(${applyEnvMasking.toString()})(${JSON.stringify(maskPayload)})`;

  await context.addInitScript(applyEnvMasking, maskPayload);

  // Store the in-flight promise so context.on('page') and newPage() both wait until
  // CDP UA overrides and Worker/ServiceWorker auto-attach complete before first navigation.
  const cdpPromises = new WeakMap();
  const applyCdpOverrides = (page) => {
    let promise = cdpPromises.get(page);
    if (!promise) {
      promise = (async () => {
        const cdp = await context.newCDPSession(page);
        await cdp.send('Network.setUserAgentOverride', {
          userAgent,
          acceptLanguage: acceptLanguageList,
          platform: navigatorPlatform,
          userAgentMetadata,
        });
        await cdp.send('Emulation.setHardwareConcurrencyOverride', {
          hardwareConcurrency: options.hardwareConcurrency ?? 8,
        });

        let msgId = 1;
        const pending = new Map();
        cdp.on('Target.receivedMessageFromTarget', ({ message }) => {
          try {
            const parsed = JSON.parse(message);
            if (parsed.id && pending.has(parsed.id)) {
              pending.get(parsed.id)(parsed);
              pending.delete(parsed.id);
            }
          } catch {
            // Ignore malformed target messages.
          }
        });

        const sendToTarget = (sessionId, method, params = {}) =>
          new Promise((resolve) => {
            const id = msgId++;
            const timer = setTimeout(() => {
              pending.delete(id);
              resolve({ timeout: true });
            }, 3000);
            pending.set(id, (resp) => {
              clearTimeout(timer);
              resolve(resp);
            });
            cdp
              .send('Target.sendMessageToTarget', {
                sessionId,
                message: JSON.stringify({ id, method, params }),
              })
              .catch((err) => {
                clearTimeout(timer);
                pending.delete(id);
                resolve({ error: String(err) });
              });
          });

        cdp.on('Target.attachedToTarget', async ({ sessionId, targetInfo }) => {
          try {
            if (
              targetInfo.type === 'worker' ||
              targetInfo.type === 'service_worker' ||
              targetInfo.type === 'shared_worker'
            ) {
              // Pipeline Runtime.evaluate first alongside Network.setUserAgentOverride so
              // WorkerNavigator overrides land before any sibling session resumes the worker.
              await Promise.all([
                sendToTarget(sessionId, 'Runtime.evaluate', {
                  expression: workerPatchExpr,
                }),
                sendToTarget(sessionId, 'Network.setUserAgentOverride', {
                  userAgent,
                  acceptLanguage: acceptLanguageList,
                  platform: navigatorPlatform,
                  userAgentMetadata,
                }),
                sendToTarget(sessionId, 'Emulation.setHardwareConcurrencyOverride', {
                  hardwareConcurrency: options.hardwareConcurrency ?? 8,
                }),
              ]);
            }
          } finally {
            await sendToTarget(sessionId, 'Runtime.runIfWaitingForDebugger', {});
          }
        });

        await cdp
          .send('Target.setAutoAttach', {
            autoAttach: true,
            waitForDebuggerOnStart: true,
            flatten: false,
          })
          .catch(() => {});
      })();
      cdpPromises.set(page, promise);
    }
    return promise;
  };

  await Promise.all(context.pages().map((page) => applyCdpOverrides(page).catch(() => {})));

  const origNewPage = context.newPage.bind(context);
  context.newPage = async (...args) => {
    const page = await origNewPage(...args);
    await applyCdpOverrides(page);
    return page;
  };
  context.on('page', (page) => {
    applyCdpOverrides(page).catch(() => {});
  });

  return {
    browser,
    context,
    profile: {
      channel: channel || 'default',
      osProfile,
      geo,
      proxy: proxy ? { server: proxy.server, authenticated: Boolean(proxy.username) } : null,
      persistent: Boolean(resolvedUserDataDir),
      userDataDir: resolvedUserDataDir || null,
      userAgent,
      webgl: { vendor: webglVendor, renderer: webglRenderer },
    },
  };
}
