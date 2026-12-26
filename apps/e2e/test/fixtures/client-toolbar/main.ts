// The Browsish client's toolbar on a page of its own, without a stream.
import { ChromeUiController, type ChromeUiCallbacks } from "../../../../../client/src/chrome_ui";

const size = { w: innerWidth, h: innerHeight, dpr: 1 };
const callbacks: ChromeUiCallbacks = {
  getActiveTabId: () => 1,
  getTabs: () => [],
  getCurrentUrl: () => "",
  getCurrentTitle: () => "",
  navigate: () => {},
  navAction: () => {},
  tabCreate: () => {},
  tabSelect: () => {},
  tabClose: () => {},
  focusUrlBar: () => {},
  toggleHud: () => {},
  reportProblem: () => {},
  getViewport: () => size,
  applyLocalResize: () => size,
  createSurfaceView: () => Promise.reject(new Error("There is no stream here.")),
  focusPage: () => {},
};
Object.assign(window, { ui: new ChromeUiController(callbacks, false) });
