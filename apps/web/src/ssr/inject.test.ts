import { describe, expect, it } from 'vitest'
import { ResponseInjector } from './inject.ts'

// Drive the injector the way React's Fizz writer does: write() any number of
// times, then flush() at the end of each flush cycle.
function run(steps: Array<{ write?: string; data?: [string, string]; flush?: true }>, nonce?: string): string {
  const inj = new ResponseInjector(nonce)
  const out: Buffer[] = []
  inj.on('data', (c: Buffer) => out.push(c))
  for (const s of steps) {
    if (s.data) inj.pushResponse(...s.data)
    if (s.write) inj.write(s.write)
    if (s.flush) inj.flush()
  }
  inj.end()
  return Buffer.concat(out).toString()
}

const script = (key: string, json: string) =>
  `<script type="application/json" data-rr="${key}">${json}</script><script>__rr.p()</script>`

describe('ResponseInjector', () => {
  it('never splices inside a cycle: data waits for the flush point', () => {
    const html = run([
      { data: ['A:{}', '{"a":1}'] },
      { write: '<!DOCTYPE html><html><body><di' },
      { write: 'v>shell</div>', flush: true },
    ])
    expect(html).toBe(`<!DOCTYPE html><html><body><div>shell</div>${script('A:{}', '{"a":1}')}`)
  })

  it('puts responses after the shell, never before <!DOCTYPE html>', () => {
    const html = run([{ data: ['A:{}', '{}'] }, { write: '<!DOCTYPE html><body>shell', flush: true }])
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true)
  })

  it('puts responses before the boundary that renders them', () => {
    const html = run([
      { write: '<!DOCTYPE html><body>shell', flush: true },
      { data: ['B:{}', '{"b":2}'] },
      { write: '<div hidden id="S:0">boundary</div>', flush: true },
    ])
    expect(html.indexOf('data-rr="B:{}"')).toBeLessThan(html.indexOf('id="S:0"'))
  })

  // A shell that is the whole document (e.g. a 404 profile) already ends with
  // </body></html>: data must not land after </html>.
  it('keeps responses inside <body> when the shell is the whole document', () => {
    const html = run([{ data: ['A:{}', '{}'] }, { write: '<!DOCTYPE html><body>404</body></html>', flush: true }])
    expect(html.endsWith(`${script('A:{}', '{}')}</body></html>`)).toBe(true)
  })

  it('escapes </script> and U+2028/2029 in response text', () => {
    const html = run([
      { write: '<!DOCTYPE html><body>', flush: true },
      { data: ['A:{}', JSON.stringify({ t: '</script><b>\u2028\u2029' })] },
      { write: 'x', flush: true },
    ])
    expect(html).not.toContain('</script><b>')
    expect(html).toContain('\\u003c/script>\\u003cb>\\u2028\\u2029')
  })

  it('escapes the key attribute', () => {
    const html = run([
      { write: '<body>', flush: true },
      { data: ['Q:{"s":"a\\"b<"}', '{}'] },
      { write: 'x', flush: true },
    ])
    expect(html).toContain('data-rr="Q:{&quot;s&quot;:&quot;a\\&quot;b&lt;&quot;}"')
  })

  it('puts the CSP nonce on the executable script, not on the JSON data block', () => {
    const html = run([{ write: '<body>', flush: true }, { data: ['A:{}', '{}'] }, { write: 'x', flush: true }], 'n0nce')
    expect(html).toContain('<script nonce="n0nce">__rr.p()</script>')
    expect(html).toContain('<script type="application/json" data-rr="A:{}">')
  })

  // React calls flush() synchronously at the end of a cycle, even when writes
  // are still queued behind a slow reader. The flush point is where React's
  // bytes end, not where the injector has got to.
  it('keeps the flush point in order when writes queue behind a slow reader', async () => {
    const inj = new ResponseInjector()
    const big = 'x'.repeat(50_000)
    inj.write('<!DOCTYPE html><html><body>shell')
    inj.flush()
    inj.write(`<div id="S:0">${big}`)
    inj.write(big)
    inj.write(`${big}<sp`)
    inj.write('an>end</span></div>')
    inj.flush()
    inj.pushResponse('A:{}', '{}') // a network callback, after the cycle
    inj.write('<div id="S:1">next</div>')
    inj.flush()
    inj.end()
    const html = await readAll(inj)
    expect(html).toContain(`<span>end</span></div>${script('A:{}', '{}')}<div id="S:1">`)
  })
})

