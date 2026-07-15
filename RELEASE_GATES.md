# T16 release gates

Статусы: `passed`, `requires manual verification`, `blocked`. Автоматическая отметка ставится только по фактическому test/build/drill output.

| Gate из `06_DELIVERY_AND_QA.md`                                 | Статус                       | Доказательство / остающееся действие                                                                               |
| --------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 1. build, typecheck, unit, integration, property, schema        | passed                       | `npm run check`; полный PostgreSQL-прогон с явным `TEST_DATABASE_URL`; `drizzle-kit check`                         |
| 2. Три сценария: автоматические и ручные полные партии          | requires manual verification | T15 automatic simulation зелёная; нужен реальный ручной staging-матч каждого сценария                              |
| 3. Нет утечек роли, предмета, задания, тайного голоса           | requires manual verification | automated projection, operator redaction и secret fuzz tests зелёные; нужна проверка реальными Telegram-аккаунтами |
| 4. Восстановление после рестарта на каждой группе фаз           | passed                       | PostgreSQL worker/restart tests и `npm run drill:restart`                                                          |
| 5. Bot permissions и DM prerequisite до старта                  | requires manual verification | integration tests зелёные; нужен staging preflight реальным ботом/аккаунтами                                       |
| 6. Backup восстановлен в отдельную среду                        | passed                       | `npm run drill:restore`: custom backup, две отдельные временные БД, pending jobs/outbox, migrations/readiness/FK   |
| 7. Privacy-текст и аварийное завершение доступны                | passed                       | `/privacy`, `/deleteprofile confirm`, authenticated emergency endpoint и PostgreSQL integration tests              |
| 8. Owner approval debrief и балансных отклонений                | requires manual verification | автоматически не подтверждается; отклонения T15 переданы owner review                                              |
| 9. Документы, схемы и production bundle версии/hash согласованы | passed                       | schema/content validation; итоговый hash сверяется с `bundle.json`                                                 |
| Реальный внешний staging/production deployment                  | requires manual verification | не выполнялся без отдельной авторизации и credentials                                                              |

Production release остаётся закрыт, пока все строки `requires manual verification` не подтверждены владельцем/оператором фактическим evidence.
