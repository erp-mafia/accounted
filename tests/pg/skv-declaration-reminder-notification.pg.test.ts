import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { runAsServiceRole } from './setup'
import { seedCompany } from './fixtures'

// pg-real coverage for 20261215211500_notification_type_skv_declaration_reminder.sql:
// the notification_log claim behind the reminder before a momsdeklaration or
// AGI is due (src/extensions/general/skatteverket/lib/declaration-reminder.ts).
// Written as the service role, as the daily cron writes it. One claim per
// person and deadline, so a repeated or overlapping run never mails twice;
// another person about the same deadline, and other types, are not constrained.

async function claim(userId: string, companyId: string, deadlineKey: string, type = 'skv_declaration_reminder'): Promise<void> {
  await runAsServiceRole((client) =>
    client.query(
      `INSERT INTO public.notification_log (user_id, company_id, notification_type, reference_id, days_before, delivery_status)
       VALUES ($1, $2, $3, $4, 3, 'pending')`,
      [userId, companyId, type, deadlineKey],
    ),
  )
}

describe('notification_log skv_declaration_reminder claims', () => {
  it('admits the type and refuses a second claim for the same person and deadline (23505)', async () => {
    const { userId, companyId } = await seedCompany()
    const deadlineKey = randomUUID()

    await claim(userId, companyId, deadlineKey)

    await expect(claim(userId, companyId, deadlineKey)).rejects.toMatchObject({ code: '23505' })
  })

  it('lets another member be reminded of the same deadline, and the same person of another deadline', async () => {
    const { userId, companyId } = await seedCompany()
    const { userId: colleague } = await seedCompany()
    const deadlineKey = randomUUID()

    await claim(userId, companyId, deadlineKey)
    await expect(claim(colleague, companyId, deadlineKey)).resolves.toBeUndefined()
    await expect(claim(userId, companyId, randomUUID())).resolves.toBeUndefined()
  })

  it('keeps the types admitted before it, and leaves their own claims alone', async () => {
    const { userId, companyId } = await seedCompany()
    const reference = randomUUID()

    await claim(userId, companyId, reference)
    await expect(claim(userId, companyId, reference, 'payment_failed')).resolves.toBeUndefined()
    await expect(claim(userId, companyId, reference, 'invoice_due')).resolves.toBeUndefined()
    await expect(claim(userId, companyId, reference, 'invoice_due')).resolves.toBeUndefined()
  })

  it('lets the service role settle a claim to sent, or remove it for a retry', async () => {
    const { userId, companyId } = await seedCompany()
    const sent = randomUUID()
    const refused = randomUUID()
    await claim(userId, companyId, sent)
    await claim(userId, companyId, refused)

    const rows = await runAsServiceRole(async (client) => {
      await client.query(
        `UPDATE public.notification_log SET delivery_status = 'sent', sent_at = now()
          WHERE user_id = $1 AND notification_type = 'skv_declaration_reminder' AND reference_id = $2`,
        [userId, sent],
      )
      await client.query(
        `DELETE FROM public.notification_log WHERE user_id = $1 AND notification_type = 'skv_declaration_reminder' AND reference_id = $2`,
        [userId, refused],
      )
      const { rows } = await client.query<{ reference_id: string; delivery_status: string }>(
        `SELECT reference_id, delivery_status FROM public.notification_log WHERE user_id = $1 AND notification_type = 'skv_declaration_reminder'`,
        [userId],
      )
      return rows
    })

    expect(rows).toEqual([{ reference_id: sent, delivery_status: 'sent' }])
    await expect(claim(userId, companyId, refused)).resolves.toBeUndefined()
  })
})
