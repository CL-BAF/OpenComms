import assert from "node:assert/strict"
import { test } from "node:test"
import { createServer } from "node:tls"
import { once } from "node:events"
import { API_VERSION, PROTOCOL_NAME, range } from "../../../src/network/contract.js"
import { newId, newKey } from "../../../src/network/model.js"
import { exchange } from "../../../src/network/transport.js"
import { encodeFrame, FrameReader } from "../../../src/service/protocol.js"

/** A private protocol fixture can drop a receipt after seeing exactly one send. */
test("an incompatible greeting has no effects, a malformed or lost reply after sending is uncertain", async (t) => {
  const key = newKey(),
    selector = newId(),
    node = newId(),
    subject = "test@" + node,
    role = "agent" as const
  let received = 0,
    variation = "greeting"
  const server = createServer(
    {
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ciphers: "TLS_AES_128_GCM_SHA256",
      ALPNProtocols: [PROTOCOL_NAME],
      pskCallback: (_socket, identity) => (identity === selector ? Buffer.from(key, "hex") : null),
    },
    (socket) => {
      socket.on("error", () => socket.destroy())
      const challenge = newId()
      const reader = new FrameReader()
      socket.on("data", (chunk: Buffer) => {
        const frames = reader.push(chunk)
        if (!frames.length) return
        received++
        const response = {
          protocol: PROTOCOL_NAME,
          version: API_VERSION,
          challenge,
          ok: true,
          data: { ids: [newId()] },
        }
        if (variation === "lost") socket.destroy()
        if (variation === "reply") socket.end(encodeFrame({ ...response, protocol: "other" }))
        if (variation === "ambiguous") socket.end(encodeFrame({ ...response, ok: false, code: "denied" }))
        if (variation === "challenge") socket.end(encodeFrame({ ...response, challenge: newId() }))
        if (variation === "refused")
          socket.end(
            encodeFrame({ protocol: PROTOCOL_NAME, version: API_VERSION, challenge, ok: false, code: "denied" }),
          )
      })
      socket.write(
        encodeFrame({
          protocol: variation === "greeting" ? "other" : PROTOCOL_NAME,
          range,
          challenge,
          node,
          subject,
          role,
        }),
      )
    },
  )
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => {
    server.close()
  })
  const endpoint = server.address()
  assert.ok(endpoint && typeof endpoint !== "string")
  const send = () =>
    exchange({ node, subject, role, key, selector, host: "127.0.0.1", port: endpoint.port }, "messages.send", {
      channel: "site/team",
      to: "dev",
      operation_id: "check-receipt",
      text: "example",
    })
  await assert.rejects(send(), { code: "incompatible" })
  assert.equal(received, 0)
  for (const [i, mode] of ["reply", "lost", "ambiguous", "challenge", "refused"].entries()) {
    variation = mode
    await assert.rejects(send(), { code: mode === "refused" ? "denied" : "uncertain" }, mode)
    assert.equal(received, i + 1, "the transport never retries by itself")
  }
})
