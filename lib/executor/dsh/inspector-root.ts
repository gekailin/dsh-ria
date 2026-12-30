import { join } from 'node:path'

/** Dedicated working directory shared by all one-shot Inspector sessions. */
export function inspectorRootFor(riaRoot: string): string {
  return join(riaRoot, 'inspectors')
}
