import { z } from 'zod'
import type { EndpointDefinition } from './registry'

/**
 * The spec fields a read-only PDF download shares (GET, no dry run, a
 * binary body): the example note, the risk and idempotency flags, and the
 * application/pdf response. The endpoint brings its own operation, path,
 * docs and scope.
 */
export function pdfDownloadSpec(
  scope: EndpointDefinition['scope'],
): Pick<EndpointDefinition, 'example' | 'scope' | 'risk' | 'idempotent' | 'reversible' | 'dryRunSupported' | 'response'> {
  return {
    example: { response: { _note: 'Returns application/pdf binary stream.' } },
    scope,
    risk: 'low',
    idempotent: true,
    reversible: false,
    dryRunSupported: false,
    response: {
      success: z.unknown(), // Marker: binary response, see contentType.
      contentType: 'application/pdf',
    },
  }
}
