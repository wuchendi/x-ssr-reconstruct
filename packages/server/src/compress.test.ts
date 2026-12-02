import { randomBytes } from 'node:crypto'
import { brotliDecompressSync, constants, createBrotliDecompress, createGunzip, gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { createFlushingCompressor, negotiateEncoding } from './compress.ts'

describe('negotiateEncoding', () => {
  it.each([
    ['gzip, deflate, br', 'br'],
    ['gzip, deflate', 'gzip'],
    ['br;q=0, gzip', 'gzip'],
    ['gzip;q=0', null],
    ['identity', null],
    [undefined, null],
    ['*', 'br'],
  ])('%s -> %s', (header, expected) => {
    expect(negotiateEncoding(header)).toBe(expected)
  })
})

describe('createFlushingCompressor', () => {
  it.each([
    ['br', brotliDecompressSync],
    ['gzip', gunzipSync],
  ] as const)('round-trips %s', async (encoding, decompress) => {
    const z = createFlushingCompressor(encoding)
    const out: Buffer[] = []
    z.on('data', (d: Buffer) => out.push(d))
    const done = new Promise((r) => z.on('end', r))
    z.write('<!DOCTYPE html><body>shell')
    z.write('<div>boundary</div></body></html>')
    z.end()
    await done
    expect(decompress(Buffer.concat(out)).toString()).toBe(
      '<!DOCTYPE html><body>shell<div>boundary</div></body></html>',
    )
  })

  // Streaming must survive compression: once the writer pauses, everything
  // written so far is decodable before the stream ends.
  it.each([
    ['br', createBrotliDecompress],
    ['gzip', createGunzip],
  ] as const)('%s: the first chunk is decodable before the stream ends', async (encoding, createDecompress) => {
    const z = createFlushingCompressor(encoding)
    const d = createDecompress()
    z.pipe(d)
    const firstText = new Promise<string>((resolve) => d.once('data', (b: Buffer) => resolve(b.toString())))
    z.write('<!DOCTYPE html><body>shell')
    await expect(firstText).resolves.toBe('<!DOCTYPE html><body>shell')
    z.end('</body></html>')
  })
})

describe('createFlushingCompressor flushing', () => {
  // React writes a whole cycle in one go, in views of up to 4 KB. Flushing the
  // compressor after each of them costs ratio and packets for nothing: only
  // the end of the burst has to reach the browser right away.
  // Decode what has arrived so far, without the end of the stream.
  it.each([
    ['br', (b: Buffer) => brotliDecompressSync(b, { finishFlush: constants.BROTLI_OPERATION_FLUSH })],
    ['gzip', (b: Buffer) => gunzipSync(b, { finishFlush: constants.Z_SYNC_FLUSH })],
  ] as const)('%s: flushes a burst of writes once, at its end', async (encoding, decodeSoFar) => {
    const z = createFlushingCompressor(encoding)
    const out: Buffer[] = []
    z.on('data', (d: Buffer) => out.push(d))
    const html = Array.from({ length: 50 }, (_, i) => `<article><p>post ${i}</p></article>`)
    for (const part of html) z.write(part)
    await new Promise((r) => setTimeout(r, 50))
    const pending = out.length
    expect(decodeSoFar(Buffer.concat(out)).toString()).toBe(html.join(''))
    expect(pending).toBeLessThan(5)
    z.end()
  })
})

describe('createFlushingCompressor backpressure', () => {
  // React pauses on write() === false and resumes on 'drain'; compression
  // must pass both through.
  it.each(['br', 'gzip'] as const)('%s: signals a slow reader, then drains once it reads', async (encoding) => {
    const z = createFlushingCompressor(encoding)
    let full = false
    for (let i = 0; i < 64 && !full; i++) {
      full = !z.write(randomBytes(4096)) // incompressible
      await new Promise((r) => setImmediate(r))
    }
    expect(full).toBe(true)
    const drained = new Promise((r) => z.once('drain', r))
    z.resume()
    await expect(drained).resolves.toBeUndefined()
    z.destroy()
  })
})
