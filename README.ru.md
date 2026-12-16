# MayPlane

[English](README.md) · Русский

[![CI](https://github.com/develop-mdv/MayPlane/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/develop-mdv/MayPlane/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/develop-mdv/MayPlane)](https://github.com/develop-mdv/MayPlane/releases/latest)
[![MIT license](https://img.shields.io/badge/license-MIT-5c9674)](LICENSE)

**MayPlane — рабочее пространство для разработки и эксплуатации, которое можно развернуть у себя.** Работайте с Codex, Claude Code или OpenCode в своих проектах, просматривайте файлы и изменения Git, открывайте дашборды сервисов, логи и метрики машин в той же панели.

[Сайт проекта](https://mayplane.com/ru/) · [Интерактивное демо](https://mayplane.com/ru/demo/#sandbox) · [Быстрый старт](#быстрый-старт) · [Видео и скриншоты](docs/demo.md) · [Релизы](https://github.com/develop-mdv/MayPlane/releases) · [Участие в проекте](CONTRIBUTING.md)

[![Рабочее пространство MayPlane с чатом Codex, дашбордом Checkout API и метриками сервера](docs/media/workspace-overview.webp)](docs/demo.md)

## Что можно делать

- **Работать с агентами в проектах.** Запускайте Codex, OpenCode и Claude Code в рабочей папке. Просматривайте изменения Git, подтверждайте действия и продолжайте в новом чате с исправленным запросом.
- **Следить за машинами.** Подключайте Linux-серверы по SSH, а компьютеры с Windows, macOS и Linux через исходящий коннектор. Смотрите загрузку CPU, RAM и диска, а также сетевые метрики.
- **Проверять работу приложений.** Находите контейнеры Docker, сервисы Docker Compose и службы systemd. Смотрите состояние, результаты HTTP-проверок и свежие логи. Собирайте свои дашборды с метриками и инструкциями.
- **Работать с телефона.** Чаты и карточки сервисов доступны в мобильном браузере. Для новых браузеров выбран английский. Язык меняется в **Settings → Language → Русский**.

## Быстрый старт

Для первой установки используйте [стабильный релиз v0.2.0](docs/self-hosting.ru.md#установка-по-тегу).

### Установка из `main` одной командой

Подходит для компьютера или VPS с **Ubuntu или Debian и systemd** (amd64 или arm64). Для запуска нужны `curl` и `sudo`. Команда скачивает установщик, который сам получает текущую версию из ветки `main` и настраивает системную службу.

```sh
( installer=$(mktemp) && trap 'rm -f -- "$installer"' EXIT && curl -fsSL https://raw.githubusercontent.com/develop-mdv/MayPlane/main/scripts/install.sh -o "$installer" && sudo bash "$installer" )
```

Для локальной установки нажмите Enter, чтобы выбрать **Local only**, и откройте [http://127.0.0.1:8788](http://127.0.0.1:8788) на той же машине. На VPS для доступа через интернет выберите HTTPS по публичному IP или домену. Данные для входа покажет установщик. Порты, обновление, резервные копии и восстановление доступа описаны в [руководстве по установке](docs/self-hosting.ru.md).

### Запуск из репозитория

Установите **Node.js 24 LTS** и Git. Первые две строки скачивают релиз. Если репозиторий уже скачан, откройте его каталог и начните с `npm ci`.

```sh
git clone --branch v0.2.0 --depth 1 https://github.com/develop-mdv/MayPlane.git
cd MayPlane
npm ci --include=dev
npm run runner:setup
npm run build
npm start
```

Откройте [http://127.0.0.1:8788](http://127.0.0.1:8788) и войдите с данными, которые покажет команда настройки. В разделе **Серверы** подключите машину или начните с компьютера, на котором запущена панель. В разделе **Проекты** добавьте рабочую папку этой машины.

### Режим разработки с горячей перезагрузкой

В каталоге репозитория выполните `npm ci --include=dev` и `npm run runner:setup`. В отдельных терминалах запустите `npm run runner` и `npm run dev -- --port 3000`. Откройте [http://127.0.0.1:3000](http://127.0.0.1:3000). Тесты и настройка данных описаны в [руководстве для разработчиков](CONTRIBUTING.md#development).

## Как обновить MayPlane

Для системной установки на компьютере или VPS выполните:

```sh
sudo bash /opt/mayplane/panel/current/scripts/install.sh --update
```

Установщик обновит панель из `main` и перезапустит её. Резервное копирование и обновление из репозитория описаны в [руководстве](docs/self-hosting.ru.md#обновления-и-диагностика).

## Ссылки

- [Видео установки и галерея скриншотов](docs/demo.md)
- [Подробное руководство по проектам, чатам и агентам](docs/workspace-guide.ru.md)
- [Кастомные карточки сервисов и готовый пример](docs/services.ru.md)
- [Подключение домашних компьютеров](docs/hosted-workspace.md)
- [Сообщить об ошибке или предложить идею](https://github.com/develop-mdv/MayPlane/issues/new/choose)
- [Сообщить об уязвимости приватно](SECURITY.md)

MayPlane рассчитан на одного владельца и использует ваши права доступа к машинам и агентам. Подключайте только машины, которыми вы управляете. Храните базу и ключ шифрования в защищённом месте.

## Лицензия

MayPlane распространяется под лицензией [MIT](LICENSE). Для включённого кода интерфейса сохранено [уведомление shadcn](app/ui-variants.LICENSE.md).
