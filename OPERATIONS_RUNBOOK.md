# «Побег» — production runbook

Версия runbook: T16 / 2026-07-16. Команды выполняются из корня проекта. Значения секретов поступают только через secret store или environment и не записываются в shell history, логи и файлы проекта.

## 1. Топология и release prerequisites

- `web` и `worker` запускаются из одного image digest разными командами: `node dist/processes/web/main.js` и `node dist/processes/worker/main.js`.
- Миграции выполняются отдельной командой до допуска нового `web` в readiness.
- Staging использует отдельного Telegram-бота, отдельный webhook secret и отдельную PostgreSQL-БД. Production credentials запрещено использовать в staging и drills.
- PostgreSQL 17, Node.js 24 и npm 11 соответствуют `Dockerfile`, `.node-version` и `package.json`.
- Production задаёт `APP_IMAGE` неизменяемым digest вида `registry.example/pobeg@sha256:...`; mutable tag не является release identity.
- Обязательные переменные перечислены в `.env.example`. `OPERATOR_AUTH_SECRET` — отдельное случайное значение длиной не менее 32 байт.

Проверка артефакта:

```powershell
npm ci
npm run check
npm run docker:check
docker build --tag "pobeg-app:$env:RELEASE_ID" .
docker image inspect "pobeg-app:$env:RELEASE_ID"
```

## 2. Release и rolling deployment

1. Создать штатный backup и записать его platform backup ID.
2. Запустить миграции новым image отдельно от процессов приложения:

   ```powershell
   $env:APP_IMAGE = '<immutable-image-digest>'
   docker compose --profile tools run --rm migrate
   ```

3. Запустить один новый `web`. `/health` подтверждает только жизнь процесса; `/ready` возвращает `200` лишь при доступной БД, применённой `0006`, зарегистрированном валидном bundle и совпадении активного bundle с загруженным.
4. Если заранее загружена новая bundle version, активировать её через operator API. Начатые матчи сохраняют свои `bundleVersion` и `contentHash`.
5. Переключить web traffic только после успешного `/ready`.
6. Остановить старый worker сигналом `SIGTERM`; `stop_grace_period` равен 40 секундам и превышает обычный 30-секундный lease. Worker завершает текущий processor, а новый worker подбирает незавершённые либо просроченные jobs/outbox.
7. Запустить новый worker из того же digest. Не запускать миграции из `web` или `worker` startup.
8. Проверить operator queue, alerts и отсутствие роста duplicate/error/conflict metrics.

Локальный Compose использует:

```powershell
docker compose config --quiet
docker compose up -d postgres
docker compose --profile tools run --rm migrate
docker compose up -d web worker
```

## 3. Operator API

Все endpoints требуют `Authorization: Bearer <OPERATOR_AUTH_SECRET>`. Секрет сравнивается constant-time, не возвращается в ответах и редактируется в логах. Доступ и результат каждой операции пишутся в `operator_audit_events` с `requestId`; неверная аутентификация также аудитируется. Разрешены только следующие маршруты:

| Метод и путь                                        | Назначение                                                                         |
| --------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `GET /operator/v1/matches`                          | активные матчи без ролей, карт, заданий и голосов                                  |
| `GET /operator/v1/queues`                           | безопасное состояние jobs/outbox и ID failed delivery                              |
| `POST /operator/v1/outbox/:id/retry`                | повтор только terminal failed delivery; sent/pending дают `NO_OP`                  |
| `POST /operator/v1/matches/:id/emergency-terminate` | аварийное завершение; body `{ "reason": "..." }` обязателен                        |
| `PUT /operator/v1/admissions`                       | `{ "open": false, "reason": "..." }` запрещает новые лобби, не меняя текущие матчи |
| `POST /operator/v1/bundles/:version/activate`       | активация только локально загруженного, прошедшего полную валидацию bundle         |
| `GET /operator/v1/matches/:id/debrief`              | полный debrief; доступ аудитируется                                                |
| `GET /operator/v1/audit?limit=50`                   | последние operator audit events                                                    |
| `GET /operator/v1/alerts`                           | локально вычисленные alert conditions                                              |
| `GET /metrics`                                      | Prometheus text exposition без привязки к vendor                                   |

API не содержит маршрутов изменения ролей, карт, голосов, решений, прошлых таймеров, resolution result или event history. Не передавать секрет в query string.

## 4. Health, metrics и alerts

- `/health`: liveness процесса, без внешних dependency checks.
- `/ready`: PostgreSQL, migration compatibility, наличие T16-таблиц и совпадение активного валидного content bundle.
- `/metrics`: webhook throughput/error/duplicate/latency; lock wait и revision conflicts; overdue jobs; backlog/failures/oldest outbox; active matches и phase age; match durations; inactivity cancellations; delivery failures по типу чата; bundle validity/version/hash.

