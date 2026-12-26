// The Browsish client's Loopin panel on a page of its own, showing Browsish tab 41.
import { LoopinPanel } from "../../../../../client/src/loopin_panel";

const button = document.querySelector<HTMLButtonElement>("#button")!;
const selected: number[] = [];
const panel = new LoopinPanel({
  apiPath: (path) => path,
  anchor: () => button,
  contentArea: () => document.querySelector("#page")!.getBoundingClientRect(),
  iconUrl: () => null,
  activeTab: () => ({
    tabId: 41,
    kind: "tab",
    url: "https://orders.example/",
    title: "Orders",
    faviconUrl: "",
    isLoading: false,
    extensionId: "",
  }),
  selectTab: (tabId) => void selected.push(tabId),
  focusPage: () => {},
  onAvailabilityChanged: () => {
    document.body.dataset.loopin = "available";
  },
});
button.addEventListener("click", () => panel.toggle());
Object.assign(window, { selected });
void panel.probe();
