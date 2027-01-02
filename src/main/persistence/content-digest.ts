import { createHash } from 'node:crypto'

/** Tells whether saved content changed without keeping a second copy of it. */
export function contentDigest(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('base64')
}
