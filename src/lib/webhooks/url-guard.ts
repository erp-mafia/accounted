/**
 * Webhook URL safety guard.
 *
 * SSRF mitigation for the dispatcher: a webhook receiver URL is supplied by
 * the caller, and the dispatcher POSTs HMAC-signed payloads to it from the
 * Vercel function's network position. Without validation, a malicious
 * caller could direct the dispatcher at internal addresses (cloud metadata
 * endpoints at 169.254.169.254, kube-internal services at 10.x, loopback,
 * etc.) and exfiltrate signed payloads or probe internal infrastructure.
 *
 * Two-layer defense:
 *   1. At create / update time the v1 routes call `assertSafeWebhookUrl`
 *      and reject the request with VALIDATION_ERROR if the URL fails.
 *   2. At dispatch time the dispatcher calls the same helper before each
 *      HTTP request: DNS records can change between creation and
 *      dispatch (rebind attacks, DNS hijack), so the create-time check
 *      alone is insufficient.
 *
 * Errors carry a stable `reason` string so the route can surface a
 * structured details object and the dispatcher can stamp it on the
 * delivery's error column.
 */

import { promises as dns } from 'node:dns'
import { BlockList, isIP } from 'node:net'

export type WebhookUrlValidationReason =
  | 'invalid_url'
  | 'non_https_scheme'
  | 'dns_lookup_failed'
  | 'no_dns_records'
  | 'private_address'
  | 'loopback_address'
  | 'link_local_address'
  | 'cgnat_address'
  | 'metadata_address'

export interface WebhookUrlValidationError {
  ok: false
  reason: WebhookUrlValidationReason
  detail: string
}

export interface WebhookUrlValidationOk {
  ok: true
  hostname: string
  /** All A/AAAA records resolved at validation time. Every entry is publicly routable. */
  resolvedAddresses: string[]
}

export type WebhookUrlValidationResult = WebhookUrlValidationOk | WebhookUrlValidationError

/**
 * Validate that the URL is HTTPS and that EVERY A/AAAA record for the
 * hostname resolves to a publicly-routable address. Returns a
 * discriminated result rather than throwing so call sites can surface a
 * clean validation error envelope.
 *
 * Multi-record enumeration (vs single dns.lookup) closes a round-robin
 * DNS bypass: a hostname with two A records [public, private] returns
 * either non-deterministically per call. Single-lookup validation could
 * return the public IP at create time and the private IP at dispatch
 * time. Resolving ALL records and rejecting if ANY is unsafe forecloses
 * that path. A separate DNS-rebinding window (between dispatch-time
 * validation and the actual fetch) remains; closing that requires a
 * custom HTTPS agent that pins the resolved IP: tracked for follow-up.
 */
export async function validateWebhookUrl(
  rawUrl: string,
  opts?: { resolve4?: typeof dns.resolve4; resolve6?: typeof dns.resolve6 },
): Promise<WebhookUrlValidationResult> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { ok: false, reason: 'invalid_url', detail: 'URL did not parse.' }
  }

  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      reason: 'non_https_scheme',
      detail: `webhook_url must use https:// (got ${parsed.protocol}).`,
    }
  }

  const resolve4 = opts?.resolve4 ?? dns.resolve4
  const resolve6 = opts?.resolve6 ?? dns.resolve6

  // Resolve A and AAAA in parallel. Each returns an array of address
  // strings or throws ENODATA / ENOTFOUND when there are no records of
  // that family. Treat a per-family ENODATA as "no records" rather than
  // a hard failure: the other family may still resolve.
  const [v4Result, v6Result] = await Promise.allSettled([
    resolve4(parsed.hostname),
    resolve6(parsed.hostname),
  ])

  const addresses: string[] = []
  let hardFailure: Error | null = null
  for (const r of [v4Result, v6Result]) {
    if (r.status === 'fulfilled') {
      addresses.push(...r.value)
    } else {
      const code = (r.reason as { code?: string } | null)?.code
      // ENODATA / ENOTFOUND for one family is normal (e.g. v6-only or
      // v4-only host). Other errors (server failure, timeout) propagate.
      if (code !== 'ENODATA' && code !== 'ENOTFOUND') {
        hardFailure = r.reason instanceof Error ? r.reason : new Error(String(r.reason))
      }
    }
  }

  if (addresses.length === 0) {
    return {
      ok: false,
      reason: hardFailure ? 'dns_lookup_failed' : 'no_dns_records',
      detail: hardFailure
        ? `DNS lookup failed for ${parsed.hostname}: ${hardFailure.message}`
        : `No A/AAAA records for ${parsed.hostname}.`,
    }
  }

  for (const address of addresses) {
    const classification = classifyAddress(address)
    if (classification !== 'public') {
      return {
        ok: false,
        reason: classification,
        detail: `Resolved address ${address} for ${parsed.hostname} is not publicly routable (${classification}).`,
      }
    }
  }

  return { ok: true, hostname: parsed.hostname, resolvedAddresses: addresses }
}

