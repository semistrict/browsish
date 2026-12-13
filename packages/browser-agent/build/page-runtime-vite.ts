/**
 * Vite build of the in-page runtime (`page-runtime.js`): one self-contained IIFE that installs
 * `window.__loopin` when a host runs it in a tab's page world.
 *
 * Hosts that bundle with Vite build it into their own output with {@link pageRuntimeViteConfig};
 * others take the prebuilt `@loopin/browser-agent/page-runtime.js` (this package's `pnpm build`).
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import type { Plugin, UserConfig } from "vite";
import type { TabSharingModel } from "../src/platform";

/** File name of the built runtime inside the chosen `outDir`. */
export const PAGE_RUNTIME_FILE_NAME = "page-runtime.js";

const PAGE_RUNTIME_ENTRY = resolve(import.meta.dirname, "../src/page/page-runtime.ts");
const VIRTUAL_ID = "virtual:playwright-injected-script";
const RESOLVED_VIRTUAL_ID = `\0${VIRTUAL_ID}`;

function extractPlaywrightInjectedScript(): string {
  const require = createRequire(import.meta.url);
  const pkgDir = dirname(require.resolve("playwright-core/package.json"));
  const coreBundlePath = resolve(pkgDir, "lib/coreBundle.js");
  const bundle = readFileSync(coreBundlePath, "utf8");
  const marker = "// packages/playwright-core/src/generated/injectedScriptSource.ts\n";
  const start = bundle.indexOf(marker);
  if (start < 0) {
    throw new Error("Could not find injectedScriptSource in playwright-core/lib/coreBundle.js");
  }
  const nextMarker = bundle.indexOf("\n// packages/", start + marker.length);
  const slice = nextMarker >= 0 ? bundle.slice(start, nextMarker) : bundle.slice(start);
  const eqIdx = slice.indexOf(" = '");
  const endIdx = slice.lastIndexOf("';\n");
  if (eqIdx < 0 || endIdx <= eqIdx) {
    throw new Error("Could not locate injectedScriptSource string literal in playwright-core");
  }
  const literal = slice.slice(eqIdx + 3, endIdx + 1);
  // Safe build-time parse of Playwright's own JS single-quoted string literal in node_modules
  return new Function(`return ${literal}`)() as string;
}

function playwrightInjectedScriptPlugin(): Plugin {
  let cachedModuleCode: string | null = null;

  return {
    name: "loopin-playwright-injected-script",
    resolveId(id) {
      if (id === VIRTUAL_ID) return RESOLVED_VIRTUAL_ID;
      return null;
    },
    load(id) {
      if (id !== RESOLVED_VIRTUAL_ID) return null;
      if (!cachedModuleCode) {
        const source = extractPlaywrightInjectedScript();
        cachedModuleCode = `
const __pwModule = { exports: {} };
(function(module, exports) {
${source}
})(__pwModule, __pwModule.exports);
const __rawInjectedScript = __pwModule.exports.InjectedScript;
export const InjectedScript =
  typeof __rawInjectedScript === "function" && !__rawInjectedScript.prototype
    ? __rawInjectedScript()
    : __rawInjectedScript;
`;
      }
      return cachedModuleCode;
    },
  };
}

export interface PageRuntimeBuildOptions {
  /** Directory that receives `page-runtime.js`. */
  outDir: string;
  /** Whether to empty `outDir` first (default false, so it can share a host's output). */
  emptyOutDir?: boolean;
  /**
   * The host's `BrowserPlatform.tabSharing`. The page overlay offers a Stop button only on
   * `"chosen"` hosts: on `"everyTab"` hosts there is no sharing to stop.
   */
  tabSharing: TabSharingModel;
  /** Only native hosts can opt into an interpreter running in the live page. */
  nativeEvaluation?: boolean;
}

/** Vite config that builds `page-runtime.js` into `outDir`. */
export function pageRuntimeViteConfig({
  outDir,
  emptyOutDir = false,
  tabSharing,
  nativeEvaluation = false,
}: PageRuntimeBuildOptions): UserConfig {
  return {
    publicDir: false,
    plugins: [
      playwrightInjectedScriptPlugin(),
      {
        name: "loopin-native-evaluator",
        resolveId(id) {
          if (id !== "virtual:loopin-native-evaluator") return;
          return nativeEvaluation
            ? resolve(import.meta.dirname, "../src/page/js-interpreter.ts")
            : "\0loopin-no-live-evaluator";
        },
        load(id) {
          if (id === "\0loopin-no-live-evaluator") return "export const evaluateJsInJs = undefined;";
        },
      },
    ],
    define: { __LOOPIN_TAB_SHARING__: JSON.stringify(tabSharing) },
    build: {
      outDir,
      emptyOutDir,
      // Chromium (the extension) and WebKit (the Mac app, macOS 15+).
      target: ["chrome120", "safari18"],
      sourcemap: false,
      lib: {
        entry: PAGE_RUNTIME_ENTRY,
        name: "__loopinPageRuntime",
        formats: ["iife"],
        fileName: () => PAGE_RUNTIME_FILE_NAME,
      },
    },
  };
}
