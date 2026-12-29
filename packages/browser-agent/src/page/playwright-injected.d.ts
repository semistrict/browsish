declare module "virtual:playwright-injected-script" {
  export interface PlaywrightInjectedScriptOptions {
    isUnderTest: boolean;
    sdkLanguage: string;
    testIdAttributeName: string;
    stableRafCount: number;
    browserName: "chromium" | "firefox" | "webkit";
    customEngines: Array<{ name: string; source: string }>;
    frameSeq?: number;
  }

  export interface PlaywrightInjectedScriptInstance {
    ariaSnapshot(node: Element, options: { mode: "ai" | "default" | "codegen" }): string;
    ariaSnapshotForRecorder(): {
      ariaSnapshot: string;
      refs: Map<Element, string>;
    };
    _lastAriaSnapshotForQuery?: {
      refs: Map<Element, string>;
    };
  }

  export const InjectedScript: new (
    win: Window,
    options: PlaywrightInjectedScriptOptions,
  ) => PlaywrightInjectedScriptInstance;
}
