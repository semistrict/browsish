// "Report a problem": captures the moment, asks the viewer what went wrong and what to include,
// and sends the report (see report.ts). Styles: #report-backdrop in index.html.

import {
  captureReport,
  reportZip,
  submitReport,
  type ReportCapture,
  type ReportChoices,
  type ReportSources,
} from "./report";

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
  private readonly note: HTMLTextAreaElement;
  private readonly thumb: HTMLImageElement;
  private readonly thumbCaption: HTMLDivElement;
  private readonly visuals: HTMLInputElement;
  private readonly page: HTMLInputElement;
  private readonly status: HTMLDivElement;
  private readonly send: HTMLButtonElement;
  private readonly cancel: HTMLButtonElement;
  private capture: Promise<ReportCapture> | null = null;
  private thumbUrl: string | null = null;
  private busy = false;
  /** After sending, the dialog only shows the outcome. */
  private done = false;

  constructor(private readonly sources: ReportSources) {
    this.note = el("textarea", {
      className: "drawer-input",
      placeholder: "What went wrong? (optional)",
      rows: 4,
    });
    this.thumb = el("img", { alt: "What you saw" });
    this.thumbCaption = el("div", { className: "drawer-card-sub" }, "Capturing what you see…");
    this.visuals = el("input", { type: "checkbox", checked: true });
    this.page = el("input", { type: "checkbox", checked: false });
    this.status = el("div", { className: "report-status", role: "status" });
    this.send = el("button", { type: "button", className: "drawer-btn primary" }, "Send");
    this.cancel = el("button", { type: "button", className: "drawer-btn" }, "Cancel");

    const dialog = el(
      "div",
      { id: "report-dialog" },
      el("div", { className: "drawer-card-title" }, "Report a problem"),
      this.note,
      el("div", { className: "report-thumb" }, this.thumb, this.thumbCaption),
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
    dialog.setAttribute("aria-label", "Report a problem");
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
      if (ev.key === "Escape" && !this.busy) this.close();
    });
  }

  get isOpen(): boolean {
    return this.backdrop.classList.contains("open");
  }

  /** Opens the dialog, capturing what the viewer sees right now. */
  open(): void {
    if (this.isOpen) return;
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
    this.thumb.hidden = true;
    this.thumbCaption.textContent = "Capturing what you see…";
    this.syncOptions();
    this.backdrop.classList.add("open");
    this.note.focus();

    const capture = captureReport(this.sources);
    this.capture = capture;
    void capture.then((c) => {
      if (this.capture !== capture) return;
      this.showCapture(c);
    });
  }

  close(): void {
    this.backdrop.classList.remove("open");
    this.capture = null;
    if (this.thumbUrl) URL.revokeObjectURL(this.thumbUrl);
    this.thumbUrl = null;
  }

  private showCapture(capture: ReportCapture): void {
    if (capture.screenshot) {
      if (this.thumbUrl) URL.revokeObjectURL(this.thumbUrl);
      this.thumbUrl = URL.createObjectURL(
        new Blob([new Uint8Array(capture.screenshot)], { type: "image/png" }),
      );
      this.thumb.src = this.thumbUrl;
      this.thumb.hidden = false;
    }
    this.thumbCaption.textContent =
      "bytes" in capture.recording
        ? `Captured when you pressed Report, with the seconds before it (${formatMb(capture.recording.bytes.byteLength)}).`
        : `Captured when you pressed Report. No recording: ${capture.recording.unavailable}.`;
  }

  private syncOptions(): void {
    this.page.disabled = !this.visuals.checked;
    if (!this.visuals.checked) this.page.checked = false;
  }

  private choices(): ReportChoices {
    return {
      note: this.note.value,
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
      const choices = this.choices();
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