type AddressClass =
  | 'public'
  | 'loopback_address'
  | 'private_address'
  | 'link_local_address'
  | 'cgnat_address'
  | 'metadata_address'

/**
 * The address ranges no request is sent to, by the reason given; the first
 * match names it. They are the ones IANA's special-purpose registries
 * (iana-ipv4-special-registry, iana-ipv6-special-registry) do not call
 * globally reachable, and multicast. They are compared as numbers
 * (BlockList), never as text: one address can be written in several ways,
 * and a way of writing it that the check does not know must not read as
 * public.
 */
const REFUSED_RANGES: ReadonlyArray<readonly [Exclude<AddressClass, 'public'>, readonly string[]]> = [
  // The cloud metadata endpoint (AWS, GCP, Azure, Hetzner), named before the link-local range it is in.
  ['metadata_address', ['169.254.169.254/32']],
  ['link_local_address', ['169.254.0.0/16', 'fe80::/10']],
  // 0.0.0.0 and :: reach the machine itself; the rest of 0.0.0.0/8 is "this network".
  ['loopback_address', ['127.0.0.0/8', '0.0.0.0/8', '::1/128', '::/128']],
  ['cgnat_address', ['100.64.0.0/10']],
  ['private_address', ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']],
  // Protocol assignments (Teredo among them), benchmarking, and 6to4 with its relays: with Teredo, a tunnel to an IPv4 address.
  ['private_address', ['192.0.0.0/24', '2001::/23', '198.18.0.0/15', '2002::/16', '192.88.99.0/24']],
  // Documentation.
  ['private_address', ['192.0.2.0/24', '198.51.100.0/24', '203.0.113.0/24', '2001:db8::/32', '3fff::/20']],
  // Multicast, reserved and broadcast.
  ['private_address', ['224.0.0.0/4', '240.0.0.0/4']],
]

/**
 * The IPv6 addresses that can be public: global unicast, and those that stand
 * for an IPv4 address (IPv4-mapped, and NAT64, which a DNS64 resolver answers
 * with), judged by that address. Unique local, multicast and the rest are not.
 */
const PUBLIC_IPV6_RANGES = ['2000::/3', '::ffff:0:0/96', '64:ff9b::/96']

/**
 * The ranges as one list. An IPv4 range goes in as NAT64 writes it too;
 * BlockList itself holds an IPv4-mapped address to the IPv4 ranges.
 */
function rangeList(ranges: readonly string[]): BlockList {
  const list = new BlockList()
  for (const range of ranges) {
    const [net, bits] = range.split('/')
    if (isIP(net) === 6) {
      list.addSubnet(net, Number(bits), 'ipv6')
    } else {
      list.addSubnet(net, Number(bits), 'ipv4')
      list.addSubnet(`64:ff9b::${net}`, 96 + Number(bits), 'ipv6')
    }
  }
  return list
}

const REFUSED = REFUSED_RANGES.map(([reason, ranges]) => ({ reason, list: rangeList(ranges) }))
const PUBLIC_IPV6 = rangeList(PUBLIC_IPV6_RANGES)

/**
 * The safety class of an IPv4 or IPv6 address. 'public' only for an address
 * outside every refused range and, for IPv6, inside one that can be public;
 * anything that is no address at all is refused like a private one.
 */
function classifyAddress(address: string): AddressClass {
  const family = isIP(address) === 4 ? 'ipv4' : 'ipv6'
  for (const { reason, list } of REFUSED) if (list.check(address, family)) return reason
  return family === 'ipv4' || PUBLIC_IPV6.check(address, family) ? 'public' : 'private_address'
}
