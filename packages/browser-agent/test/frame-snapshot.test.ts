import { describe, expect, it } from "vitest";
import {
  parseFrameRef,
  prefixYamlRefs,
  stitchFrameSnapshots,
  type CapturedFrameSnapshot,
} from "../src/tabs/frame-snapshot";

describe("frame-snapshot helpers", () => {
  it("parses top-frame and subframe refs cleanly", () => {
    expect(parseFrameRef("e1")).toEqual({ frameSeq: 0, ref: "e1" });
    expect(parseFrameRef("e286")).toEqual({ frameSeq: 0, ref: "e286" });
    expect(parseFrameRef("f1e2")).toEqual({ frameSeq: 1, ref: "f1e2" });
    expect(parseFrameRef("f12e99")).toEqual({ frameSeq: 12, ref: "f12e99" });
    // Malformed or zero-prefixed refs fall back to top frame
    expect(parseFrameRef("f0e1")).toEqual({ frameSeq: 0, ref: "f0e1" });
  });

  it("prefixes only real [ref=eN] header tokens and leaves quoted text untouched", () => {
    const yaml = [
      '- main [ref=e1]:',
      '  - textbox "Paste [ref=e1] here" [ref=e2]: literal [ref=e2] value',
      '  - button "Submit" [ref=e3] [cursor=pointer]',
    ].join("\n");
    const prefixed = prefixYamlRefs(yaml, 2, new Set(["e1", "e2", "e3"]));
    expect(prefixed).toBe(
      [
        '- main [ref=f2e1]:',
        '  - textbox "Paste [ref=e1] here" [ref=f2e2]: literal [ref=e2] value',
        '  - button "Submit" [ref=f2e3] [cursor=pointer]',
      ].join("\n"),
    );
    expect(prefixYamlRefs(yaml, 0, new Set(["e1", "e2", "e3"]))).toBe(yaml);
  });

  it("stitches multi-level nested iframes and duplicate iframe URLs by WindowProxy index path", () => {
    const frames: CapturedFrameSnapshot[] = [
      {
        frameId: 0,
        frameSeq: 0,
        data: {
          url: "https://console.cloud.google.com/support/createcase",
          title: "Create Case",
          framePath: [],
          yaml: [
            '- main [ref=e1]:',
            '  - heading "Support" [ref=e2]',
            '  - iframe [ref=e3]',
            '  - iframe [ref=e4]',
          ].join("\n"),
          iframes: [
            {
              ref: "e3",
              childIndex: 0,
              src: "https://support.cloud.google.com/embed/outer",
              origin: "https://support.cloud.google.com",
              sameOrigin: false,
            },
            {
              ref: "e4",
              childIndex: 1,
              src: "https://support.cloud.google.com/embed/inner",
              origin: "https://support.cloud.google.com",
              sameOrigin: false,
            },
          ],
        },
      },
      {
        frameId: 10,
        frameSeq: 1,
        data: {
          url: "https://support.cloud.google.com/embed/outer",
          title: "Outer",
          framePath: [0],
          yaml: [
            '- textbox "GKE Cluster Name" [ref=f1e1]',
            '- iframe [ref=f1e2]',
          ].join("\n"),
          iframes: [
            {
              ref: "f1e2",
              childIndex: 0,
              src: "https://support.cloud.google.com/embed/inner",
              origin: "https://support.cloud.google.com",
              sameOrigin: false,
            },
          ],
        },
      },
      {
        frameId: 11,
        frameSeq: 2,
        data: {
          url: "https://support.cloud.google.com/embed/inner",
          title: "Inner Nested",
          framePath: [0, 0],
          yaml: '- button "Nested Submit" [ref=f2e1]',
          iframes: [],
        },
      },
      {
        frameId: 12,
        frameSeq: 3,
        data: {
          url: "https://support.cloud.google.com/embed/inner",
          title: "Inner Sibling",
          framePath: [1],
          yaml: '- button "Sibling Action" [ref=f3e1]',
          iframes: [],
        },
      },
    ];

    const stitched = stitchFrameSnapshots(frames, { grant: "temporary" });
    expect(stitched.blockedOrigins).toEqual([]);
    expect(stitched.note).toBeUndefined();
    expect(stitched.yaml).toBe(
      [
        '- main [ref=e1]:',
        '  - heading "Support" [ref=e2]',
        '  - iframe [ref=e3]:',
        '    - textbox "GKE Cluster Name" [ref=f1e1]',
        '    - iframe [ref=f1e2]:',
        '      - button "Nested Submit" [ref=f2e1]',
        '  - iframe [ref=e4]:',
        '    - button "Sibling Action" [ref=f3e1]',
      ].join("\n"),
    );
    expect(stitched.ancestorsByFrameId.get(11)).toEqual([
      { parentFrameId: 10, iframeRef: "f1e2" },
      { parentFrameId: 0, iframeRef: "e3" },
    ]);

    // onlyInteractive filters AFTER stitching so nested interactive controls remain visible.
    const interactive = stitchFrameSnapshots(frames, { onlyInteractive: true, grant: "temporary" });
    expect(interactive.yaml).not.toContain('heading "Support"');
    expect(interactive.yaml).toContain('textbox "GKE Cluster Name" [ref=f1e1]');
    expect(interactive.yaml).toContain('button "Nested Submit" [ref=f2e1]');
    expect(interactive.yaml).toContain('button "Sibling Action" [ref=f3e1]');
  });

  it("annotates inaccessible cross-origin iframes and produces an actionable note", () => {
    const frames: CapturedFrameSnapshot[] = [
      {
        frameId: 0,
        frameSeq: 0,
        data: {
          url: "https://console.cloud.google.com/support/createcase",
          title: "Create Case",
          framePath: [],
          yaml: ['- main [ref=e1]:', '  - iframe [ref=e286]'].join("\n"),
          iframes: [
            {
              ref: "e286",
              childIndex: 0,
              src: "https://support.cloud.google.com/portal/embed/u/0/create-case",
              origin: "https://support.cloud.google.com",
              sameOrigin: false,
            },
          ],
        },
      },
    ];

    const stitched = stitchFrameSnapshots(frames, { grant: "temporary" });
    expect(stitched.yaml).toContain("- iframe [ref=e286] [cross-origin=https://support.cloud.google.com, inaccessible]");
    expect(stitched.blockedOrigins).toEqual(["https://support.cloud.google.com"]);
    expect(stitched.note).toContain("https://support.cloud.google.com");
    expect(stitched.note).toContain("activeTab");

    const saved = stitchFrameSnapshots(frames, { grant: "saved" });
    expect(saved.note).toContain("saved access to this site does not cover other sites embedded in it");
    expect(saved.note).not.toContain("activeTab");
    expect(saved.note).toContain("allow embedded frame access for support.cloud.google.com");
  });
});
