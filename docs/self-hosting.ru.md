# Установка и обслуживание MayPlane

[English](self-hosting.md) · Русский

Панель для одного владельца. Доступ к панели позволяет управлять подключёнными машинами и разрешениями агентов, поэтому устанавливайте её на доверенный хост с постоянным диском.

## Быстрая установка

Поддерживаются Ubuntu/Debian с systemd, amd64/arm64. Нужен доступ sudo. Node.js 24 и Caddy установщик скачивает из официальных релизов с проверкой контрольных сумм: SHA-256 для Node и SHA-512 для Caddy. Системный Node и существующий веб-сервер не заменяются. По умолчанию служба работает от `mayplane`. Caddy работает от `mayplane-proxy`, а сборка выполняется от отдельного непривилегированного пользователя.

```sh
( installer=$(mktemp) && trap 'rm -f -- "$installer"' EXIT && curl -fsSL https://raw.githubusercontent.com/develop-mdv/MayPlane/main/scripts/install.sh -o "$installer" && sudo bash "$installer" )
```

Команда устанавливает [последний стабильный релиз](https://github.com/develop-mdv/MayPlane/releases/latest).

### Выбор версии

Добавьте флаг после `sudo bash "$installer"` перед закрывающей скобкой в команде выше.

| Флаг | Что установится |
| --- | --- |
| Без флага или `--version latest` | Последний стабильный релиз GitHub |
| `--version v0.3.0` | Точный тег, в этом примере `v0.3.0` |
| `--version main` | Последний коммит ветки разработки |

```sh
( installer=$(mktemp) && trap 'rm -f -- "$installer"' EXIT && curl -fsSL https://raw.githubusercontent.com/develop-mdv/MayPlane/main/scripts/install.sh -o "$installer" && sudo bash "$installer" --version v0.3.0 )
```

### Режим доступа

Если установщик уже скачан, его можно запустить с параметрами режима доступа.

Режим можно передать сразу:

```sh
# Без открытия сети
sudo bash scripts/install.sh --mode local

# Доверенный HTTPS по публичному IP
sudo bash scripts/install.sh --mode ip --address YOUR_PUBLIC_IP

# HTTPS по домену с уже настроенными A/AAAA
sudo bash scripts/install.sh --mode domain --address panel.example.com --email admin@example.com
```

В интерактивном режиме выберите **2 · Публичный IP + HTTPS**. Если установщик определит публичный адрес через ipify, он покажет его в квадратных скобках. Нажмите **Enter**, чтобы использовать этот IP, или введите другой. Команда `--mode ip` без `--address` в запуске без терминала использует определённый адрес автоматически. Если определить адрес не удалось, передайте его явно через `--address`.

`--username owner` задаёт начальный логин. Пароль генерируется криптографически случайно и показывается один раз в терминале, в том числе при ошибке после создания пользователя. Сохраните его в менеджере паролей. Повторная установка сохраняет существующие credentials и ключ базы. Пароли не передаются аргументами команды и не записываются в конфигурацию открытым текстом.

План без sudo и записи на диск можно посмотреть командой `bash scripts/install.sh --mode domain --address panel.example.com --plan`. `--print-caddy` показывает только будущий Caddyfile. Передайте IP явно, чтобы посмотреть план без сетевого запроса. Полная проверка DNS и доступности адреса выполняется при установке.

## Три режима доступа и сертификаты

| Режим | Адрес | Что открывается |
| --- | --- | --- |
| local | `http://127.0.0.1:8788` | Только loopback. Без выпуска сертификата и входящих сетевых портов |
| ip | `https://YOUR_PUBLIC_IP` | Caddy на TCP 80/443, доверенный сертификат Let's Encrypt для IP |
| domain | `https://panel.example.com` | Caddy на TCP 80/443, автоматический сертификат домена |

Для IP нужен глобально маршрутизируемый IPv4/IPv6, не частный адрес LAN/CGNAT. За NAT перенаправьте TCP 80/443 на этот хост. Для домена все A/AAAA должны указывать на доступный хост панели; ошибочная AAAA может сорвать выпуск даже при рабочей A. Откройте 80/443 также в firewall провайдера/security group. Если UFW уже активен, установщик добавляет эти TCP-порты; он не включает firewall и не меняет правила SSH. Не публикуйте 8788/8789: приложение всегда слушает loopback.

Установщик проверяет занятость портов и не останавливает чужие веб-серверы. Если 80/443 уже заняты, используйте local и свой HTTPS-прокси либо выделите отдельный хост. Публичный HTTP-вход без TLS не поддерживается.

Caddy автоматически получает и продлевает сертификаты, сохраняет ACME-аккаунт и ключи в `/var/lib/mayplane-proxy`. Для IP используется профиль Let's Encrypt `shortlived` (сертификат примерно на 160 часов) и Caddy 2.11.8; служба постоянно следит за обновлением. Отдельный cron или ручной certbot не требуется. Порт 80 и исходящий HTTPS должны оставаться доступными после установки. Не удаляйте хранилище Caddy при обновлениях и резервном копировании.

Установка ждёт успешного `/healthz` через HTTPS с обычной проверкой цепочки и имени сертификата. При ошибке DNS, недоступности ACME или занятых портах сообщает об ошибке и сохраняет данные; HTTP-обход и `--insecure` не включаются. При неудачном обновлении ранее работающей установки скрипт пытается вернуть старую версию и конфигурацию. База автоматически назад не откатывается.

В **Настройки → Доступ к панели** видны состояние сертификата, издатель, дата окончания и управление продлением. Состояние проверяется каждую минуту при открытых настройках; недоступность или близкое окончание показываются явно. Это проверка текущего сертификата, а не обещание будущего успешного ACME-запроса: контролируйте доступность машины и журнал Caddy.

## Постоянные маршруты сервисов

В режимах `ip` и `domain` Caddy подключает `/etc/mayplane/routes.d/*.caddy` перед обработчиком панели. Каталог может быть пустым. Для каждого сервиса используйте отдельный файл с обработчиком `handle` или `handle_path` и его префиксом. Задайте точный путь и вложенные пути, если нужны оба.

Например, в `/etc/mayplane/routes.d/status.caddy` разместите маршрут к сервису, который отвечает на `127.0.0.1:9001` и ожидает URL без префикса `/status-service`.

```caddyfile
handle_path /status-service/* {
    reverse_proxy 127.0.0.1:9001
}
```

Файл должен быть доступен для чтения пользователю `mayplane-proxy`. Для применения маршрутов без обновления панели выполните:

```sh
sudo bash /opt/mayplane/panel/current/scripts/install.sh --apply-proxy
```

Установщик проверяет общую конфигурацию с импортами от имени `mayplane-proxy`. Если проверка не проходит, он выводит диагностику Caddy и имя проблемного файла, когда ошибка относится к отдельному файлу. Действующий прокси продолжает работать, включая перезапуск с последней проверенной конфигурацией `/etc/mayplane/caddy.json`. При успешном применении Caddy перезапускается только при изменении его конфигурации или службы. Редактируйте файлы в `routes.d`. Установщик генерирует `Caddyfile` и проверенный снимок автоматически.

При переносе прежнего маршрута Local AI установщик копирует его в `routes.d/local-ai.caddy`, проверяет доступность `/local-ai/admin` и ответ `401` на `/local-ai/v1/models` без ключа. После проверки старый механизм запуска удаляется. Правила путей, ограничение тела запроса и авторизация провайдера сохраняются.

## Вход и восстановление

В настройках можно поменять логин и пароль, подтвердив текущий пароль. Новый пароль — минимум 15 символов. Другие входы и открытые SSH-консоли завершаются; история и аккаунты агентов сохраняются. Выход отзывает только текущую сессию. Активные ходы агентов продолжают работу.

Сессия действует 12 часов; cookie HttpOnly/SameSite=Strict, на HTTPS также Secure. Попытки входа ограничены. Регистрации, ролей и общих командных пространств пока нет. Аккаунты агентов в настройках — отдельная сущность от логина владельца панели.

Восстановление на установленном сервере:

```sh
cd /opt/mayplane/panel/current
sudo -u mayplane env MAYPLANE_ENV_FILE=/etc/mayplane/mayplane.env /opt/mayplane/panel/node/bin/node runner/setup.mjs --reset
```

Команда покажет новый случайный пароль. Все прежние сессии станут недействительны; перезапуск не нужен. Локально: `npm run auth:reset`. Для явно заданного пароля используйте `runner/setup.mjs --reset --password-stdin`, подавая секрет из защищённого источника, без его записи в shell history.

## Данные, проекты и резервные копии

| Путь | Содержимое |
| --- | --- |
| `/opt/mayplane/panel/current` | Ссылка на текущий release, файлы принадлежат root |
| `/opt/mayplane/panel/node` | Частный Node.js 24 для панели |
| `/etc/mayplane/mayplane.env` | Ключ шифрования, origin и режим; root:mayplane, 0640 |
| `/var/lib/mayplane/mayplane.sqlite` | Машины, зашифрованные аккаунты и история, хеш владельца и сессии. После смены пользователя службы база хранится в `/var/lib/mayplane-state/mayplane.sqlite` |
| `/var/lib/mayplane/.mayplane` | Профили агентов хоста панели |
| `/var/lib/mayplane/projects` | Рабочие папки на хосте панели |
| `/var/lib/mayplane/backups` | Согласованные SQLite-копии перед обновлением |
| `/var/lib/mayplane-proxy` | Хранилище сертификатов и ACME Caddy |
| `/etc/mayplane/routes.d` | Постоянные маршруты сервисов |
| `/etc/mayplane/caddy.json` | Последняя проверенная конфигурация, с которой запускается прокси |
| `/var/backups/mayplane-proxy` | Закрытые копии маршрутов и конфигурации до применения обновления |
| `/etc/mayplane/host-ssh` | Настройки и ключи локального SSH-подключения панели |

**Храните базу вместе с прежним ключом шифрования. Потеря ключа необратима; смена пароля не восстанавливает его.** Перед обновлением установщик делает SQLite backup API-копию без несогласованного копирования живого WAL. Ключ к этой автоматической копии остаётся в существующей конфигурации; отдельно сохраните её вне сервера.

Полная офлайн-копия с минимальным простоем (root, каталог копии приватный):

```sh
sudo bash -c 'set -eu; umask 077; out=/root/mayplane-backup-$(date -u +%Y%m%dT%H%M%S).tar.gz; systemctl stop mayplane mayplane-proxy; trap "systemctl start mayplane; systemctl start mayplane-proxy || true" EXIT; paths=(/etc/mayplane /var/lib/mayplane /var/lib/mayplane-proxy); for path in /var/lib/mayplane-state /etc/systemd/system/mayplane.service.d /etc/systemd/system/mayplane-proxy.service.d; do [[ ! -d "$path" ]] || paths+=("$path"); done; tar -czf "$out" "${paths[@]}"; printf "%s\n" "$out"'
```

В local нет службы/каталога прокси: остановите только `mayplane`, копируйте `/etc/mayplane` и `/var/lib/mayplane`, затем запустите `mayplane`. Архив содержит секреты — храните зашифрованно и с доступом только владельцу. Проверяйте восстановление на отдельной машине. Для восстановления остановите службы, верните каталоги с прежними владельцами и правами, затем запустите ту же или совместимую версию. Не смешивайте старую базу с новым ключом.

Для переноса локальной `.runner-data` остановите старую панель, сохраните базу/WAL и `.env.runner`, перенесите прежний ключ в `/etc/mayplane/mayplane.env` и данные в `/var/lib/mayplane`, назначьте владельца mayplane. Профили, рабочие папки и их абсолютные пути переносятся отдельно. Сделайте это **до** запуска установщика, чтобы он не создавал новую пустую базу. Не объединяйте две разные базы.

Хост панели видит собственные рабочие каталоги пользователя `mayplane`, а не домашние файлы root. systemd ограничивает запись каталогом данных и cache, скрывает пользовательские home. Для других рабочих каталогов настройте права и drop-in `ReadWritePaths=` через `systemctl edit mayplane`, затем перезапустите службу. Не давайте всей панели root-права ради доступа к одной папке. Домашние компьютеры подключаются исходящим коннектором WSS, публичный SSH для них не требуется.

На карточке **Хост панели** кнопка **Консоль хоста** открывает локальную оболочку в браузере от текущего пользователя службы. В режиме `mayplane` действуют ограничения службы systemd. После запуска службы от `root` локальная консоль также работает от `root`.

Установщик настраивает SSH-подключение **Хост панели - mayplane** и добавляет его в **Серверы** и **Настройки → Безопасность → Доступ к хосту панели**. Служба `mayplane-host-ssh` слушает только `127.0.0.1:8791` и принимает вход по отдельному ключу пользователя `mayplane`. Установщик сохраняет ключ в зашифрованном виде в базе и сверяет отпечаток с локальным ключом SSH-службы. Уже настроенное в панели подключение `mayplane` сохраняется при обновлении. Для диагностики используйте `sudo journalctl -u mayplane-host-ssh`.

В этом разделе можно подключить и `root` через обычную SSH-службу хоста. Укажите разрешённый для `root` ключ или пароль и сверьте отпечаток ключа хоста.

В этом же разделе можно нажать **Запустить службу от root**. MayPlane подтверждает, что root SSH-подключение ведёт на текущий хост, и планирует перезапуск. Служба и локальные агенты получают права root. Для работы с обычными правами выбирайте отдельную SSH-машину `mayplane`. Кнопка **Запустить службу от mayplane** возвращает исходного пользователя службы.

Смена пользователя сохраняет базу панели, логин и сообщения. Если Codex под `root` не находит историю старого локального чата, MayPlane восстанавливает её из профиля `mayplane` и продолжает тот же чат под `root`. CLI и авторизация берутся из текущего профиля. Если OpenCode был установлен только для `mayplane`, установите его для `root` через карточку **Хост панели → OpenCode → Установить**. Нативные сессии OpenCode и Claude хранятся отдельно для каждого пользователя ОС. Обновление через `--update` сохраняет выбранного пользователя службы.

Смена из консоли администратора работает через `sudo bash /opt/mayplane/panel/current/scripts/set-service-user.sh root` или `sudo bash /opt/mayplane/panel/current/scripts/set-service-user.sh mayplane`. Журнал переключения из панели доступен через `journalctl -u mayplane-service-user-change.service`.

## Обновления и диагностика

При запуске с `--update` установщик использует сохранённый выбор. Стабильная установка получает новые стабильные релизы, установка по тегу остаётся на нём, а `main` обновляется из ветки разработки. Старые установки без сохранённого выбора продолжают обновляться из `main`. Добавьте `--version latest`, чтобы перейти на стабильные релизы, или укажите нужный тег. Перед переходом на более раннюю версию проверьте совместимость базы.

```sh
( installer=$(mktemp) && trap 'rm -f -- "$installer"' EXIT && curl -fsSL https://raw.githubusercontent.com/develop-mdv/MayPlane/main/scripts/install.sh -o "$installer" && sudo bash "$installer" --update )
```

```sh
sudo systemctl status mayplane mayplane-proxy
sudo journalctl -u mayplane -u mayplane-proxy -n 100
sudo -u mayplane env MAYPLANE_ENV_FILE=/etc/mayplane/mayplane.env /opt/mayplane/panel/node/bin/node /opt/mayplane/panel/current/runner/doctor.mjs
```

Обновление сохраняет login/password, ключ базы и хранилище TLS, собирает отдельный release и переключает ссылку после сборки. Перед обновлением завершите активные ходы и консоли: перезапуск прерывает процессы агентов, самоповтора запросов нет. Коннекторы обновляйте из той же версии отдельно. Изменить режим можно повторным запуском с `--mode ... --address ...`; хранилище данных остаётся прежним.

## Запуск из репозитория

Установите **Node.js 24 LTS** и Git. Первые две строки скачивают релиз. Если клон уже есть, откройте его каталог и начните с `npm ci`.

```sh
git clone --branch v0.3.0 --depth 1 https://github.com/develop-mdv/MayPlane.git
cd MayPlane
npm ci --include=dev
npm run runner:setup
npm run build
npm start
```

Откройте [http://127.0.0.1:8788](http://127.0.0.1:8788) и войдите с данными, которые покажет команда настройки. Горячая перезагрузка описана в [руководстве для разработчиков](../CONTRIBUTING.md#development).

Чтобы подключить компьютер из той же локальной сети, откройте **Серверы → Подключить компьютер** и выберите IP хоста. При создании первой команды MayPlane открывает отдельный TLS-порт 8790 на этом адресе для установки коннекторов и WSS. Отключить локальный доступ можно в том же окне.

### Обновление из репозитория

Остановите панель и сделайте [резервную копию данных и конфигурации](#данные-проекты-и-резервные-копии). Затем в том же каталоге скачайте теги, переключитесь на нужную версию и соберите её. Пример для текущего релиза:

```sh
git fetch --tags origin
git switch --detach v0.3.0
npm ci --include=dev
npm run build
npm start
```

Если используете ветку `main`, вместо переключения на тег выполните в ней `git pull --ff-only`. Для запуска используйте прежние `.env.runner` и каталог данных.

## CI/CD через GitHub Actions

Автодеплой относится только к production-панели проекта `develop-mdv/MayPlane`. Обычная установка на своём сервере не включает его и сохраняет выбранный канал обновлений.

`Check MayPlane` запускает тесты, проверку типов, сборку и production smoke test на PR и при push. После push в `main` задание `Deploy MayPlane` обновляет уже установленную панель только после успешного `check` и только для актуального SHA ветки. Обновление перезапускает панель и прерывает активные ходы агентов и консоли.

### Настройки GitHub

1. Когда job `check` хотя бы раз успешно выполнится в GitHub, откройте **Settings → Rules → Rulesets**, создайте активное правило для ветки `main` и включите **Require status checks to pass**. Добавьте `check` с источником **GitHub Actions**. Включите **Require branches to be up to date before merging**, чтобы PR проверялся с актуальным `main`. [Правила защиты ветки](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#require-status-checks-to-pass-before-merging)
2. Если нужны прямые push, оставьте **Require a pull request before merging** выключенным и список **Bypass** пустым. Для прямого push сначала опубликуйте тот же коммит во временной или рабочей ветке, дождитесь зелёного `check`, затем отправьте SHA в `main` fast-forward. После этого проверки в `main` выполнятся снова. Если хотите проводить все изменения через PR, включите **Require a pull request before merging**. [Правила для pull request](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#require-a-pull-request-before-merging)
3. В **Settings → Environments** создайте `production`. В **Deployment branches and tags** разрешите только ветку `main`. Для автоматического запуска оставьте **Required reviewers** выключенным. Добавьте переменные и секреты в самом окружении. [Настройка окружения GitHub Actions](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)

В окружении `production` задайте переменную `MAYPLANE_DEPLOY_MODE`. Значение `pull` включает опрос с VPS, а `ssh` или отсутствие переменной оставляет деплой по SSH. Переменная `MAYPLANE_PUBLIC_URL` обязательна для `pull` и необязательна для `ssh`. Укажите публичный HTTPS-адрес панели без пути и завершающего слеша, например `https://panel.example.com`.

При заданном адресе GitHub Actions проверяет на `/healthz` совпадение запущенной версии с проверенным SHA, затем проверяет метаданные OAuth и защиту MCP. Логин панели, ключ базы и настройки TLS остаются на VPS. Если на сервере отсутствует база или учётная запись владельца, автообновление остановится.

### Режим pull без входящего SSH

Для VPS с установленной панелью нужны systemd, `/usr/bin/python3`, `curl` и исходящий доступ к GitHub по HTTPS. Из доверенной копии репозитория выполните команды ниже. Для обновления самой службы повторно запустите установочный скрипт из проверенной новой версии.

```sh
sudo bash ops/deploy/install-poller.sh
systemctl status mayplane-deploy-poll.timer
sudo journalctl -u mayplane-deploy-poll.service -n 80
```

Раз в две минуты таймер запускает службу, которая обращается к публичному API GitHub без токена. Ключ SSH для деплоя не нужен. Служба привязана к `develop-mdv/MayPlane` и `.github/workflows/ci.yml`. Она устанавливает точный SHA после push в `main`, когда проверка `check` прошла успешно и разрешённое окружением `production` задание `Deploy MayPlane` уже выполняется в режиме `pull`.

GitHub Actions ждёт до 25 минут. Установщик должен успешно завершить эту попытку, а панель дважды подтвердить нужный SHA на `/healthz` с интервалом 15 секунд. При откате успешного подтверждения не будет. Служба запускает установку один раз на каждую попытку запуска workflow. При ошибке проверьте журнал службы, устраните причину и выберите **Actions → Check MayPlane → последний push в main → Re-run failed jobs**.

Чтобы вернуться к SSH, сначала подготовьте доступ по инструкции ниже. Выполните `sudo systemctl disable --now mayplane-deploy-poll.timer`, дождитесь завершения `mayplane-deploy-poll.service` и переключите `MAYPLANE_DEPLOY_MODE` на `ssh`.

### Режим SSH

Добавьте в окружение `production` настройки доступа к VPS.

| Где | Имя | Значение |
| --- | --- | --- |
| Variable | `DEPLOY_HOST` | DNS-имя или IP SSH-сервера, без схемы и порта |
| Variable | `DEPLOY_USER` | Отдельный пользователь на VPS, например `mayplane-deploy` |
| Variable | `DEPLOY_PORT` | SSH-порт, по умолчанию `22` |
| Secret | `DEPLOY_SSH_KEY` | Приватный ключ деплоя целиком, вместе с BEGIN/END |
| Secret | `DEPLOY_KNOWN_HOSTS` | Строка `known_hosts` с проверенным публичным ключом SSH-сервера |

Для существующей установки один раз выполните `sudo bash /opt/mayplane/panel/current/scripts/install.sh --update` после появления этой версии в `main`, чтобы сервер получил поддержку обновления по SHA. Для новой установки сразу используйте актуальную инструкцию выше. SSH-сервер должен быть доступен GitHub-hosted runner.

На своей машине создайте отдельную пару ключей. GitHub Actions использует ключ без парольной фразы.

```sh
ssh-keygen -t ed25519 -N '' -f ~/.ssh/mayplane-actions -C mayplane-actions
```

Файл `~/.ssh/mayplane-actions` добавьте в `DEPLOY_SSH_KEY`. На VPS выполните следующие команды и откройте `authorized_keys` в редакторе.

```sh
sudo adduser --disabled-password --gecos '' mayplane-deploy
sudo install -d -o mayplane-deploy -g mayplane-deploy -m 0700 /home/mayplane-deploy/.ssh
sudo install -o root -g root -m 0755 /opt/mayplane/panel/current/scripts/deploy-from-ci.sh /usr/local/sbin/mayplane-deploy
sudoedit /home/mayplane-deploy/.ssh/authorized_keys
sudo chown mayplane-deploy:mayplane-deploy /home/mayplane-deploy/.ssh/authorized_keys
sudo chmod 0600 /home/mayplane-deploy/.ssh/authorized_keys
sudo visudo -f /etc/sudoers.d/mayplane-deploy
```

В `authorized_keys` добавьте строку, подставив весь публичный ключ из `~/.ssh/mayplane-actions.pub` после опций.

```text
restrict,command="/usr/bin/sudo -n /usr/local/sbin/mayplane-deploy" ssh-ed25519 AAAA... mayplane-actions
```

В `sudoers` добавьте одну строку. Кавычки в конце разрешают вызов скрипта только без аргументов.

```sudoers
mayplane-deploy ALL=(root) NOPASSWD: /usr/local/sbin/mayplane-deploy ""
```

Для `DEPLOY_KNOWN_HOSTS` возьмите публичный ключ SSH-сервера из доверенной консоли VPS, например из `/etc/ssh/ssh_host_ed25519_key.pub`. Используйте имя или IP из `DEPLOY_HOST`, затем тип и сам ключ из файла. Для нестандартного порта первый столбец должен иметь вид `[panel.example.com]:2222`.

```text
panel.example.com ssh-ed25519 AAAA...
```

Первый запуск после настройки можно сделать через **Actions → Check MayPlane → последний push в main → Re-run failed jobs**, если ранее упал деплой. Результат проверки `/healthz` виден в логе `Deploy MayPlane`.

## Собственный reverse proxy

В local-установке задайте в `/etc/mayplane/mayplane.env` `MAYPLANE_PUBLIC_URL=https://panel.example.com`, `MAYPLANE_TRUST_PROXY=true`, `MAYPLANE_TLS_MANAGED=false` и перезапустите mayplane. Собственный прокси должен работать на том же хосте и проксировать на `127.0.0.1:8788`, принудительно устанавливая `X-Forwarded-Proto: https` и достоверный клиентский адрес. Origin — ровно указанный URL. Установите доверенный сертификат с автопродлением средствами своего прокси.

Пропускайте WebSocket и Authorization для `/api/connector`. Коннектор также должен скачивать пакет по `GET /api/connector/install.ps1` или `GET /api/connector/install.sh`. Эти маршруты должны работать без браузерной SSO-формы. Установочные URL не содержат код сопряжения. SSH-консоли используют браузерную cookie и одноразовый билет. Если прокси находится на другом хосте, используйте защищённый локальный туннель; менять bind на `0.0.0.0` приложение не позволяет.

Источники: [автоматический HTTPS Caddy](https://caddyserver.com/docs/automatic-https), [IP и короткоживущие сертификаты Let's Encrypt](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability).

## HTTPS для приватных страниц сервисов

1. Добавьте wildcard DNS-запись, например `*.pages.example.com`, на HTTPS-прокси панели. MayPlane выдаёт каждому сервису отдельное имя внутри этой зоны. Адрес самой панели должен находиться вне wildcard, например `panel.example.com`.
2. Выпустите wildcard-сертификат и настройте его обновление. Для управляемого Caddy создайте каталог `/etc/mayplane/service-pages.d` и файл `services.caddy` внутри него. Caddy должен иметь доступ на чтение к сертификату и ключу. Обновите установленную конфигурацию командой `sudo bash scripts/install.sh --apply-proxy`.

   ```caddyfile
   https://*.pages.example.com {
     tls /path/to/fullchain.pem /path/to/privkey.pem
     reverse_proxy 127.0.0.1:8788
   }
   ```

3. Добавьте `MAYPLANE_SERVICE_PAGES_DOMAIN=pages.example.com` в `/etc/mayplane/mayplane.env` и перезапустите MayPlane. Нужен также `MAYPLANE_TRUST_PROXY=true`. Если HTTPS обслуживает другой прокси, сохраните исходный HTTP Host, устанавливайте `X-Forwarded-Proto: https` на прокси и направляйте трафик на loopback MayPlane. Оставьте журнал запросов приватной зоны отключённым. URL, заголовки и тела запросов могут содержать токены приложения.
4. В карточке выберите SSH-машину, порт и путь. SSH-сервер должен разрешать TCP forwarding к выбранному порту на `127.0.0.1`. Например, разрешение `PermitOpen 127.0.0.1:8787` ограничивает перенаправление Quiet Helper. Сам HTTP-порт остаётся на loopback машины сервиса.

Приложение получает обычные HTTP-запросы, свои cookies и токен. MayPlane проверяет отдельную cookie приватной страницы и сессию владельца при каждом запросе. Абсолютные ссылки внутри HTML должны поддерживать внешний адрес приложения или использовать относительные пути. Приватный HTTP-прокси поддерживает навигацию, формы, ресурсы и API, включая потоковые HTTP-ответы.
