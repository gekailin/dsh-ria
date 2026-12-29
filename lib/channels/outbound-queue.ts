export interface OutboundQueueItem {
  text: string
  priority?: 'normal' | 'high'
  coalescable?: boolean
}

interface QueuedItem {
  text: string
  priority: 'normal' | 'high'
  coalescable: boolean
}

export interface ChannelOutboundQueueOptions {
  send(text: string): Promise<void>
  maxQueue?: number
  maxChars?: number
  onError?: (error: unknown, text: string) => void
}

const SEPARATOR = '\n\n---\n\n'

function splitText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text]
  const chunks: string[] = []
  const lines = text.split('\n')
  let current = ''
  for (const line of lines) {
    if (line.length > maxChars) {
      if (current.length > 0) {
        chunks.push(current)
        current = ''
      }
      for (let offset = 0; offset < line.length; offset += maxChars) {
        chunks.push(line.slice(offset, offset + maxChars))
      }
      continue
    }
    const candidate = current.length === 0 ? line : current + '\n' + line
    if (candidate.length > maxChars) {
      chunks.push(current)
      current = line
    } else {
      current = candidate
    }
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/**
 * Serial, timer-free outbound queue with natural backpressure coalescing.
 * Normal coalescable text is merged only while a prior send is in flight;
 * high-priority cards never merge, split, or get dropped.
 */
export class ChannelOutboundQueue {
  private readonly send: (text: string) => Promise<void>
  private readonly maxQueue: number
  private maxChars: number
  private readonly onError: ((error: unknown, text: string) => void) | undefined
  private readonly pending: QueuedItem[] = []
  private running: Promise<void> | null = null
  private disposed = false

  constructor(options: ChannelOutboundQueueOptions) {
    this.send = options.send
    this.maxQueue = options.maxQueue ?? 50
    this.maxChars = options.maxChars ?? 2000
    this.onError = options.onError
  }

  enqueue(item: OutboundQueueItem): void {
    if (this.disposed) return
    const text = String(item.text ?? '')
    if (text.length === 0) return
    const priority = item.priority === 'high' ? 'high' : 'normal'
    const coalescable = priority === 'high' ? false : item.coalescable !== false
    const queued: QueuedItem = { text, priority, coalescable }
    if (priority === 'high') {
      this.pending.unshift(queued)
    } else {
      this.pending.push(queued)
      let normal = this.pending.filter(entry => entry.priority === 'normal').length
      while (normal > this.maxQueue) {
        const index = this.pending.findIndex(entry => entry.priority === 'normal')
        if (index < 0) break
        this.pending.splice(index, 1)
        normal -= 1
      }
    }
    this.kick()
  }

  pendingCount(): number {
    return this.pending.length
  }

  setMaxChars(maxChars: number): void {
    if (Number.isFinite(maxChars) && maxChars >= 1) this.maxChars = Math.floor(maxChars)
  }

  private kick(): void {
    if (this.running !== null || this.disposed) return
    this.running = this.run().finally(() => {
      this.running = null
      if (!this.disposed && this.pending.length > 0) this.kick()
    })
  }

  private nextBatch(): string[] {
    const first = this.pending.shift()
    if (first === undefined) return []
    if (first.priority === 'high' || !first.coalescable) return [first.text]
    const group = [first.text]
    let length = first.text.length
    while (this.pending.length > 0) {
      const next = this.pending[0]
      if (next === undefined || next.priority !== 'normal' || !next.coalescable) break
      if (next.text.length > this.maxChars) break
      const candidate = length + SEPARATOR.length + next.text.length
      if (candidate > this.maxChars && length > 0) break
      this.pending.shift()
      group.push(next.text)
      length = candidate
    }
    const merged = group.join(SEPARATOR)
    return splitText(merged, this.maxChars)
  }

  private async run(): Promise<void> {
    while (!this.disposed && this.pending.length > 0) {
      const batches = this.nextBatch()
      for (const text of batches) {
        if (this.disposed) return
        try {
          await this.send(text)
        } catch (error) {
          try { this.onError?.(error, text) } catch { /* ignore observer failure */ }
        }
      }
    }
  }

  async drain(): Promise<void> {
    while (true) {
      if (this.running !== null) {
        await this.running
        continue
      }
      if (this.pending.length === 0) return
      this.kick()
    }
  }

  dispose(): void {
    this.disposed = true
    this.pending.length = 0
  }
}
