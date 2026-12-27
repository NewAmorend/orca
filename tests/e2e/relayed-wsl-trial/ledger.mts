/** What was typed against what the host's file holds. Nothing here knows how Orca sends keys. */
export type Verdict = {
  lost: number
  doubled: number
  moved: number
  foreign: number
  where: string
}
const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
/** Neighbouring keys always differ and follow a known order, so one missing or repeated key can be named. */
export function keySource(from = 0): (n: number) => string {
  let at = from
  return (n) => Array.from({ length: n }, () => ALPHABET[at++ % ALPHABET.length]).join('')
}
/** Numbered 8-character blocks: "[000042]". */
export const numbered = (bytes: number) =>
  Array.from({ length: bytes / 8 }, (_, i) => `[${String(i).padStart(6, '0')}]`).join('')
const split = (s: string) => s.match(/\[\d{6}\]|[^]/g) ?? []

export function compare(sentText: string, gotText: string): Verdict {
  const sent = split(sentText),
    got = split(gotText)
  let start = 0,
    end = 0
  while (start < sent.length && sent[start] === got[start]) {
    start++
  }
  while (
    end < Math.min(sent.length, got.length) - start &&
    sent.at(-1 - end) === got.at(-1 - end)
  ) {
    end++
  }
  const a = sent.slice(start, sent.length - end),
    b = got.slice(start, got.length - end),
    w = b.length + 1
  const best = new Uint16Array((a.length + 1) * w)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      best[i * w + j] =
        a[i] === b[j]
          ? best[(i + 1) * w + j + 1] + 1
          : Math.max(best[(i + 1) * w + j], best[i * w + j + 1])
    }
  }
  const lost: number[] = [],
    extra: number[] = []
  let i = 0,
    j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++
      j++
    } else if (j >= b.length || (i < a.length && best[(i + 1) * w + j] >= best[i * w + j + 1])) {
      lost.push(start + i++)
    } else {
      extra.push(start + j++)
    }
  }
  const missing = lost.map((k) => sent[k]),
    known = new Set(sent)
  let moved = 0,
    doubled = 0,
    foreign = 0
  for (const k of extra) {
    const m = missing.indexOf(got[k])
    if (m !== -1) {
      missing.splice(m, 1)
      moved++
    } else if (known.has(got[k])) {
      doubled++
    } else {
      foreign++
    }
  }
  const show = (name: string, ks: number[], text: string[]) =>
    ks.length
      ? `${name} at ${ks[0]}${ks.length > 1 ? `..${ks.at(-1)}` : ''} ${JSON.stringify(
          ks
            .slice(0, 40)
            .map((k) => text[k])
            .join('')
        )}`
      : ''
  return {
    lost: missing.length,
    doubled,
    moved,
    foreign,
    where: [show('missing', lost, sent), show('extra', extra, got)].filter(Boolean).join('; ')
  }
}
export const isExact = (v: Verdict) => v.lost + v.doubled + v.moved + v.foreign === 0
export const say = (v: Verdict) =>
  isExact(v)
    ? 'exact'
    : (['lost', 'doubled', 'moved', 'foreign'] as const)
        .filter((k) => v[k])
        .map((k) => `${k} ${v[k]}`)
        .join(', ')
