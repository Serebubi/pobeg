# T16 security checklist

- [x] `OPERATOR_AUTH_SECRET` отделён от bot/webhook secrets, минимум 32 байта, constant-time comparison.
- [x] Operator API имеет явный allowlist маршрутов; игровых mutation endpoints нет.
- [x] Успешный и неуспешный operator access аудитируется без сохранения auth secret.
- [x] Operator list/queue responses не содержат payload, role, cards, tasks или votes; full debrief доступен только отдельным аудируемым endpoint.
- [x] Pino выполняет recursive key/value redaction credentials и игровых secret fields.
- [x] Webhook secret проверяется до handler; ошибки не возвращают stack/connection details.
- [x] Callback остаётся actor-bound, expected-revision, single-purpose и expiring.
- [x] Telegram HTML в debrief экранируется; privacy/operator тексты не используют parse mode.
- [x] Свободный групповой чат не сохраняется; relay size/rate limits сохранены.
- [x] `/privacy` и подтверждённый `/deleteprofile confirm` доступны в DM.
- [x] Active participant deletion запрещён; post-match identifiers anonymized with referential integrity.
- [x] Relay retention 30 дней реализован штатным worker processor.
- [x] Config validation не выводит значения secrets; `.env` с реальными значениями не создаётся.
- [x] Backup credentials поступают через environment, custom dump не печатает connection string.
- [x] Restore ограничен отдельными `pobeg_restore_*` databases с exact confirmation.
- [x] Daily/weekly retention и platform encryption requirements зафиксированы в runbook.
- [x] Container работает non-root, read-only, `no-new-privileges`, с tmpfs.
- [x] Staging требует отдельного bot и database; production/staging deploy не выполняется drills.

Проверка: `npm run check`, полный прогон с `TEST_DATABASE_URL`, `npm run drill:restore`, `npm run drill:rollback`, `npm run drill:alert`, `npm run drill:restart`, `npm run docker:check`.
