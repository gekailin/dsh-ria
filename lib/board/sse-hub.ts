// Server-Sent Events hub for board revision updates.
// Tracks connected clients, heartbeats, and broadcasts revision notifications.

export class BoardSseHub {
  declare streams: Set<any>;
  declare revision: number;
  declare changedAt: any;
  constructor() {
    this.streams = new Set()
    this.revision = 0
    this.changedAt = 0
  }

  bump(reason = 'change', detail: Record<string, any> = {}) {
    this.revision += 1
    this.changedAt = Date.now()
    if (!this.streams.size) return
    const payload = 'event: board\ndata: ' + JSON.stringify({
      revision: this.revision,
      at: this.changedAt,
      reason,
      ...detail,
    }) + '\n\n'
    for (const stream of [...this.streams]) {
      try {
        if (!stream.res.writableEnded) stream.res.write(payload)
      } catch {
        this.close(stream)
      }
    }
  }

  open(req, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    if (typeof res.flushHeaders === 'function') res.flushHeaders()
    res.write('retry: 3000\n\n')
    res.write('event: ready\ndata: ' + JSON.stringify({
      revision: this.revision,
      at: this.changedAt,
    }) + '\n\n')
    const stream = { req, res, heartbeat: undefined, closed: false }
    const close = () => this.close(stream)
    if (typeof res.on === 'function') res.on('close', close)
    if (req && typeof req.on === 'function') req.on('aborted', close)
    stream.heartbeat = setInterval(() => {
      try {
        if (!res.writableEnded) res.write(': ping\n\n')
      } catch {
        close()
      }
    }, 25000)
    if (stream.heartbeat && typeof stream.heartbeat.unref === 'function') stream.heartbeat.unref()
    this.streams.add(stream)
  }

  close(stream) {
    if (!stream || stream.closed) return
    stream.closed = true
    if (stream.heartbeat) clearInterval(stream.heartbeat)
    this.streams.delete(stream)
    try {
      if (!stream.res.writableEnded) stream.res.end()
    } catch { /* client already gone */ }
  }

  shutdown() {
    for (const stream of [...this.streams]) this.close(stream)
  }
}
