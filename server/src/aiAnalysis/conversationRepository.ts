import { and, desc, eq, sql } from 'drizzle-orm'
import { getDb, schema } from '../db'
import type { AiAgentConversation } from '../db/schema'
import type { ChatMessage } from './types'

/** 原子 append：用 Postgres jsonb `||` 拼接，不是整读整写，避免并发写同一条对话时互相覆盖 */
export async function appendMessage(conversationId: string, message: ChatMessage): Promise<void> {
  const db = getDb()
  await db
    .update(schema.aiAgentConversations)
    .set({
      messages: sql`coalesce(${schema.aiAgentConversations.messages}, '[]'::jsonb) || ${JSON.stringify([message])}::jsonb`,
      updatedAt: new Date(),
    })
    .where(eq(schema.aiAgentConversations.id, conversationId))
}

export async function createConversation(
  createdBy: string,
  firstMessage: ChatMessage,
): Promise<AiAgentConversation> {
  const db = getDb()
  const [row] = await db
    .insert(schema.aiAgentConversations)
    .values({ createdBy, title: firstMessage.content.slice(0, 60), messages: [firstMessage] })
    .returning()
  return row
}

export async function listConversations(
  createdBy: string,
  limit = 20,
  offset = 0,
): Promise<{ rows: AiAgentConversation[]; total: number }> {
  const db = getDb()
  const t = schema.aiAgentConversations
  const whereClause = eq(t.createdBy, createdBy)
  const boundedLimit = Math.min(Math.max(limit, 1), 100)
  const boundedOffset = Math.max(offset, 0)

  const rows = await db
    .select()
    .from(t)
    .where(whereClause)
    .orderBy(desc(t.updatedAt))
    .limit(boundedLimit)
    .offset(boundedOffset)

  const [countRow] = await db.select({ count: sql<number>`count(*)::int` }).from(t).where(whereClause)
  return { rows, total: countRow?.count ?? 0 }
}

/** 详情：二次校验 createdBy，不信任列表阶段已经过滤过 */
export async function getConversationById(
  id: string,
  createdBy: string,
): Promise<AiAgentConversation | null> {
  const db = getDb()
  const [row] = await db
    .select()
    .from(schema.aiAgentConversations)
    .where(and(eq(schema.aiAgentConversations.id, id), eq(schema.aiAgentConversations.createdBy, createdBy)))
    .limit(1)
  return row ?? null
}

export async function deleteConversation(id: string, createdBy: string): Promise<boolean> {
  const db = getDb()
  const deleted = await db
    .delete(schema.aiAgentConversations)
    .where(and(eq(schema.aiAgentConversations.id, id), eq(schema.aiAgentConversations.createdBy, createdBy)))
    .returning({ id: schema.aiAgentConversations.id })
  return deleted.length > 0
}
