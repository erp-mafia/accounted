/** What a request answered. `lost`: nothing that can be read came back, and the server may have done its work. */
export interface Answer<T> {
  ok: boolean
  status: number
  result: Partial<T>
  lost: boolean
}

/**
 * A request's answer; never throws. With no connection, or a page from the
 * platform in place of ours, a write may have gone through: that is not a
 * refusal. The caller says so and where to look, or the person does it twice.
 *
 *   const { ok, status, result, lost } = await answerOf(fetch(url, { method: 'POST' }))
 */
export async function answerOf<T = unknown>(request: Promise<Response>): Promise<Answer<T>> {
  const res = await request.catch(() => null) // no connection: lost, said by the caller
  const body = (await res?.json().catch(() => null)) as Partial<T> | null | undefined
  const lost = !body && (!res || res.ok || res.status >= 500)
  return { ok: res?.ok === true && !lost, status: res?.status ?? 0, result: body ?? {}, lost }
}
