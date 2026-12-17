// A popup page whose host the test installs as `window.__popupHost` before this module runs.
import { mountPopup, type PopupHost } from "../../../src/popup";

mountPopup((window as unknown as { __popupHost: PopupHost }).__popupHost);
