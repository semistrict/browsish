import EvaluationWorker from "./worker?worker&inline";

// The iframe owns the worker so it inherits the sandbox's network restrictions
// and can be terminated even if a function never yields.
function connect(event: MessageEvent) {
  const [port] = event.ports;
  if (event.source !== parent || parent === window || event.origin !== new URL(location.href).origin ||
      event.data !== "loopin.evaluate" || !port || event.ports.length !== 1) return;
  window.removeEventListener("message", connect);
  const worker = new EvaluationWorker();
  worker.postMessage(null, [port]);
  window.addEventListener("pagehide", () => worker.terminate(), { once: true });
}
window.addEventListener("message", connect);
