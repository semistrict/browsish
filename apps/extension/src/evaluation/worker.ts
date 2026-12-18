import { newMessagePortRpcSession, RpcTarget, type RpcStub } from "capnweb";
import { parseHTML } from "linkedom/worker";
import type { EvaluationSnapshot, EvaluationOutput } from "@loopin/browser-agent";
import type { Page } from "./page";

class Evaluator extends RpcTarget {
  async run(source: string, snapshot: EvaluationSnapshot): Promise<EvaluationOutput> {
    const { document } = parseHTML(snapshot.html);
    const location = new URL(snapshot.url);
    const view = document.defaultView! as unknown as Record<string, unknown>;
    const elemProto =
      (view.HTMLElement as { prototype?: Record<string, unknown> } | undefined)?.prototype ??
      (view.Element as { prototype?: Record<string, unknown> } | undefined)?.prototype;
    if (elemProto) {
      const readonlyAction = (method: string) => () => {
        throw new Error(
          `Cannot call .${method}() on a read-only document snapshot node. Use the live async page API instead: ` +
            `async () => { const el = await page.querySelector(selector); if (el) await el.click(); }`,
        );
      };
      for (const method of ["click", "focus", "blur", "dispatchEvent", "submit"]) {
        Object.defineProperty(elemProto, method, {
          configurable: true,
          value: readonlyAction(method),
        });
      }
      if (!("innerText" in elemProto)) {
        Object.defineProperty(elemProto, "innerText", {
          configurable: true,
          get(this: Element) {
            return this.textContent ?? "";
          },
        });
      }
    }
    const window = new Proxy(document.defaultView!, {
      get(view, key) {
        if (key === "location") return location;
        if (key === "window" || key === "self") return window;
        return Reflect.get(view, key);
      },
    });
    Object.defineProperties(document, {
      defaultView: { value: window },
      location: { value: location },
      URL: { value: location.href },
    });
    const elements = Array.from(document.querySelectorAll<HTMLElement>("[data-loopin-node]"), (el) => {
      const id = Number(el.getAttribute("data-loopin-node"));
      el.removeAttribute("data-loopin-node");
      if (el.tagName === "INPUT") (el as HTMLInputElement).checked = el.hasAttribute("checked");
      return { id, el, color: el.style.backgroundColor };
    });
    const target = snapshot.target === null ? undefined : elements.find(({ id }) => id === snapshot.target)?.el;
    if (snapshot.target !== null && !target) throw new Error("Target unavailable in this snapshot.");
    // This is the only place in Chrome that compiles agent source. The global
    // environment is a disposable opaque-origin worker with no extension APIs.
    const compile = new Function("page", "document", "window", "location",
      `"use strict"; return (\n${source.trim().replace(/;$/, "")}\n);`);
    const fn = compile(page, document, window, location);
    if (typeof fn !== "function") throw new Error("Expected a JavaScript function.");
    const result = await fn(...(target ? [target] : []));
    const seen = new WeakSet<object>();
    const replacer = (_key: string, val: unknown): unknown => {
      if (val && typeof val === "object") {
        if (seen.has(val)) return "[Circular]";
        const rec = val as { nodeType?: unknown; tagName?: unknown; id?: unknown; className?: unknown; textContent?: unknown };
        if (rec.nodeType === 1 && typeof rec.tagName === "string") {
          return {
            tag: rec.tagName.toLowerCase(),
            ...(typeof rec.id === "string" && rec.id ? { id: rec.id } : {}),
            ...(typeof rec.className === "string" && rec.className ? { className: rec.className } : {}),
            text: typeof rec.textContent === "string" ? rec.textContent.trim().slice(0, 120) : "",
          };
        }
        seen.add(val);
      }
      return val;
    };
    let valueJson: string;
    try {
      valueJson = JSON.stringify(result, replacer, 2) ?? "undefined";
    } catch {
      valueJson = String(result);
    }
    // Preserve the existing highlight skill with one narrowly typed visual effect.
    const highlights = elements.flatMap(({ id, el, color }) =>
      el.style.backgroundColor === color ? [] : [{ id, color: el.style.backgroundColor || "" }]);
    return { valueJson, highlights };
  }
}
export type SandboxEvaluator = Evaluator;

let page: RpcStub<Page>;
self.onmessage = (event: MessageEvent) => {
  self.onmessage = null;
  page = newMessagePortRpcSession<Page>(event.ports[0]!, new Evaluator(), {
    limits: { maxMessageSize: 16 * 1024 * 1024 },
  });
};
