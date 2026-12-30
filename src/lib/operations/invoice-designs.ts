/**
 * Invoice design operations: the looks a company can give its invoices and
 * quotes besides the standard one in its settings. They are made in the app
 * (Inställningar > Fakturor), where the logo is uploaded and the result seen;
 * an integration lists them and names one on the invoices it creates. The
 * rules live in lib/invoices/invoice-designs.ts.
 */
import { z } from 'zod'
import { ListInvoiceDesignsQuerySchema } from '@/lib/api/schemas'
import { listInvoiceDesigns } from '@/lib/invoices/invoice-designs'
import { INVOICE_LAYOUTS, INVOICE_LOGO_SIZES } from '@/types'
import { defineOperation } from './types'

const Design = z.object({
  invoice_design_id: z.string().uuid(),
  name: z.string().describe('What the company calls it. Never printed.'),
  own_logo: z.boolean().describe('false: it prints the company\'s logo.'),
  show_logo: z.boolean(),
  logo_size: z.enum(INVOICE_LOGO_SIZES),
  primary_color: z.string(),
  accent_color: z.string(),
  font_family: z.string(),
  layout: z.enum(INVOICE_LAYOUTS),
  header_text: z.string().nullable(),
  footer_text: z.string().nullable(),
  archived: z.boolean(),
})

export const invoiceDesignsList = defineOperation({
  id: 'invoice-designs.list',
  kind: 'read',
  scope: 'invoices:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'List the looks the company\'s invoices and quotes can print in.',
    description:
      'Returns the invoice designs the company has added besides its standard look: logo, colours, font, layout, header and footer line. A company that runs two businesses under one organisation number has one for each. Send invoice_design_id on POST /invoices, PATCH /invoices/{id} or a recurring schedule to print in one. The company name, organisation number, address and payment details are the same on every design.',
    useWhen: 'The user names a business or a look the invoice should go out in, and you need its id.',
    doNotUseFor: 'The standard look (GET /settings: invoice_primary_color, invoice_layout and the like).',
    pitfalls: [
      'A company with only the standard look gets an empty list. The standard look has no id: it is invoice_design_id null.',
      'Designs are added and changed in the app, under Inställningar > Fakturor > Fakturamallar.',
    ],
    example: {
      response: {
        data: {
          designs: [
            {
              invoice_design_id: '4c2e…',
              name: 'Webbutiken',
              own_logo: true,
              show_logo: true,
              logo_size: 'standard',
              primary_color: '#1f4d3a',
              accent_color: '#666666',
              font_family: 'Helvetica',
              layout: 'centered',
              header_text: null,
              footer_text: 'www.example.com',
              archived: false,
            },
          ],
        },
        meta: { request_id: 'req_…', api_version: '2026-05-12' },
      },
    },
  },
  input: ListInvoiceDesignsQuerySchema,
  output: z.object({ designs: z.array(Design) }),
  http: { method: 'GET', path: '/api/v1/companies/:companyId/invoice-designs' },
  mcp: {
    name: 'gnubok_list_invoice_designs',
    title: 'List Invoice Designs',
    description:
      'List the looks (logo, colours, font, layout) the company\'s invoices and quotes can print in besides the standard one, with the invoice_design_id to send when creating or updating an invoice.',
    keywords: ['fakturadesign', 'fakturamall', 'fakturamallar', 'utseende', 'logotyp', 'template', 'branding'],
  },
  run: async (ctx, input) => {
    const outcome = await listInvoiceDesigns(ctx, input)
    if (!outcome.ok || outcome.dryRun) return outcome
    return {
      ok: true,
      data: {
        designs: outcome.data.designs.map((design) => ({
          invoice_design_id: design.id,
          name: design.name,
          own_logo: design.logo_url !== null,
          show_logo: design.show_logo,
          logo_size: design.logo_size,
          primary_color: design.primary_color,
          accent_color: design.accent_color,
          font_family: design.font_family,
          layout: design.layout,
          header_text: design.header_text,
          footer_text: design.footer_text,
          archived: design.archived_at !== null,
        })),
      },
    }
  },
})
