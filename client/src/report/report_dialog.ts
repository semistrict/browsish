// "Report a problem": freezes the moment (the flight recording of the seconds before, and a
// screenshot), plays those seconds back so the viewer can stop on the frame that looks wrong and
// mark what is wrong in it, and sends the report (see report.ts). The note is optional: the mark
// says what words would struggle to. Styles: #report-backdrop in index.html.
//
// Nothing here costs anything while browsing: the replay starts when the dialog opens, on a
// canvas of its own, and is thrown away when it closes.

import {
  captureReport,
  reportZip,
  submitReport,
  type ReportCapture,
  type ReportChoices,
  type ReportSources,
} from "./report";
import type { MarkRect } from "./mark";
import { ReplayPlayer } from "./replay_player";

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function formatMb(bytes: number): string {
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

export class ReportDialog {
  private readonly backdrop: HTMLDivElement;
  private readonly playerSlot: HTMLDivElement;
  private readonly note: HTMLTextAreaElement;
  private readonly captureInfo: HTMLDivElement;
  private readonly visuals: HTMLInputElement;
  private readonly page: HTMLInputElement;
  private readonly status: HTMLDivElement;
  private readonly send: HTMLButtonElement;
  private readonly cancel: HTMLButtonElement;
  private readonly sources: ReportSources;
  private capture: Promise<ReportCapture> | null = null;
  private player: ReplayPlayer | null = null;
  private busy = false;
  /** After sending, the dialog only shows the outcome. */
  private done = false;

  constructor(sources: ReportSources) {
    this.sources = sources;
    this.playerSlot = el("div", { className: "report-player-slot" });
    this.note = el("textarea", {
      className: "drawer-input",
      placeholder: "What went wrong? (optional)",
      rows: 2,
    });
    this.captureInfo = el("div", { className: "drawer-card-sub" });
    this.visuals = el("input", { type: "checkbox", checked: true });
    this.page = el("input", { type: "checkbox", checked: false });
    this.status = el("div", { className: "report-status", role: "status" });
    this.send = el("button", { type: "button", className: "drawer-btn primary" }, "Send");
    this.cancel = el("button", { type: "button", className: "drawer-btn" }, "Cancel");

    const dialog = el(
      "div",
      { id: "report-dialog" },
      el("div", { className: "drawer-card-title" }, "Report what you saw"),
      this.playerSlot,
      this.note,
      el(
        "label",
        { className: "report-option" },
        this.visuals,
        el(
          "span",
          {},
          "Include what I saw: a screenshot and a replayable recording of the last few seconds",
        ),
      ),
      el(
        "label",
        { className: "report-option" },
        this.page,
        el("span", {}, "Include a copy of the page, so it can be reproduced offline"),
      ),
      this.captureInfo,
      el(
        "div",
        { className: "drawer-card-sub" },
        "Device, connection and render details and recent errors are always included. Reports are deleted after 7 days. ",
        el("a", { href: "/privacy", target: "_blank", rel: "noopener" }, "Privacy"),
      ),
      this.status,
      el("div", { className: "drawer-row-actions report-actions" }, this.cancel, this.send),
    );
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", "Report what you saw");
    this.backdrop = el("div", { id: "report-backdrop" }, dialog);
    document.body.append(this.backdrop);

    this.visuals.addEventListener("change", () => this.syncOptions());
    this.cancel.addEventListener("click", () => this.close());
    this.send.addEventListener("click", () => void this.submit());
    this.backdrop.addEventListener("click", (ev) => {
      if (ev.target === this.backdrop && !this.busy) this.close();
    });
    this.backdrop.addEventListener("keydown", (ev) => {
      // Keys typed here are the viewer's, not the remote page's.
      ev.stopPropagation();
      if (ev.key === "Escape" && !this.busy) {
        this.close();
        return;
      }
      // Keys a focused control uses itself stay with it.
      const t = ev.target;
      const ownKeys =
        t instanceof HTMLTextAreaElement ||
        (t instanceof HTMLInputElement && t.type !== "checkbox") ||
        ((t instanceof HTMLButtonElement || t instanceof HTMLInputElement) && ev.key === " ");
      if (!ownKeys && !this.done && this.player?.handleKey(ev)) ev.preventDefault();
    });
  }

  get isOpen(): boolean {
    return this.backdrop.classList.contains("open");
  }

  /**
   * Opens the dialog, freezing what the viewer saw up to now. `suspected` is a region the
   * mismatch watch found drawn differently from Chromium's: the newest frame starts marked there.
   */
  open(suspected: MarkRect | null = null): void {
    if (this.isOpen) return;
    // The recording first: nothing after this moment enters it.
    const capture = captureReport(this.sources);
    this.capture = capture;

    this.done = false;
    this.note.value = "";
    this.note.disabled = false;
    this.visuals.disabled = false;
    this.cancel.hidden = false;
    this.visuals.checked = true;
    this.page.checked = false;
    this.status.textContent = "";
    this.send.textContent = "Send";
    this.cancel.textContent = "Cancel";
    this.captureInfo.textContent = "Capturing what you saw…";
    this.syncOptions();
    const player = new ReplayPlayer();
    this.player = player;
    this.playerSlot.replaceChildren(player.element);
    this.backdrop.classList.add("open");
    this.send.focus();

    void capture.then((c) => {
      if (this.capture !== capture) return;
      this.captureInfo.textContent =
        "bytes" in c.recording
          ? `The ${formatMb(c.recording.bytes.byteLength)} recording covers the seconds before you pressed Report.`
          : `No recording: ${c.recording.unavailable}.`;
      void player.load("bytes" in c.recording ? c.recording.bytes : null, c.screenshot, suspected);
    });
  }

  close(): void {
    this.backdrop.classList.remove("open");
    this.capture = null;
    this.player?.dispose();
    this.player = null;
    this.playerSlot.replaceChildren();
  }

  private syncOptions(): void {
    this.page.disabled = !this.visuals.checked;
    if (!this.visuals.checked) this.page.checked = false;
  }

  private async choices(): Promise<ReportChoices> {
    const mark = this.visuals.checked ? (this.player?.mark ?? null) : null;
    return {
      note: this.note.value,
      mark: mark ? { mark, png: await this.player!.markedPng() } : null,
      includeVisuals: this.visuals.checked,
      includePage: this.page.checked,
    };
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    this.send.disabled = busy;
    this.cancel.disabled = busy;
    this.note.disabled = busy;
    this.visuals.disabled = busy;
    this.page.disabled = busy || !this.visuals.checked;
  }

  private async submit(): Promise<void> {
    if (this.done) {
      this.close();
      return;
    }
    const capturing = this.capture;
    if (!capturing || this.busy) return;
    this.setBusy(true);
    this.status.textContent = "Preparing…";
    try {
      const capture = await capturing;
      const choices = await this.choices();
      const result = await submitReport(capture, choices, (share) => {
        this.status.textContent = `Sending… ${Math.round(share * 100)}%`;
      });
      if (result.ok) {
        this.finish(`Thanks! Your report was sent as ${result.reference}.`);
      } else if (result.unsupported) {
        await this.offerDownload(capture, choices);
      } else {
        this.status.textContent = `Could not send the report: ${result.error}. Try again?`;
      }
    } finally {
      this.setBusy(false);
      if (this.done) {
        this.note.disabled = true;
        this.visuals.disabled = true;
        this.page.disabled = true;
      }
    }
  }

  /** This server keeps no reports: hand the viewer the report as a file. */
  private async offerDownload(capture: ReportCapture, choices: ReportChoices): Promise<void> {
    const zip = await reportZip(capture, choices);
    const name = `browsish-report-${capture.capturedAt.replace(/[:.]/g, "-")}.zip`;
    const link = el("a", { href: URL.createObjectURL(zip), download: name }, "Download the report");
    this.finish("This server does not collect reports. ");
    this.status.append(link, ` (${formatMb(zip.size)}).`);
  }

  private finish(message: string): void {
    this.done = true;
    this.status.textContent = message;
    this.send.textContent = "Close";
    this.cancel.hidden = true;
  }
}
