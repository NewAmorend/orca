import { appendFileSync } from 'node:fs'
import process from 'node:process'

const seen = new Set<string>()

/** LAB ONLY, never merged: first time each step is reached, per process. */
export function labMark(name: string): void {
  const path = process.env.ORCA_LAB_MARKS
  if (!path || seen.has(name)) {
    return
  }
  seen.add(name)
  appendFileSync(path, `${JSON.stringify({ at: performance.timeOrigin + performance.now(), pid: process.pid, name })}\n`)
}
