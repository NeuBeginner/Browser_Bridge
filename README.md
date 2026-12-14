# Playwright QA Runner (`Browser_Bridge`)

Модуль автоматизированной проверки веб-приложений на базе `Playwright` (`playwright-extra` + `stealth`) с поддержкой резидентских/мобильных прокси, геопрофилей, защиты от утечек WebRTC, консистентного Windows-отпечатка и поведенческого слоя, а также с запуском в облаке `modal.com`.

## Локальный запуск

1. Установите зависимости и браузер Chromium:

```bash
npm install
npx playwright install chromium
```

2. Запустите проверку URL по умолчанию (`https://bot.sannysoft.com/`):

```bash
npm start
```

3. Запуск с произвольным URL, прокси и геопрофилем:

```bash
node src/index.mjs https://iphey.com/ --proxy-server http://user:pass@host:port --proxy-country DE
```

### Параметры CLI и переменные окружения

- `TARGET_URL` / `CHECK_URL` (или первый позиционный аргумент / `--target-url`) — целевой URL (по умолчанию `https://bot.sannysoft.com/`).
- `PROXY_SERVER` / `--proxy-server` — адрес прокси (`http://host:port`, `socks5://host:port` или `http://user:pass@host:port`).
- `PROXY_USERNAME` / `--proxy-username`, `PROXY_PASSWORD` / `--proxy-password` — логин и пароль прокси (если не указаны в URL).
- `PROXY_COUNTRY` / `--proxy-country` — код страны прокси (`US`, `GB`, `DE`, `FR`, `NL`, `ES`, `IT`, `PL`, `CA`, `AU`, `JP`, `SG`, `BR`, `TR`, `UA`, `RU`) для автоматического подбора `locale`, `Accept-Language` и `timezoneId`.
- `TIMEZONE_ID` / `--timezone-id` — явное переопределение часового пояса (например, `Europe/Berlin`).
- `LOCALE` / `--locale` — явное переопределение локали (например, `de-DE`).
- `ENABLE_BEHAVIOR=false` / `--no-behavior` — отключение поведенческого слоя (плавные движения мыши, случайные задержки, скролл).
- `HEADLESS=false` / `--headless false` — запуск с видимым окном браузера.
- `USER_DATA_DIR` / `--user-data-dir` (или `PROFILE_NAME` / `--profile <name>`) — путь к постоянному профилю Chromium (`launchPersistentContext`) для сохранения cookies и сессии Google.
- `--interactive` / `--login` — открывает видимое окно и ждёт нажатия `Enter` в терминале перед сохранением профиля и закрытием браузера.

Скриншот сохраняется в `screenshots/<hostname>.png`.

## Запуск на Modal (`modal.com`)

Убедитесь, что у вас установлен и авторизован `modal` (`pip install modal && modal setup`).

### 1. Прокси через `modal.Secret` (без передачи учётных данных в CLI)

В `modal_app.py` по умолчанию подключён секрет `browser-proxy` (можно переопределить через `MODAL_PROXY_SECRET=<name>` или отключить через `MODAL_PROXY_SECRET=none`).

1. Создайте секрет в Modal вручную:

```bash
modal secret create browser-proxy --force PROXY_SERVER=http://host:port PROXY_USERNAME=user PROXY_PASSWORD=pass PROXY_COUNTRY=DE
```

Или запустите локальный прокси-мост с автогенерацией нового пароля и синхронизацией в `modal.Secret`:

```bash
node src/local_proxy.mjs --ngrok --ngrok-token YOUR_TOKEN --sync-modal --proxy-country SI
```

2. Запустите проверку на Modal без секретов в аргументах CLI:

```bash
modal run modal_app.py --target-url https://gemini.google.com/
```

### 2. Постоянный профиль браузера через `modal.Volume`

В `modal_app.py` по умолчанию монтируется `modal.Volume` с именем `browser-bridge-profile` в `/data/profile` (переопределяется через `MODAL_PROFILE_VOLUME=<name>` или отключается через `MODAL_PROFILE_VOLUME=none`), а после закрытия браузера вызывается `volume.commit()`.

Первичную авторизацию в Google надёжнее пройти один раз локально, а затем загрузить прогретый профиль в Volume:

1. Локально откройте интерактивную сессию и войдите в аккаунт:

```bash
node src/index.mjs https://gemini.google.com/ --profile default --login
```

2. Загрузите локальный профиль в Modal Volume (профиль не должен быть открыт в браузере):

```bash
modal volume put browser-bridge-profile ./profiles/default /default --force
```

3. Дальнейшие запуски в Modal подхватят сохранённую сессию из `/data/profile/default` (или укажите другой профиль через `--profile-name <name>`, либо разовый запуск без сохранения через `--ephemeral`):

```bash
modal run modal_app.py --target-url https://gemini.google.com/ --profile-name default
```
