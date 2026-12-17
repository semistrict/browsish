/** The toolbar popover: the shared loopin popup on the Mac bridge. */
import { diagnostics } from "./diagnostics";
import { mountPopup } from "@loopin/browser-agent/popup";
// The brand artwork lives with the extension, as does the app icon bundle.sh makes.
import brandIconUrl from "../../../extension/public/icons/icon-48.png";
import { hostBridge, type SelfCheck } from "./host-bridge";
import { createMacPopupHost } from "./mac-popup-host";

mountPopup(createMacPopupHost(hostBridge, brandIconUrl));

const selfCheck: SelfCheck = async (options) => {
  const { runPopupSelfCheck } = await import("./self-check/popup-check");
  return runPopupSelfCheck({ bridge: hostBridge, diagnostics, options });
};
window.__loopinSelfCheck = selfCheck;
