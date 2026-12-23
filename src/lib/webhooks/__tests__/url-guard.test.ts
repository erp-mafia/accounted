/**
 * Which addresses an outbound request may be sent to. One address can be
 * written in several ways (::ffff:10.0.0.4 is ::ffff:a00:4), so every way of
 * writing it is held to the same answer.
 */
import { describe, expect, it } from 'vitest'
import { validateWebhookUrl } from '../url-guard'

const noRecords = async (): Promise<string[]> => {
  throw Object.assign(new Error('no records'), { code: 'ENODATA' })
}

/** The guard's answer for a hostname whose one record is this address. */
async function answerFor(address: string): Promise<string> {
  const record = async (): Promise<string[]> => [address]
  const resolvers = address.includes(':') ? { resolve4: noRecords, resolve6: record } : { resolve4: record, resolve6: noRecords }
  const result = await validateWebhookUrl('https://receiver.example/hook', resolvers as unknown as Parameters<typeof validateWebhookUrl>[1])
  return result.ok ? 'public' : result.reason
}

describe('validateWebhookUrl: the address behind the hostname', () => {
  it.each([
    ['93.184.215.14', 'public'],
    ['172.32.0.1', 'public'],
    ['100.128.0.1', 'public'],
    ['127.0.0.1', 'loopback_address'],
    ['0.0.0.0', 'loopback_address'],
    ['10.0.0.4', 'private_address'],
    ['172.31.255.255', 'private_address'],
    ['192.168.1.1', 'private_address'],
    ['100.64.0.1', 'cgnat_address'],
    ['169.254.1.1', 'link_local_address'],
    ['169.254.169.254', 'metadata_address'],
    ['198.18.0.1', 'private_address'],
    ['224.0.0.1', 'private_address'],
    ['255.255.255.255', 'private_address'],
  ])('IPv4 %s is %s', async (address, expected) => {
    expect(await answerFor(address)).toBe(expected)
  })

  it.each([
    ['2606:4700:4700::1111', 'public'],
    ['::1', 'loopback_address'],
    ['0:0:0:0:0:0:0:1', 'loopback_address'],
    ['::', 'loopback_address'],
    ['fd12:3456:789a::1', 'private_address'],
    ['fe80::1', 'link_local_address'],
    ['fe80::1%eth0', 'link_local_address'],
    ['ff02::1', 'private_address'],
    ['fec0::1', 'private_address'],
  ])('IPv6 %s is %s', async (address, expected) => {
    expect(await answerFor(address)).toBe(expected)
  })

  it.each([
    ['93.184.215.14', '5db8:d70e', 'public'],
    ['127.0.0.1', '7f00:1', 'loopback_address'],
    ['10.0.0.4', 'a00:4', 'private_address'],
    ['169.254.169.254', 'a9fe:a9fe', 'metadata_address'],
  ])('an IPv6 address that stands for %s is judged as it, however it is written', async (dotted, hex, expected) => {
    // IPv4-mapped, as a resolver and as a URL writes it, then NAT64.
    for (const address of [`::ffff:${dotted}`, `::ffff:${hex}`, `0:0:0:0:0:ffff:${hex}`, `64:ff9b::${dotted}`, `64:ff9b::${hex}`]) {
      expect([address, await answerFor(address)]).toEqual([address, expected])
    }
  })

  it('never takes a tunnel address, or a form it does not know, as public', async () => {
    for (const address of ['2002:a00:4::1', '2001:0:a00:4::1', '::a00:4', '64:ff9b:1::a00:4', 'not:an:address']) {
      expect([address, await answerFor(address)]).toEqual([address, 'private_address'])
    }
  })

  it('refuses a hostname when any one of its records is not public', async () => {
    const result = await validateWebhookUrl('https://receiver.example/hook', {
      resolve4: async () => ['93.184.215.14', '10.0.0.4'],
      resolve6: noRecords,
    } as unknown as Parameters<typeof validateWebhookUrl>[1])
    expect(result).toMatchObject({ ok: false, reason: 'private_address' })
  })
})
