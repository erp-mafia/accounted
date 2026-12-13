/**
 * The form both pay-import routes take: the file (PAXml or CSV) and the
 * person's choices so far (decisions, JSON). The file is decoded here with
 * the one decoder every file import reads Swedish files with
 * (lib/import/shared/encoding.ts); the rest is lib/salary/pay-import.
 */
import { z } from 'zod'
import { CreateSalaryPayTypeSchema } from '@/lib/api/schemas'
import { decodeFileContent } from '@/lib/import/shared/encoding'
import type { PayImportDecisions } from '@/lib/salary/pay-import/import'
import { PAY_FILE_MAX_BYTES } from '@/lib/salary/pay-import/read-file'

const DecisionsSchema = z
  .object({
    codes: z
      .record(
        z.string().min(1).max(40),
        z.union([
          z.object({ pay_type_id: z.string().uuid() }).strict(),
          z
            .object({
              create: CreateSalaryPayTypeSchema.pick({ code: true, name: true, item_type: true, default_unit_price: true }),
            })
            .strict(),
          z.object({ skip: z.literal(true) }).strict(),
        ]),
      )
      .optional(),
    employees: z
      .record(
        z.string().min(1).max(30),
        z.union([
          z.object({ employee_id: z.string().uuid(), save_number: z.boolean().default(true) }).strict(),
          z.object({ skip: z.literal(true) }).strict(),
        ]),
      )
      .optional(),
  })
  .strict()

export type PayImportForm =
  | { ok: true; text: string; filename: string | null; decisions: PayImportDecisions | undefined }
  | { ok: false; code: string; details?: Record<string, unknown> }

export async function readPayImportForm(request: Request): Promise<PayImportForm> {
  let form: FormData
  try {
    form = await request.formData()
  } catch {
    return { ok: false, code: 'PAY_IMPORT_NO_FILE' }
  }
  const file = form.get('file')
  if (!(file instanceof File) || file.size === 0) return { ok: false, code: 'PAY_IMPORT_NO_FILE' }
  if (file.size > PAY_FILE_MAX_BYTES) return { ok: false, code: 'PAY_IMPORT_FILE_TOO_LARGE', details: { max_bytes: PAY_FILE_MAX_BYTES } }

  let decisions: PayImportDecisions | undefined
  const raw = form.get('decisions')
  if (typeof raw === 'string' && raw.trim()) {
    let json: unknown
    try {
      json = JSON.parse(raw)
    } catch {
      return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'decisions', message: 'decisions is not JSON.' } }
    }
    const parsed = DecisionsSchema.safeParse(json)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      return { ok: false, code: 'VALIDATION_ERROR', details: { field: ['decisions', ...issue.path].join('.'), message: issue.message } }
    }
    decisions = parsed.data as PayImportDecisions
  }
  return { ok: true, text: decodeFileContent(await file.arrayBuffer()), filename: file.name || null, decisions }
}
