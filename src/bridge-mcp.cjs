// Tiny stdio MCP forwarder to the per-session HTTP bridge.
// Spawned by ZCode as `node <this file>`; the session URL + token arrive via
// env vars set by the host (sanitized: only the bridge URL/token).
const readline = require("readline");
const url = process.env.ZCODE_BRIDGE_URL;
const token = process.env.ZCODE_BRIDGE_TOKEN;
if (!url || !token) {
  console.error("bridge url/token missing");
  process.exit(1);
}
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(msg),
  })
    .then(async (res) => {
      const text = await res.text();
      if (res.status === 202 || !text) return;
      process.stdout.write(text + "\n");
    })
    .catch((e) => {
      if (msg.id !== undefined) {
        process.stdout.write(
          JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String((e && e.message) || e) } }) + "\n",
        );
      }
    });
});
