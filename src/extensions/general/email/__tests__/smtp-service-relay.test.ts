/**
 * The SMTP service against a relay on this machine, through the real
 * nodemailer: the errors here are the ones nodemailer builds from a real SMTP
 * session, so a nodemailer that reports a refusal or a lost reply in another
 * shape turns this red (smtp-service.test.ts builds the same shapes by hand).
 * The relay counts the messages it took: a retry as the platform sender may
 * follow a refusal, never a reply that did not arrive.
 */
import net from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/branding/service', () => ({ getBranding: () => ({ appName: 'Accounted' }) }))

import { SmtpEmailService, resetSmtpTransportForTests } from '../lib/smtp-service'
import { sendOutcome } from '@/lib/email/send-outcome'

const COMPANY = 'faktura@nordvik.se'
const PLATFORM = 'noreply@example.se'

interface Relay {
  port: number
  /** The senders of the messages the relay took, in order. */
  taken: string[]
  close(): Promise<void>
}

/**
 * A minimal SMTP relay: no TLS, no AUTH, no PIPELINING. `mailFrom` answers
 * MAIL FROM, `rcptTo` answers RCPT TO, `endOfData` answers the end of the message data or, with
 * 'drop', takes the message and closes the connection before its reply.
 */
function startRelay(script: {
  mailFrom?: (sender: string) => string
  rcptTo?: (recipient: string) => string
  endOfData?: (sender: string) => string
}): Promise<Relay> {
  const taken: string[] = []
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let buffer = ''
    let inData = false
    let sender = ''
    const reply = (line: string) => socket.write(`${line}\r\n`)
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n')
          if (end === -1) return
          buffer = buffer.slice(end + 5)
          inData = false
          const answer = script.endOfData?.(sender) ?? '250 2.0.0 Ok: queued'
          if (answer === 'drop' || answer.startsWith('2')) taken.push(sender)
          if (answer === 'drop') {
            socket.destroy()
            return
          }
          reply(answer)
          continue
        }
        const newline = buffer.indexOf('\r\n')
        if (newline === -1) return
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 2)
        const verb = line.toUpperCase()
        if (verb.startsWith('EHLO')) reply('250-relay.test\r\n250 8BITMIME')
        else if (verb.startsWith('HELO')) reply('250 relay.test')
        else if (verb.startsWith('MAIL FROM:')) {
          sender = /<([^>]*)>/.exec(line)?.[1] ?? ''
          reply(script.mailFrom?.(sender) ?? '250 2.1.0 Ok')
        } else if (verb.startsWith('RCPT TO:')) reply(script.rcptTo?.(/<([^>]*)>/.exec(line)?.[1] ?? '') ?? '250 2.1.5 Ok')
        else if (verb === 'DATA') {
          inData = true
          reply('354 End data with <CR><LF>.<CR><LF>')
        } else if (verb === 'RSET' || verb === 'NOOP') reply('250 2.0.0 Ok')
        else if (verb === 'QUIT') {
          socket.end('221 2.0.0 Bye\r\n')
          return
        } else reply('502 5.5.2 Error: command not recognized')
      }
    })
    reply('220 relay.test ESMTP')
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        taken,
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy()
            server.close(() => done())
          }),
      })
    })
  })
}

let relay: Relay | null = null

beforeEach(() => {
  resetSmtpTransportForTests()
})
afterEach(async () => {
  await relay?.close()
  relay = null
  vi.unstubAllEnvs()
})

async function useRelay(script: Parameters<typeof startRelay>[0]): Promise<Relay> {
  relay = await startRelay(script)
  vi.stubEnv('SMTP_HOST', '127.0.0.1')
  vi.stubEnv('SMTP_PORT', String(relay.port))
  vi.stubEnv('SMTP_SECURE', 'false')
  vi.stubEnv('SMTP_REQUIRE_TLS', 'false')
  vi.stubEnv('SMTP_USER', '')
  vi.stubEnv('SMTP_FROM_EMAIL', PLATFORM)
  return relay
}

