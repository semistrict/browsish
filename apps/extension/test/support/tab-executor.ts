/** Bundled into the extension's service worker by the tests, to run tab commands on real Chrome APIs. */
import type { PageCommand } from "@loopin/protocol";
import { createPageRuntimeClient } from "../../../../packages/browser-agent/src/tabs/page-runtime-client";
import { createTabCommandExecutor } from "../../../../packages/browser-agent/src/tabs/tab-actions";
import { createChromePlatform } from "../../src/chrome-platform";

const platform = createChromePlatform();
const executor = createTabCommandExecutor(platform, createPageRuntimeClient(platform));

export const execute = (tabId: number, command: PageCommand) => executor.execute(tabId, command);
