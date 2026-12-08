import { describe, expect, it } from 'vitest'
import { clientReactFor } from './react-pdf'

const MODULES = 'file:///repo/node_modules'

describe("react-pdf's React in the simulated build", () => {
  it("sends react-pdf's imports of React to the client build", () => {
    const reconciler = `${MODULES}/@react-pdf/reconciler/lib/reconciler-33.js`
    expect(clientReactFor(reconciler, { url: `${MODULES}/react/react.react-server.js` }).url).toBe(`${MODULES}/react/index.js`)
    expect(clientReactFor(reconciler, { url: `${MODULES}/react/jsx-runtime.react-server.js` }).url).toBe(`${MODULES}/react/jsx-runtime.js`)
  })

  it('leaves every other module on the server build', () => {
    const resolved = { url: `${MODULES}/react/react.react-server.js` }
    expect(clientReactFor('file:///repo/src/lib/bokslut/arsredovisning/arsredovisning-pdf.tsx', resolved)).toBe(resolved)
    expect(clientReactFor(undefined, resolved)).toBe(resolved)
  })

  it('leaves what react-pdf imports besides React alone', () => {
    const resolved = { url: `${MODULES}/scheduler/index.js` }
    expect(clientReactFor(`${MODULES}/@react-pdf/reconciler/lib/index.js`, resolved)).toBe(resolved)
  })
})
