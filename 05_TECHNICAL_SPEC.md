# «Побег» — техническая спецификация

**Версия:** 1.0.0  
**Назначение:** архитектурный контракт для последующей реализации, не программный код.

## 1. Технологический профиль

- Node.js 24 LTS;
- TypeScript со `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`;
- grammY для Telegram Bot API;
- Fastify для webhook, health и защищённых служебных endpoints;
- PostgreSQL 17 как единственный обязательный stateful-компонент;
- Drizzle ORM и SQL-миграции;
- Ajv с JSON Schema Draft 2020-12 для контента;
- Vitest для unit/integration tests;
- fast-check для генеративных проверок автомата;
- Docker Compose для локальной среды; два одинаковых образа приложения с командами `web` и `worker`.

Redis, Kafka, отдельный workflow engine и микросервисы в MVP не используются. Масштабирование достигается несколькими stateless `web` и `worker` процессами поверх PostgreSQL.

Основание выбора проверено 14 июля 2026 года: официальная таблица [релизов Node.js](https://nodejs.org/en/about/previous-releases) указывает ветку 24 как LTS, документация [grammY по webhook](https://grammy.dev/guide/deployment-types.html#web-framework-adapters) перечисляет адаптер `fastify`, а [Telegram Bot API](https://core.telegram.org/bots/api#chatmember) определяет владельца как `creator` со всеми административными правами и отдельно сообщает, может ли бот редактировать администратора. При начале реализации фиксируются точные patch-версии зависимостей и повторно проверяется совместимость.

## 2. Компоненты

```mermaid
flowchart LR
    TG["Telegram Bot API"] --> WEB["Web: webhook + commands"]
    WEB --> APP["Application commands"]
    APP --> DOMAIN["Pure game domain"]
    DOMAIN --> DB[("PostgreSQL")]
    APP --> DB
    DB --> WORKER["Worker: timers + outbox"]
    WORKER --> TG
    CONTENT["Versioned JSON content"] --> VALIDATOR["Schema + semantic validator"]
    VALIDATOR --> DOMAIN
    ADMIN["Protected operator endpoints"] --> APP
```

### 2.1. Domain

Чистые функции принимают `MatchState`, `ActionCommand` и неизменяемый `GameContentBundle`, возвращая `ResolutionResult`. Domain не импортирует grammY, PostgreSQL, часы ОС или генератор случайных чисел. Время, seed и ID приходят как параметры.

### 2.2. Application

Проверяет авторизацию, загружает агрегат, вызывает domain, сохраняет снимок и события, создаёт jobs/outbox. Здесь находятся use cases `CreateLobby`, `JoinLobby`, `StartMatch`, `SubmitAction`, `HandleDeadline`, `RecoverPlayerView`, `AbortMatch`.

### 2.3. Telegram transport

Преобразует Update в команду, но не решает правила. Callback содержит только непрозрачный токен 1–64 байта. Свободные групповые сообщения отбрасываются до персистентного слоя; сообщения личного релея принимаются только при активном режиме и проходят лимиты.

### 2.4. Worker

Обрабатывает просроченные jobs, исходящие сообщения, повторные доставки и обслуживание приглашений. Любой job повторяем и проверяет ожидаемую ревизию/фазу перед эффектом.

## 3. Публичные доменные контракты

### 3.1. `GameContentBundle`

Поля: `bundleVersion`, `rulesVersion`, `schemaVersion`, `cardsPath`, `scenariosPath`, `verticalSlicePath`, `contentHash`. `contentHash` — lowercase SHA-256 от необработанных UTF-8 байтов `cards.json`, затем `scenarios.json`, затем `vertical_slice_6p.json` без разделителя. После старта матч хранит версию и hash; горячее обновление не меняет активную партию.

### 3.2. `ActionCommand`

| Поле | Тип | Назначение |
|---|---|---|
| `actionId` | UUID | идемпотентность пользовательского намерения |
| `matchId` | UUID | агрегат |
| `actorId` | internal user ID | авторизация |
| `expectedRevision` | integer | защита от просроченной панели |
| `type` | enum | закрытый набор действий |
| `payload` | discriminated object | только поля выбранного типа |
| `issuedAt` | instant | аудит, не источник дедлайна |

Основные типы: lobby join/ready, card acknowledge, item show, deal lifecycle, letter interference/delivery/publication, pressure, riot, all vote kinds, approach/item/executor selection, investigation, relay proposal/vote, return confirmation, host extension/abort.

### 3.3. `MatchState`

Содержит `id`, `revision`, `status`, `phase`, `phaseIteration`, `deadlineAt`, `bundleVersion`, `scenarioId`, `seed`, `groupChatId`, `hostPlayerId`, `seatCount`, `revealOrder`, `players`, `leaderPlayerId`, `letters`, `deals`, `votes`, `penaltyRoom`, `escape`, `usedPowers`, `remainingExclusionSlots`, `statsEligibility`.

`players` содержит ссылки на секретные карты, роль, состояние участия, пропуски, публичные раскрытия, статус сделки и Telegram membership. Секретные поля никогда не сериализуются напрямую в transport.

### 3.4. `GameEvent`

Поля: `eventId`, `matchId`, `sequence`, `revision`, `type`, `actorPlayerId?`, `targetPlayerId?`, `audience`, `payload`, `causalParentId?`, `occurredAt`. `audience` — `system`, `public`, `player:<id>`, `penalty`, `debrief`.

Событие неизменяемо. Исправление ошибочной внешней доставки создаёт новое событие, а не меняет старое.

### 3.5. `ResolutionResult`

Содержит новый снимок, список событий, jobs, outbox intents, публичные причины, использованные факты и опциональный `counterfactualResult`. Нельзя возвращать частично применённое состояние.

### 3.6. `PlayerView`

Строится отдельным projector по аудитории: `PublicView`, `PrivatePlayerView`, `PenaltyView`, `DebriefView`. Projector использует allowlist полей. Blacklist-подход запрещён, чтобы новые секретные поля не утекали по умолчанию.

## 4. Состояния и переходы

Domain реализует закрытый enum фаз из `01_GAME_SPEC.md`. Каждый `ActionCommand.type` имеет allowlist фаз и ролей. Неверная фаза возвращает `STALE_ACTION`, неверный актор — `FORBIDDEN_ACTION`, неверная структура — `INVALID_ACTION`; ни одна ошибка не меняет revision.

Переход происходит только пользовательской командой, разрешением полного голосования или `HandleDeadline`. При досрочном получении всех обязательных ответов фаза может завершиться раньше, кроме обсуждений и скрытого окна вмешательства: они сохраняют нормативную длительность, чтобы не выдавать роль и оставлять время на разговор.

Случайность используется только через сохранённый seed для порядка презентаций, сборки и нормативного default «Надавить». Любой прогон воспроизводим.

## 5. Вычисление RuleExpression

JSON загружается в типизированный AST. Интерпретатор поддерживает только `all`, `any`, `not`, `fact`. Неизвестный факт делает пакет невалидным при старте приложения, а не возвращает `false` во время партии.

Факты строятся единым `FactProvider`. Проверка пригодного тега сначала читает умение, затем блокировки состояния, затем разрешённую поддержку выбранного предмета. Эффекты нормализуются, проверяются на допустимый диапазон и применяются последовательно в одной копии состояния.

Для контрфактического результата движок берёт сохранённый снимок непосредственно до первого `apply_sabotage`, повторяет последующие системные разрешения с теми же recorded choices и пропускает только эффекты с `causalTag: sabotage`. Новые действия игроков и новые случайные значения не создаются.

## 6. Модель PostgreSQL

| Таблица | Ключевые поля | Назначение |
|---|---|---|
| `users` | id, telegram_user_id, locale, created_at | минимальный профиль пользователя |
| `chat_installations` | chat_id, title, permission_snapshot | проверка группы и прав бота |
| `matches` | id, chat_id, phase, revision, deadline_at, state_json, bundle_version | блокируемый снимок агрегата |
| `match_players` | match_id, user_id, slot, public_state, secret_json | поиск участия и секреты |
| `game_events` | match_id, sequence, type, audience, payload | аудит и разбор |
| `processed_updates` | telegram_update_id, processed_at | дедупликация webhook |
| `action_receipts` | action_id, match_id, result_code | дедупликация callback/action |
| `callback_tokens` | token, match_id, actor_id, action_template, expires_at, consumed_at | короткие кнопки |
| `scheduled_jobs` | id, type, match_id, expected_revision, run_at, attempts | таймеры и обслуживание |
| `outbox` | id, dedupe_key, audience, method, payload, attempts, sent_at | гарантируемая доставка |
| `profiles` | user_id, counters_json, updated_at | базовая статистика |
| `content_bundles` | version, hash, manifest_json, active | аудит загруженного контента |

Telegram IDs хранятся как `bigint`. Секретные данные отделены от публичного снимка логически и в запросах. Удаление профиля анонимизирует пользовательскую запись, но сохраняет агрегированные игровые события без Telegram ID.

## 7. Транзакция действия

1. Вставить `telegram_update_id` с уникальным ключом; при конфликте вернуть ранее сохранённый receipt.
2. Получить callback token и проверить actor, срок и expected revision.
3. Начать транзакцию, загрузить `matches FOR UPDATE`.
4. Повторно проверить фазу, revision и полномочия.
5. Вызвать domain и получить цельный `ResolutionResult`.
6. Обновить snapshot/revision, добавить события, jobs и outbox.
7. Зафиксировать action receipt и транзакцию.
8. Немедленно ответить webhook; отправку Telegram выполняет worker.

Никакой вызов Telegram API не выполняется внутри транзакции. Это исключает удержание блокировки на сетевом запросе и позволяет безопасно повторять доставку.

## 8. Таймеры и outbox

Worker выбирает jobs через `FOR UPDATE SKIP LOCKED`, помечает lease и вызывает `HandleDeadline(matchId, expectedRevision, phase)`. Несовпавшая revision означает уже закрытую фазу и штатный no-op.

Outbox использует детерминированный `dedupe_key`, например `match:<id>:event:<sequence>:public`. После временной ошибки применяется exponential backoff с jitter; flood wait Telegram имеет приоритет. Постоянная ошибка личной доставки создаёт событие `DELIVERY_FAILED` и может запустить правила неактивности, но не откатывает принятое действие.

При рестарте worker подхватывает все просроченные записи. Системные часы используются в UTC; UI конвертирует время на стороне Telegram-клиента текстом, не локальной логикой сервера.

## 9. Telegram-интеграция

Webhook принимает только HTTPS и проверяет `X-Telegram-Bot-Api-Secret-Token`. `allowed_updates`: `message`, `callback_query`, `my_chat_member`, `chat_member`. Бот игнорирует edited group messages и не трактует polls Telegram как игровые голоса.

Обязательные права: restrict members, invite users. Рекомендуемые: delete messages и pin messages для обслуживания фазовой панели, но отсутствие рекомендуемых прав не блокирует старт. Состояние прав проверяется перед каждой партией.

Preflight вызывает `getChatMember` для каждого кандидата сразу при входе и ещё раз перед ready-окном. Допустим только статус `member`. `creator`, `administrator`, `restricted`, `left` и `kicked` дают отказ с безопасным кодом причины. Администратор может войти после снятия прав и нового запроса; владелец чата не может играть. Это обязательный инвариант, потому что бот не может гарантировать временный ban участника, стоящего выше него в иерархии чата.

Исключение выполняется временным ban. После `TEAM_REVEAL` bot unban пользователя и создаёт персональную ссылку с ограниченным сроком и `member_limit=1`. Ссылка отзывается после вступления или истечения срока.

Бот не может первым начать личный диалог, поэтому lobby join невозможен без успешного `/start`. Ошибка DM до старта партии удаляет готовность; после старта обрабатывается как delivery failure и затем неактивность.

## 10. Безопасность и приватность

- Bot token, webhook secret и DATABASE_URL поступают только из secret store/environment.
- Секреты не выводятся в логи, traces, error payload и analytics.
- Все команды авторизуются по внутреннему player ID и членству в матче, а не по данным кнопки.
- Callback token случайный, одноцелевой, actor-bound и короткоживущий.
- Релей ограничивает размер, частоту и аудиторию; HTML/Markdown Telegram экранируется.
- Operator endpoint использует отдельную сильную аутентификацию, allowlist действий и audit event.
- Резервные копии шифруются средствами платформы; retention: ежедневные 14 дней, еженедельные 8 недель.
- Свободные групповые сообщения не записываются. Релей хранится до 30 дней для споров/диагностики, затем удаляется или анонимизируется.
- Пользователь получает `/privacy` и запрос удаления профиля; активную партию удалить нельзя до завершения, но после неё идентификаторы анонимизируются.
- Владелец супергруппы является доверенным неиграющим организатором и технически может видеть групповой чат. Система не отправляет ему личные игровые проекции и не обещает конфиденциальность публичного канала от владельца; это явно принимаемая организационная граница MVP.

## 11. Наблюдаемость

Структурные логи содержат `requestId`, `updateId`, `matchId`, `revision`, `phase`, `actionType`, `resultCode`, latency; без card/role payload. Метрики:

- webhook throughput/error/duplicate;
- lock wait и conflict rate;
- jobs overdue, outbox backlog/failure;
- активные матчи по фазам;
- средняя/перцентиль длительности фаз и партий;
- отмены из-за неактивности;
- delivery failure по типу чата;
- content validation status и bundle version.

Alert: webhook error >5% за 5 минут, oldest outbox >60 секунд, oldest job >30 секунд, content bundle invalid, PostgreSQL unavailable. Health проверяет процесс; readiness — БД, загруженный валидный bundle и отсутствие критической migration mismatch.

## 12. Административные возможности

Минимальный operator API, недоступный игрокам:

- список активных матчей без секретных карт;
- состояние jobs/outbox и повтор безопасной доставки;
- аварийное завершение с обязательной причиной;
- отключение нового набора без остановки текущих партий;
- активация заранее загруженного валидного bundle;
- экспорт полного debrief по match ID с аудитом доступа.

Оператор не может менять роль, карту, голос, таймер прошедшей фазы или результат разрешения.

## 13. Развёртывание

Процессы:

- `web`: Fastify, webhook, health/readiness;
- `worker`: jobs, outbox, cleanup;
- PostgreSQL 17.

Оба процесса используют один неизменяемый образ и разные команды. Миграции выполняются отдельной release-командой до переключения readiness. Развёртывание rolling: старый worker завершает текущий lease, новый подбирает просроченные задачи.

Обязательные переменные: `NODE_ENV`, `BOT_TOKEN`, `BOT_USERNAME`, `WEBHOOK_BASE_URL`, `WEBHOOK_SECRET`, `DATABASE_URL`, `CONTENT_BUNDLE_PATH`, `LOG_LEVEL`, `OPERATOR_AUTH_SECRET`. Все тайминги правил находятся в версионированной конфигурации bundle, но production не позволяет менять их без новой rulesVersion.

Локальная среда использует long polling только для разработки; staging и production — webhook. Staging имеет отдельного бота и отдельную БД.

## 14. Производительность и стоимость

Одна партия создаёт десятки, а не тысячи событий. Цель MVP: 100 параллельных партий на одном небольшом web и worker при p95 обработки команды до 300 мс без времени Telegram API. PostgreSQL является главным пределом; матч блокируется только на короткую транзакцию.

Начальная поставка требует одного небольшого приложения и управляемого PostgreSQL либо одного VPS с внешними резервными копиями. Отдельный кэш или message broker добавляется только после доказанного backlog/lock contention, а не заранее.

## 15. Совместимость и миграции

Schema version и rules version независимы. Миграция БД должна быть backward-compatible минимум с предыдущим приложением на время rolling deploy. Изменение JSON Schema не удаляет чтение активной bundle version. Несовместимое изменение правила требует новой major rulesVersion и запрещает смешивать клиентов/матчи разных интерпретаторов.
