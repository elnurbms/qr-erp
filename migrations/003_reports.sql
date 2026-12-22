-- Сумма строки чека (гяпики, после скидок) — для отчёта о марже. У возврата — доля суммы проданной строки.
alter table wh.doc_lines add column amount bigint check (amount >= 0);
create index on wh.docs (tenant_id, type, doc_date);
create index on wh.moves (line_id);
