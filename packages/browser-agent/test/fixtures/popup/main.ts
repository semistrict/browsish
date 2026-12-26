// A popup page whose host the test installs as `window.__popupHost` before this module runs. With
// `window.__popupInShadow` the popup is mounted beside other content, as Browsish's client does.
import { mountPopup, type PopupHost } from "../../../src/popup";

const w = window as unknown as { __popupHost: PopupHost; __popupInShadow: boolean };

if (w.__popupInShadow) {
  const popup = document.createElement("div");
  popup.id = "popup";
  document.body.append(popup);
  mountPopup(w.__popupHost, popup.attachShadow({ mode: "open" }));
} else {
  mountPopup(w.__popupHost);
}
