// Evaluates an expression in one DevTools target over its own WebSocket, without a Playwright
// connection (which would attach to every page).

const EVALUATE_TIMEOUT_MS = 30_000;

/** The awaited, JSON-serializable value of `expression` in the target `wsUrl` leads to. */
export async function evaluateInTarget(wsUrl, expression, timeoutMs = EVALUATE_TIMEOUT_MS) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("CDP connection failed")), { once: true });
  });
  try {
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Runtime.evaluate timed out")), timeoutMs);
      const settle = (done, value) => {
        clearTimeout(timer);
        done(value);
      };
      ws.addEventListener("close", () => settle(reject, new Error("CDP connection closed")), { once: true });
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8"));
        if (msg.id === 1) settle(resolve, msg);
      });
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    });
    if (reply.error) throw new Error(reply.error.message);
    if (reply.result?.exceptionDetails) {
      throw new Error(reply.result.exceptionDetails.exception?.description || reply.result.exceptionDetails.text);
    }
    return reply.result?.result?.value;
  } finally {
    ws.close();
  }
}
