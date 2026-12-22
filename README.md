# QR ERP — ядро и склад

Отдельный сервис ERP (не касса). Bun + TypeScript + Postgres. Схемы `core` (общее ядро) и `wh` (склад).
Спецификация: «Складской модуль QR ERP: спецификация», архитектура: «QR ERP: архитектура и модули».

## Запуск

```
bun install
DATABASE_URL=postgres://… bun src/migrate.ts          # схемы и таблицы
DATABASE_URL=postgres://… bun src/bootstrap.ts "Группа" "Владелец"   # аккаунт и токен владельца (печатается один раз)
DATABASE_URL=postgres://… PORT=3000 bun src/server.ts
```

## Тесты

Нужен пустой Postgres (тесты пересоздают схемы `core` и `wh`):

```
TEST_DATABASE_URL=postgres://… bun test --timeout 60000   # включая проверку экранов в happy-dom
bunx tsc -p .
```

## Правила, на которых держится учёт

- Остаток меняется только проведением документа; журнал `wh.moves` и `core.audit_log` нельзя изменить или удалить (триггер).
- `wh.balances` = сумма `wh.moves` по количеству и стоимости, `wh.batch_stock` = сумма по партиям (проверяется в тестах).
- Суммы — целые гяпики, количества — 3 знака, в коде считаются целыми тысячными.
- Остатки блокируются в одном порядке, поэтому параллельные продажи и перемещения не теряют движения и не блокируют друг друга.
- Чек с тем же `source` и `external_id` проводится один раз; с другими строками — ошибка 409.
- Касса не блокируется: продажа при нуле уходит в минус и даёт событие `wh.stock.negative`.

## API (кратко)

Все запросы с `Authorization: Bearer <токен>`.

| Метод | Путь |
| --- | --- |
| POST | /api/wh/v1/sales |
| POST | /api/wh/v1/sales/{source}/{external_id}/returns |
| DELETE | /api/wh/v1/sales/{source}/{external_id} |
| POST | /api/wh/v1/sales/{source}/{external_id}/post (отложенный чек) |
| GET | /api/wh/v1/stock?warehouse_id&item&at&changed_since |
| GET | /api/wh/v1/barcodes/{code} |
| PUT | /api/wh/v1/recipes/{item} |
| POST | /api/wh/v1/docs, /docs/{id}/post, /docs/{id}/cancel |
| POST | /api/wh/v1/transfers/{id}/receive |
| POST/PUT/GET | /api/wh/v1/counts, /counts/{id}/lines, /counts/{id}, /counts/{id}/complete |
| GET | /api/wh/v1/reports/{name}?format=json\|xlsx\|csv — turnover, item-card, plan-fact, margin, write-offs, count-results, below-min, expiring |
| POST | /api/core/v1/import — товары, тех. карты и начальные остатки из Excel или CSV (всё или ничего, `dry_run` для проверки) |
| GET | /api/core/v1/import/template — шаблон Excel с примерами |
| POST | /api/core/v1/users, companies, locations, partners, items, webhooks; /api/wh/v1/warehouses, reasons |
| PUT | /api/core/v1/companies/{id}/closed-until, /api/core/v1/settings/{key}, /api/wh/v1/stock-rules |

## Экраны

Сервер отдаёт страницу склада по адресу `/`: вход по токену, остатки, документы (приёмка, списание, перемещение
и его приём, возврат поставщику, излишки, начальные остатки), инвентаризация, отчёты с выгрузкой в Excel,
справочники, загрузка из Excel, сотрудники. Подходит для телефона; штрихкод вводится сканером (как клавиатура)
или камерой там, где браузер это умеет. Права проверяет сервер, страница только прячет лишние кнопки.
Списки для экранов: `GET /api/core/v1/me, companies, locations, partners, users, items?q=, items/{id}/recipe`,
`GET /api/wh/v1/warehouses, reasons, stock-rules, docs?type&status&warehouse_id&before, docs/{id}, counts, reports-meta`.

## Закупки и деньги

- Цена продажи и фото товара: `PATCH /api/core/v1/items/{id}` (sale_price в гяпиках, photo — data:image до 300 КБ), карточка `GET /api/core/v1/items/{id}`.
- Остатки отдают `retail` — сумму по цене продажи. Главная: `GET /api/wh/v1/dashboard?warehouse_id`.
- Заказы поставщикам: `POST/GET /api/wh/v1/purchase-orders`, `GET …/{id}`, `POST …/{id}/receive` (частями, можно с другой ценой), `…/close`, `…/cancel`.
- Долги: `GET /api/core/v1/partner-balances`, `GET /api/core/v1/partners/{id}/ledger`; оплаты `POST /api/core/v1/payments`, `POST …/payments/{id}/cancel`.
  Долг = приёмки по цене − возвраты по себестоимости − оплаты.

## Журналы

- Движения: `GET /api/wh/v1/moves?warehouse_id&item&type&from&to&before&limit&format=xlsx|csv` — каждое изменение остатка, новые сверху.
- Действия: `GET /api/core/v1/audit?user_id&object_type&from&to&before` — кто что создал, провёл, отменил (управляющий и владелец).

