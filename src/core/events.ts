import type { Sql } from "../db";

/** Пишет событие в core.outbox в той же транзакции и ставит доставку подписчикам */
export async function emit(tx: Sql, tenantId: string, event: string, payload: unknown) {
  const [row] = await tx`
    insert into core.outbox (tenant_id, module, event, payload)
    values (${tenantId}, ${event.split(".")[0]}, ${event}, ${JSON.stringify(payload)}::text::jsonb)
    returning id`;
  await tx`
    insert into core.outbox_deliveries (outbox_id, webhook_id)
    select ${row.id}, w.id from core.webhooks w
    where w.tenant_id = ${tenantId} and ${event} = any(w.events)`;
  return row.id as string;
}

export async function audit(tx: Sql, a: {
  tenantId: string; userId?: string | null; module: string; action: string;
  objectType: string; objectId?: string | null; before?: unknown; after?: unknown;
}) {
  await tx`
    insert into core.audit_log (tenant_id, module, user_id, action, object_type, object_id, before, after)
    values (${a.tenantId}, ${a.module}, ${a.userId ?? null}, ${a.action}, ${a.objectType}, ${a.objectId ?? null},
            ${a.before === undefined ? null : JSON.stringify(a.before)}::text::jsonb,
            ${a.after === undefined ? null : JSON.stringify(a.after)}::text::jsonb)`;
}