async function readAll(stream: ResponseInjector): Promise<string> {
  const out: Buffer[] = []
  for await (const c of stream) out.push(c)
  return Buffer.concat(out).toString()
}

// Seeded, so a failure names a reproducible case.
function prng(seed: number) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const DOC_END = '</body></html>'
const DATA_RE = /<script type="application\/json" data-rr="K(\d+)">\{\}<\/script><script>__rr\.p\(\)<\/script>/g

// React's side, randomised: cycles cut into writes at arbitrary bytes (mid-tag
// included), responses arriving between cycles (a cycle is written
// synchronously, so never inside one), and a reader that either keeps up or
// stalls and catches up at random points, so writes queue behind it.
async function fuzzOnce(seed: number) {
  const rand = prng(seed)
  const int = (n: number) => Math.floor(rand() * n)
  const boundaries = int(5)
  const cycles = [`<!DOCTYPE html><html><body><main>shell</main>${boundaries ? '' : DOC_END}`]
  for (let i = 0; i < boundaries; i++) {
    const body = '<p class="t">a<b>c</b></p>'.repeat(1 + int(rand() < 0.3 ? 8000 : 40))
    cycles.push(`<div hidden id="S:${i}">${body}</div><script>$RC("B:${i}","S:${i}")</script>`)
  }
  cycles[cycles.length - 1] += boundaries ? DOC_END : ''

  const inj = new ResponseInjector()
  const flowing = rand() < 0.3
  const out: Buffer[] = []
  if (flowing) inj.on('data', (c: Buffer) => out.push(c))
  const catchUp = async () => {
    for (let c = inj.read(); c !== null; c = inj.read()) out.push(c)
    await new Promise((r) => setImmediate(r))
  }

  // key -> latest offset in the document (without data) where it may appear:
  // the cycle boundary right after it arrived. A stalled reader can deliver it
  // at an earlier boundary still queued, which is equally safe.
  const expected = new Map<string, number>()
  let key = 0
  const respond = (at: number) => {
    for (let n = int(3); n > 0; n--) {
      inj.pushResponse(`K${key}`, '{}')
      expected.set(String(key++), at)
    }
  }
  const docLength = cycles.join('').length
  const shellEnd = boundaries ? cycles[0].length : docLength - DOC_END.length
  const flushPoints = new Set([docLength - DOC_END.length])
  let offset = 0
  respond(shellEnd) // before the shell
  for (const [i, cycle] of cycles.entries()) {
    let at = 0
    while (at < cycle.length) {
      const next = Math.min(cycle.length, at + 1 + int(rand() < 0.5 ? 64 : 9000))
      inj.write(cycle.slice(at, next))
      at = next
    }
    inj.flush()
    offset += cycle.length
    flushPoints.add(offset)
    if (!flowing && rand() < 0.5) await catchUp()
    if (i < cycles.length - 1 && i > 0) respond(offset)
    else if (i === 0 && boundaries) respond(offset)
  }
  inj.end()
  if (flowing) await new Promise((r) => inj.on('end', r))
  else for await (const c of inj) out.push(c)

  const html = Buffer.concat(out).toString()
  expect(html.replace(DATA_RE, ''), `seed ${seed}: document intact`).toBe(cycles.join(''))
  let removed = 0
  for (const m of html.matchAll(DATA_RE)) {
    const at = m.index - removed
    expect(flushPoints.has(at), `seed ${seed}: K${m[1]} at ${at}, not a flush point`).toBe(true)
    expect(at, `seed ${seed}: K${m[1]} after the shell`).toBeGreaterThanOrEqual(shellEnd)
    expect(at, `seed ${seed}: K${m[1]} before the boundary that renders it`).toBeLessThanOrEqual(
      expected.get(m[1]) ?? -1,
    )
    removed += m[0].length
  }
  expect([...html.matchAll(DATA_RE)].length, `seed ${seed}: every response delivered`).toBe(expected.size)
}

describe('ResponseInjector fuzz', () => {
  it('splices data only at flush points, whatever the write cuts and reader speed', async () => {
    for (let seed = 1; seed <= 300; seed++) await fuzzOnce(seed)
  })
})
