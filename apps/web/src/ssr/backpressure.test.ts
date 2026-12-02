// A slow client must slow React down, not make the server buffer the page.
// React pauses when destination.write() returns false and resumes on
// 'drain'; the injector has to pass that signal through.
import { createElement, Suspense, use } from 'react'
import { renderToPipeableStream } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ResponseInjector } from './inject.ts'

const BOUNDARIES = 300
const BOUNDARY_BYTES = 5_000

// A page of many Suspense boundaries that all resolve right away: React
// would stream all of them (~1.5 MB) if nothing held it back.
const READY = Promise.resolve('x'.repeat(BOUNDARY_BYTES))
function Item({ i }: { i: number }) {
  return createElement('p', { id: `p${i}` }, use(READY))
}
function bigPage() {
  const items = Array.from({ length: BOUNDARIES }, (_, i) =>
    createElement(Suspense, { key: i, fallback: createElement('i', null, '…') }, createElement(Item, { i })),
  )
  return createElement('html', null, createElement('body', null, ...items))
}

const settle = () => new Promise((r) => setTimeout(r, 200))

describe('ResponseInjector backpressure', () => {
  it('stops React while the reader is behind, then streams the whole page once it reads', async () => {
    const injector = new ResponseInjector()
    let written = 0
    const write = injector.write.bind(injector)
    injector.write = ((chunk: Buffer, ...rest: unknown[]) => {
      written += chunk.length
      return write(chunk, ...(rest as []))
    }) as typeof injector.write
    // Where React's cycles end, in React's own bytes: the only offsets at
    // which data may appear.
    const flushPoints = new Set<number>()
    const flush = injector.flush.bind(injector)
    injector.flush = () => {
      flushPoints.add(written)
      flush()
    }

    const stream = renderToPipeableStream(bigPage(), {
      onShellReady() {
        stream.pipe(injector)
      },
    })

    // Nobody reads: React must stop after roughly the stream's buffer size,
    // not write the full page into memory.
    // Responses keep arriving while React is paused behind the reader.
    for (let i = 0; i < 3; i++) {
      injector.pushResponse(`Q${i}:{}`, '{}')
      await new Promise((r) => setTimeout(r, 50))
    }
    await settle()
    const writtenWhileStalled = written
    expect(writtenWhileStalled).toBeLessThan((BOUNDARIES * BOUNDARY_BYTES) / 4)

    // The reader catches up: everything arrives, complete.
    const chunks: Buffer[] = []
    for await (const chunk of injector) chunks.push(chunk)
    const html = Buffer.concat(chunks).toString()
    expect(html.endsWith('</body></html>')).toBe(true)
    expect(html.match(/<p id="p\d+">/g)?.length).toBe(BOUNDARIES)
    expect(written).toBeGreaterThan(BOUNDARIES * BOUNDARY_BYTES)

    // Each response sits at a cycle boundary, not inside React's bytes.
    // Offsets in bytes, as `written` counts them (the fallback … is 3 bytes).
    const data = /<script type="application\/json" data-rr="Q\d:\{\}">\{\}<\/script><script>__rr\.p\(\)<\/script>/g
    let removed = 0
    const at: number[] = []
    for (const m of html.matchAll(data)) {
      at.push(Buffer.byteLength(html.slice(0, m.index)) - removed)
      removed += m[0].length
    }
    expect(at).toHaveLength(3)
    for (const offset of at) expect(flushPoints).toContain(offset)
  })
})
