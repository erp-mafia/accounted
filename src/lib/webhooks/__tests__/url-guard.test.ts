/**
 * Which addresses an outbound request may be sent to. One address can be
 * written in several ways (::ffff:10.0.0.4 is ::ffff:a00:4), so every way of
 * writing it is held to the same answer.
 */
import { describe, expect, it } from 'vitest'
import { validateWebhookUrl } from '../url-guard'

type Resolvers = Parameters<typeof validateWebhookUrl>[1]

const noRecords = async (): Promise<string[]> => {
  throw Object.assign(new Error('no records'), { code: 'ENODATA' })
}

/** The guard's answer for a hostname whose one record is this address. */
async function answerFor(address: string): Promise<string> {
  const record = async (): Promise<string[]> => [address]
  const resolvers = address.includes(':') ? { resolve4: noRecords, resolve6: record } : { resolve4: record, resolve6: noRecords }
  const result = await validateWebhookUrl('https://receiver.example/hook', resolvers as unknown as Resolvers)
  return result.ok ? 'public' : result.reason
}

/** Each address with the guard's answer, so a failure names the address. */
const answers = (addresses: string[]) => Promise.all(addresses.map(async (address) => [address, await answerFor(address)]))
const all = (addresses: string[], answer: string) => addresses.map((address) => [address, answer])

describe('validateWebhookUrl: the address behind the hostname', () => {
  // The first and the last address of each range.
  it.each<[string, string, string[]]>([
    ['the machine itself', 'loopback_address', ['127.0.0.0', '127.255.255.255', '0.0.0.0', '0.255.255.255', '::1', '0:0:0:0:0:0:0:1', '::']],
    ['private networks', 'private_address', ['10.0.0.0', '10.255.255.255', '172.16.0.0', '172.31.255.255', '192.168.0.0', '192.168.255.255', 'fc00::', 'fdff:ffff::1']],
    ['carrier networks', 'cgnat_address', ['100.64.0.0', '100.127.255.255']],
    ['link-local addresses', 'link_local_address', ['169.254.0.0', '169.254.255.255', 'fe80::1', 'febf::1', 'fe80::1%eth0']],
    ['the cloud metadata endpoint', 'metadata_address', ['169.254.169.254']],
    ['protocol assignments and benchmarking', 'private_address', ['192.0.0.0', '192.0.0.255', '2001::1', '2001:1ff:ffff::1', '198.18.0.0', '198.19.255.255']],
    ['documentation', 'private_address', ['192.0.2.0', '192.0.2.255', '198.51.100.0', '198.51.100.255', '203.0.113.0', '203.0.113.255', '2001:db8::1', '2001:db8:ffff::1', '3fff::1', '3fff:fff::1']],
    ['multicast, reserved and broadcast', 'private_address', ['224.0.0.0', '239.255.255.255', '240.0.0.0', '255.255.255.255', 'ff02::1', 'fec0::1']],
    ['6to4, and forms that are no address', 'private_address', ['192.88.99.0', '192.88.99.255', '2002::1', '2002:a00:4::1', '2002:ffff::1', '::a00:4', '64:ff9b:1::a00:4', 'not:an:address', 'nonsense']],
  ])('refuses %s', async (_what, reason, addresses) => {
    expect(await answers(addresses)).toEqual(all(addresses, reason))
  })

  it('takes the addresses right outside those ranges as public', async () => {
    const outside = [
      '1.0.0.0', '9.255.255.255', '11.0.0.0', '100.63.255.255', '100.128.0.0', '126.255.255.255', '128.0.0.0',
      '169.253.255.255', '169.255.0.0', '172.15.255.255', '172.32.0.0', '191.255.255.255', '192.0.1.0', '192.0.3.0',
      '192.88.98.255', '192.88.100.0',
      '192.167.255.255', '192.169.0.0', '198.17.255.255', '198.20.0.0', '198.51.99.255', '198.51.101.0',
      '203.0.112.255', '203.0.114.0', '223.255.255.255',
      '2000::1', '2001:200::1', '2001:db7:ffff::1', '2001:db9::1', '2003::1', '3ffe:ffff::1', '3fff:1000::1',
    ]
    expect(await answers(outside)).toEqual(all(outside, 'public'))
  })

  it.each([
    ['93.184.215.14', '5db8:d70e', 'public'],
    ['127.0.0.1', '7f00:1', 'loopback_address'],
    ['10.0.0.4', 'a00:4', 'private_address'],
    ['169.254.169.254', 'a9fe:a9fe', 'metadata_address'],
  ])('judges an IPv6 address that stands for %s as it, however it is written', async (dotted, hex, expected) => {
    // IPv4-mapped, as a resolver and as a URL writes it, then NAT64.
    const written = [`::ffff:${dotted}`, `::ffff:${hex}`, `0:0:0:0:0:ffff:${hex}`, `64:ff9b::${dotted}`, `64:ff9b::${hex}`]
    expect(await answers(written)).toEqual(all(written, expected))
  })

  it('refuses a hostname when any one of its records is not public', async () => {
    const result = await validateWebhookUrl('https://receiver.example/hook', {
      resolve4: async () => ['93.184.215.14', '10.0.0.4'],
      resolve6: noRecords,
    } as unknown as Resolvers)
    expect(result).toMatchObject({ ok: false, reason: 'private_address' })
  })
})
