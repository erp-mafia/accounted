import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { findStageApproveConflict, generateApiKey, type ApiKeyScope } from '@/lib/auth/api-keys'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createServiceClient } from '@/lib/supabase/server'
import { findManageableKey } from '../find-manageable-key'

interface RotationResult {
  id: string
  key_prefix: string
  name: string
  scopes: ApiKeyScope[]
  mode: 'live' | 'test'
  created_at: string
  rate_limit_rpm: number
  unattended_commit_limit: number | null
  service_account_id: string | null
  company_ids: string[] | null
  read_only_company_ids: string[] | null
  sod_acknowledged_at: string | null
  sod_acknowledged_by: string | null
}

export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'api_key.rotate',
  async (_request, { user, supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params
    const { key: existing, error: lookupError } = await findManageableKey(supabase, id, companyId, user.id)
    if (lookupError) {
      log.error('api_key rotation lookup failed')
      return errorResponseFromCode('INTERNAL_ERROR', log, { requestId })
    }
    if (!existing) return errorResponseFromCode('NOT_FOUND', log, { requestId })

    const mode = existing.mode === 'test' ? 'test' : 'live'
    let secret = generateApiKey(mode)
    while (secret.prefix === existing.key_prefix) secret = generateApiKey(mode)
    const { key, hash, prefix } = secret
    const { data, error } = await createServiceClient().rpc('rotate_api_key', {
      p_old_id: id,
      p_actor: user.id,
      p_key_hash: hash,
      p_key_prefix: prefix,
    })

    if (error?.code === 'P0002') return errorResponseFromCode('NOT_FOUND', log, { requestId })
    if (error?.code === 'PT403' || error?.code === 'AK403') {
      return errorResponseFromCode('FORBIDDEN', log, {
        requestId,
        details: {
          reason: error.code === 'AK403' ? 'key_owner_required' : 'key_company_admin_required',
          company_id: existing.company_id,
        },
      })
    }
    if (error?.code === 'PT409') {
      return errorResponseFromCode('CONFLICT', log, {
        requestId,
        details: { reason: 'rotation_not_supported' },
      })
    }
    if (error || !data) {
      // Constraint errors can include the submitted hash in their details.
      log.error('api_key rotation failed', { code: error?.code })
      return errorResponseFromCode('INTERNAL_ERROR', log, { requestId })
    }

    const { sod_acknowledged_at, sod_acknowledged_by, ...replacement } = data as RotationResult
    log.info('api_key.rotated', { oldKeyId: id, newKeyId: replacement.id, actorId: user.id })
    if (sod_acknowledged_at) {
      log.warn('api_key.sod_acknowledged', {
        keyId: replacement.id,
        keyPrefix: replacement.key_prefix,
        conflictingScope: findStageApproveConflict(replacement.scopes),
        scopes: replacement.scopes,
        acknowledgedBy: sod_acknowledged_by,
        companyId: existing.company_id,
      })
    }
    return NextResponse.json({ data: { ...replacement, key } }, { headers: { 'Cache-Control': 'no-store' } })
  },
  { requireWrite: true, uuidParams: { id: 'NOT_FOUND' } },
)
