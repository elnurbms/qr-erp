import type { Sql } from "../db";

export async function sign(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return Buffer.from(sig).toString("hex");
}

/** Проверка на стороне получателя: сравнение за постоянное время */
export async function verify(secret: string, body: string, signature: string | null): Promise<boolean> {
  if (!signature) return false;
  const expected = await sign(secret, body);
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

/** Одна попытка доставки всех созревших событий. Повтор с паузой 2^n секунд, до 1 часа. */
export async function deliverDue(sql: Sql, fetchImpl: typeof fetch = fetch, limit = 100) {
  const due = await sql`
    select d.outbox_id, d.webhook_id, d.attempts, o.event, o.payload, o.created_at, w.url, w.secret
    from core.outbox_deliveries d
    join core.outbox o on o.id = d.outbox_id
    join core.webhooks w on w.id = d.webhook_id
    where d.delivered_at is null and d.next_attempt_at <= now()
    order by o.created_at limit ${limit}`;
  let delivered = 0;
  for (const d of due) {
    const body = JSON.stringify({ id: d.outbox_id, event: d.event, created_at: d.created_at, data: d.payload });
    let error: string | null = null;
    try {
      const res = await fetchImpl(d.url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-qr-event-id": d.outbox_id,
                   "x-qr-signature": await sign(d.secret, body) },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (e: any) {
      error = String(e?.message ?? e);
    }
    if (error === null) {
      await sql`update core.outbox_deliveries set delivered_at = now(), attempts = attempts + 1, last_error = null
                where outbox_id = ${d.outbox_id} and webhook_id = ${d.webhook_id}`;
      delivered++;
    } else {
      const wait = Math.min(3600, 2 ** Math.min(d.attempts + 1, 12));
      await sql`update core.outbox_deliveries
                set attempts = attempts + 1, last_error = ${error},
                    next_attempt_at = now() + make_interval(secs => ${wait})
                where outbox_id = ${d.outbox_id} and webhook_id = ${d.webhook_id}`;
    }
  }
  return { attempted: due.length, delivered };
}