Alert считается активным при:

- webhook error rate строго выше 5% за последние 5 минут;
- oldest pending outbox строго старше 60 секунд;
- oldest overdue job строго старше 30 секунд;
- невалидном content bundle;
- недоступном PostgreSQL.

Локальный alert drill:

```powershell
npm run drill:alert
```

## 5. Privacy, deletion и retention

- `/privacy` сообщает состав данных, 30-дневный retention релея и процедуру удаления.
- `/deleteprofile` показывает необратимое подтверждение; выполнение требует `/deleteprofile confirm`.
- Участник `LOBBY` или `ACTIVE` не может удалить профиль. После завершения матча direct identifiers заменяются случайным `anon:<uuid>`, Telegram ID/DM/name удаляются, а ссылки snapshot, events, debrief и profiles сохраняют целостность.
- Свободные сообщения супергруппы не записываются и не анализируются.
- Worker ежечасно обезличивает свободный relay text старше 30 дней. Event sequence не удаляется: payload получает retention marker; недоставленная устаревшая relay delivery закрывается `RETENTION_EXPIRED`.

## 6. Backup, retention и шифрование

Backup создаётся `pg_dump` custom format без owner/ACL. Credentials берутся из environment и не включаются в аргументы или output. Если локальных PostgreSQL tools нет, штатный script использует pinned `postgres:17.10-bookworm` container.

```powershell
$env:DATABASE_URL = '<source-from-secret-store>'
$env:BACKUP_FILE = '<new-absolute-backup-path>'
npm run db:backup
```

Platform storage обязан включать encryption at rest и ограничение доступа backup role. Штатный retention:

- ежедневные backup — 14 дней;
- еженедельные backup — 8 недель.

Удаление backup выполняет lifecycle policy платформы; application scripts не удаляют production backup автоматически. Ежедневно проверять успешное завершение и размер, еженедельно — restore verification.

## 7. Restore

Restore разрешён только в заранее созданную отдельную БД с именем `pobeg_restore_*`. Script требует точного повторного подтверждения имени и откажется работать с `DATABASE_URL` source database.

```powershell
$env:BACKUP_FILE = '<absolute-backup-path>'
$env:RESTORE_DATABASE_URL = '<separate-pobeg_restore_database-from-secret-store>'
$env:RESTORE_CONFIRM_DATABASE = '<exact-database-name>'
npm run db:restore
```

После restore обязательно:

1. выполнить release migrations новым image;
2. проверить `select 1`, migration count и `/ready`;
3. проверить orphan FK для jobs/outbox;
4. убедиться, что незавершённые jobs/outbox остались pending и подбираются worker;
5. не направлять восстановленную среду к production Telegram bot/webhook.

Полный локальный restore drill создаёт две случайные `pobeg_restore_drill_*` БД, восстанавливает реальный custom-format backup, добавляет pending job/outbox, повторно делает backup/restore, проверяет migrations/readiness/FK и удаляет только созданные БД:

```powershell
$env:DATABASE_URL = '<local-source>'
npm run drill:restore
```

## 8. Restart и rollback

Restart drill:

```powershell
$env:TEST_DATABASE_URL = '<isolated-local-test-database>'
npm run drill:restart
```

Он проверяет graceful completion in-flight processor, обработку committed pending outbox новым worker, lease recovery, retry/permanent failure и deadline recovery.

Release rollback:

1. Закрыть admissions operator-командой с причиной.
2. Остановить rollout нового worker и вернуть предыдущий image digest для `web`/`worker`.
3. Не переписывать state, events, решения и debrief. Миграция `0006` additive и совместима с предыдущим приложением, поэтому в production при application rollback остаётся применённой.
4. Проверить `/ready`, очереди и один synthetic webhook в изолированной среде.
5. Возобновить admissions только после стабилизации.

Down SQL используется исключительно на restore copy во время drill, не в production:

```powershell
$env:DATABASE_URL = '<local-source>'
npm run drill:rollback
```

## 9. Incident actions

- PostgreSQL unavailable: закрыть admissions, не выполнять destructive restore поверх основной БД, восстановить новую среду и переключить только после readiness/integrity.
- Outbox старше 60 секунд: проверить Telegram status, worker lease и backlog; retry только конкретной failed delivery. Pending/sent не переотправлять вручную.
- Job старше 30 секунд: проверить worker health и lease expiry; не менять match revision или прошлый timer.
- Invalid bundle: закрыть admissions, вернуть ранее валидный bundle/image; текущие матчи не переключать.
- Аварийное завершение: обязательна содержательная причина без credentials; операция не обновляет статистику и не изменяет прошлые события.
