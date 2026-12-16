// A small HTTP service with one real leak, for the Heap Whisperer demo.
//
// Every request builds a Session and a few temporary buffers. The buffers are
// garbage as soon as the response is sent. The Session is cached in a
// module-level Map "for later" and nothing ever deletes it: that is the leak.

import http from 'node:http'

class Session {
  constructor (id, user) {
    this.id = id
    this.user = user
    this.createdAt = Date.now()
    this.history = new Array(50).fill(0).map((_, i) => ({ step: i, at: Date.now() }))
    this.payload = 'x'.repeat(2048)
  }
}

class RequestLog {
  constructor (url) {
    this.url = url
    this.at = Date.now()
  }
}

const sessionCache = new Map()
let nextId = 0

function handle (req, res) {
  const id = ++nextId
  const session = new Session(id, `user-${id % 97}`)
  sessionCache.set(id, session) // the leak: never evicted
  if (process.env.DEMO_FIXED) res.on('finish', () => sessionCache.delete(id)) // the fix

  // Short-lived work: allocated per request, released right after.
  const scratch = []
  for (let i = 0; i < 20; i++) scratch.push(new RequestLog(req.url))
  const body = JSON.stringify({ id, logged: scratch.length })

  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(body)
}

const server = http.createServer(handle)
server.listen(Number(process.env.PORT) || 3000, '127.0.0.1', () => {
  const { port } = server.address()
  console.log(`leaky-app listening on http://127.0.0.1:${port}`)
})
