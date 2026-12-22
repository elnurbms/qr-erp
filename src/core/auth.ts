import type { Sql } from "../db";
import { HttpError } from "../qty";

export type Role = "owner" | "manager" | "storekeeper" | "cashier" | "device";
export interface Ctx { tenantId: string; userId: string; role: Role }

export async function hashToken(token: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Buffer.from(buf).toString("hex");
}

export async function authenticate(sql: Sql, header: string | null): Promise<Ctx> {
  const m = header?.match(/^Bearer\s+(\S+)$/);
  if (!m) throw new HttpError(401, "unauthorized", "Нужен токен");
  const rows = await sql`
    select t.tenant_id, u.id as user_id, u.role
    from core.api_tokens t join core.users u on u.id = t.user_id and u.tenant_id = t.tenant_id
    where t.token_hash = ${await hashToken(m[1])}`;
  if (!rows.length) throw new HttpError(401, "unauthorized", "Неверный токен");
  return { tenantId: rows[0].tenant_id, userId: rows[0].user_id, role: rows[0].role };
}

const rank: Record<Role, number> = { device: 0, cashier: 1, storekeeper: 2, manager: 3, owner: 4 };

export function requireRole(ctx: Ctx, min: Role) {
  if (rank[ctx.role] < rank[min]) throw new HttpError(403, "forbidden", "Недостаточно прав");
}

export function canSeeCost(ctx: Ctx) {
  return rank[ctx.role] >= rank.storekeeper;
}
