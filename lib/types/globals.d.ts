// Error objects in this plugin carry ad-hoc diagnostic fields (code, attempts,
// latencyMs, provider, ...) attached at throw sites. The index signature keeps
// those assignments typed without a cast at every catch block.
interface Error {
  code?: string
  [key: string]: any
}
