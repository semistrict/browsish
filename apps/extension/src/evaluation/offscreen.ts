// Only the extension service worker can hand us a channel. Never receive RPC
// via window messages, nor accept a frame or script URL from the caller.
navigator.serviceWorker.addEventListener("message", (event) => {
  if (!navigator.serviceWorker.controller || event.source !== navigator.serviceWorker.controller ||
      event.data !== "loopin.evaluate" || event.ports.length !== 2) return;
  const [rpc, cancel] = event.ports;
  if (!rpc || !cancel) return;
  const frame = document.createElement("iframe");
  frame.sandbox.add("allow-scripts");
  frame.src = chrome.runtime.getURL("sandbox.html");
  const destroy = () => {
    clearTimeout(timeout);
    frame.remove();
    cancel.close();
    rpc.close();
  };
  const timeout = setTimeout(destroy, 12_000);
  cancel.onmessage = destroy;
  // Sandboxed frames have opaque origins. Transfer a private port to the
  // specific packaged frame exactly once, never to a subsequent navigation.
  frame.addEventListener("load", () => {
    frame.contentWindow?.postMessage("loopin.evaluate", "*", [rpc]);
  }, { once: true });
  document.body.append(frame);
});
