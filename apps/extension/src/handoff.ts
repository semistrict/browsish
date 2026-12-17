import {
  mountHandoffPage,
  type AgentResponse,
  type BrowsishHandoffProgress,
} from "@loopin/browser-agent/handoff";
import { BROWSISH_HANDOFF_PROGRESS_MESSAGE } from "./chrome-messages";

const handoffId = new URLSearchParams(window.location.search).get("id");

mountHandoffPage({
  brandIconUrl: "icons/icon-48.png",
  handoffId,
  request: (request) => chrome.runtime.sendMessage<typeof request, AgentResponse>(request),
  onProgress(listener) {
    const onMessage = (message: unknown) => {
      if (
        message &&
        typeof message === "object" &&
        (message as { type?: unknown }).type === BROWSISH_HANDOFF_PROGRESS_MESSAGE &&
        (message as { progress?: unknown }).progress
      ) {
        listener((message as { progress: BrowsishHandoffProgress }).progress);
      }
    };
    chrome.runtime.onMessage.addListener(onMessage);
    return () => chrome.runtime.onMessage.removeListener(onMessage);
  },
  navigate(url) {
    window.location.replace(url);
  },
  close() {
    window.close();
  },
});