## Техника по единицам

Товар с `track_units: true` (инструмент, оборудование, мебель) учитывается поштучно. Каждая единица получает инвентарный номер INV-000001, может иметь серийный номер, фото, гарантию и свои поля.

- Приёмка: строка документа может нести `units: [{ serial_no, condition, note, warranty_until }]`; номера создаются при проведении, себестоимость делится поровну.
- Перемещение, списание, возврат: строка обязана указать `units: [id или INV-номер]`, ровно столько, сколько штук. Перемещение принимается только целиком.
- Состояния: new, used, needs_repair, in_repair, broken; итоговые written_off, returned.
- `GET /api/wh/v1/units?item&warehouse_id&condition&q`, `GET|PATCH /api/wh/v1/units/:id`, `POST /units/:id/condition` (причина обязательна, фото по желанию), `POST /units/:id/write-off` (управляющий), `GET /units/:id/events/:ev/photo`.
- История единицы только дописывается. Отмена документа возможна, пока с его единицами ничего не происходило позже.
- Пока не трогают единицы: инвентаризация и продажи через кассу.

## Ремонт и ТО

Заявка ведёт единицу техники по состояниям: требует ремонта → в ремонте → итог (как новое, б/у или нерабочее). Заявка на ТО не портит состояние исправной техники.

- `POST /api/wh/v1/repairs` `{ unit, kind: repair|maintenance, plan_id, problem, photo, performer: own|contractor, master_id, partner_id, due_on }`; номер заявки свой (1, 2, 3…), гарантия отмечается сама по сроку гарантии единицы.
- `POST /repairs/:id/start` (кто чинит), `/parts` (запчасти: документ списания с причиной «Запчасти на ремонт»), `/finish` `{ result, condition, labor_cost, meter }`, `/cancel` `{ reason }`; `PATCH /repairs/:id` пока заявка открыта.
- `GET /repairs?status=active|open|in_work|done|cancelled&kind&unit&partner_id`, `GET /repairs/:id` (запчасти, стоимость), `GET /repairs/stats?from&to` (по моделям: ремонты, дни в ремонте, неремонтопригодные, деньги).
- Работа подрядчика по закрытой заявке входит в долг перед ним (`services` в балансе контрагента, строка «Работа по заявке» в его истории).
- На единицу с открытой заявкой нельзя оформить списание или возврат поставщику; перемещать можно.
- Графики ТО: `GET|POST /maintenance/plans`, `PATCH /maintenance/plans/:id` (управляющий): каждые N дней и/или каждые N моточасов, км или циклов. `GET /maintenance/due` — кому пора: срок прошёл, скоро, заявка открыта (`?all=1` — и те, у кого всё в порядке). Отсчёт от последнего выполненного ТО, а если его не было — от поступления единицы.
- Счётчик единицы: `POST /units/:id/meter` `{ value }`, только вперёд.

## Выдача и возврат

Техника выдаётся сотруднику, на объект или обоим сразу. Количество и деньги остаются на складе, у единицы появляется держатель.

- Объекты: `GET|POST /api/wh/v1/sites`, `PATCH /sites/:id` (закрыть можно, когда на объекте ничего нет).
- `POST /issues` `{ units, user_id, site_id, due_back, note }` — выдавать можно только новую или б/у технику без открытой заявки на ремонт и не в пути.
- `POST /issues/:id/ack` — сотрудник подтверждает получение со своего входа (только тот, кому выдано).
- `POST /issues/:id/return` `{ lines: [{ unit, condition, note, photo }] }` — возврат с осмотром; «требует ремонта» и «нерабочее» сразу открывают заявку на ремонт.
- `POST /issues/:id/transfer` `{ units, user_id, site_id, due_back }` — передать другому без возврата на склад; `POST /issues/:id/lost` (управляющий) — утеряно, единицу остаётся списать.
- `GET /issues/on-hand?user_id&site_id&overdue=1&q` — что на руках (сотрудник видит только своё), `GET /issues/holders` — кто что держит, `GET /issues?status`, `GET /issues/:id`.
- Пока единица выдана, её нельзя переместить, списать или вернуть поставщику.

## Сборка для Railway Function

```
bun scripts/build.ts      # dist/index.tsx, один файл, не больше 96 000 байт
```

Тестовый сервер erp-test проверяет себя при запуске, если `SELF_CHECK=1` (22 проверки, итог в логах).
Сервер грузит release/server.js из этого репозитория по хешу (scripts/release.ts), поэтому лимит 96 КБ больше не мешает.

## Что ещё не сделано (по спецификации)

Этап 2 и 3; розничная сумма в отчёте об остатках (нет розничных цен); интерфейс.

## Тестовый сервер на Railway

Код берётся из этого репозитория: `bun scripts/release.ts` собирает `release/server.js`, коммит пушится,
затем `bun scripts/release.ts <sha коммита>` печатает маленький загрузчик, который кладётся в функцию erp-test.
Загрузчик скачивает `release/server.js` именно этого коммита и проверяет его SHA-256 перед запуском.