function sendAsCompany() {
  return new SmtpEmailService().sendEmail({
    to: 'kund@example.se',
    subject: 'Faktura 1010',
    html: '<p>Hej</p>',
    text: 'Hej',
    fromName: 'Nordvik',
    from: { name: 'Nordvik Bygg AB', address: COMPANY },
    attachments: [{ filename: 'faktura-1010.pdf', content: Buffer.from('%PDF-1.4'), contentType: 'application/pdf' }],
  })
}

describe('SmtpEmailService against a relay', () => {
  it('sends once as the company sender when the relay takes it', async () => {
    const r = await useRelay({})
    const result = await sendAsCompany()
    expect(result).toMatchObject({ success: true, provider: 'smtp' })
    expect(r.taken).toEqual([COMPANY])
  })

  it('retries once as the platform sender after the relay refuses the company sender at MAIL FROM', async () => {
    const r = await useRelay({ mailFrom: (sender) => (sender === COMPANY ? '553 5.7.1 Sender address rejected: not owned by user' : '250 2.1.0 Ok') })
    const result = await sendAsCompany()
    expect(result).toMatchObject({ success: true, provider: 'smtp' })
    expect(r.taken).toEqual([PLATFORM])
  })

  it('retries once as the platform sender after the relay refuses the message at the end of the data', async () => {
    const r = await useRelay({
      endOfData: (sender) => (sender === COMPANY ? '550 5.7.60 SMTP; Client does not have permissions to send as this sender' : '250 2.0.0 Ok: queued'),
    })
    const result = await sendAsCompany()
    expect(result).toMatchObject({ success: true, provider: 'smtp' })
    expect(r.taken).toEqual([PLATFORM])
  })

  it('never resends when the relay took the message and its reply was lost: the outcome is unknown', async () => {
    // A resend would be taken: only the reply to the company sender's message is lost.
    const r = await useRelay({ endOfData: (sender) => (sender === COMPANY ? 'drop' : '250 2.0.0 Ok: queued') })
    const result = await sendAsCompany()
    expect(r.taken).toEqual([COMPANY])
    expect(result).toMatchObject({ success: false, provider: 'smtp', outcomeUnknown: true })
  })

  it('does not report a send as made when the relay took it for only some recipients: the outcome is unknown', async () => {
    // The customer's address is refused at RCPT TO, the copy is taken: the
    // relay takes the message for the copy alone, and nodemailer resolves.
    const r = await useRelay({ rcptTo: (recipient) => (recipient === 'kund@example.se' ? '550 5.1.1 User unknown' : '250 2.1.5 Ok') })
    const result = await new SmtpEmailService().sendEmail({
      to: 'kund@example.se',
      cc: 'kopia@nordvik.se',
      subject: 'Faktura 1010',
      html: '<p>Hej</p>',
      text: 'Hej',
    })
    expect(r.taken).toEqual([PLATFORM])
    expect(result).toMatchObject({ success: false, provider: 'smtp', outcomeUnknown: true })
    expect(sendOutcome(result)).toBe('unknown')
    expect(result.error).toContain('1 of 2')
  })

  it('reads a partial acceptance of the retry as the platform sender as unknown too', async () => {
    const r = await useRelay({
      mailFrom: (sender) => (sender === COMPANY ? '553 5.7.1 Sender address rejected: not owned by user' : '250 2.1.0 Ok'),
      rcptTo: (recipient) => (recipient === 'kund@example.se' ? '550 5.1.1 User unknown' : '250 2.1.5 Ok'),
    })
    const result = await new SmtpEmailService().sendEmail({
      to: 'kund@example.se',
      cc: 'kopia@nordvik.se',
      subject: 'Faktura 1010',
      html: '<p>Hej</p>',
      text: 'Hej',
      fromName: 'Nordvik',
      from: { name: 'Nordvik Bygg AB', address: COMPANY },
    })
    expect(r.taken).toEqual([PLATFORM])
    expect(result).toMatchObject({ success: false, provider: 'smtp', outcomeUnknown: true })
  })

  it('reports nothing sent when the relay refuses both senders', async () => {
    const r = await useRelay({ mailFrom: () => '550 5.7.1 Relaying denied' })
    const result = await sendAsCompany()
    expect(result).toMatchObject({ success: false, provider: 'smtp', outcomeUnknown: false })
    expect(r.taken).toEqual([])
  })
})
