import { RpcTarget } from "capnweb";
import type { EvaluationBridge, ElementAction } from "@loopin/browser-agent";

function text(value: string, limit: number) {
  if (typeof value !== "string" || value.length > limit) throw new Error("Invalid or oversized string.");
  return value;
}

export function checkColor(color: string) {
  if (!/^[a-z0-9#.,% ()-]*$/i.test(text(color, 80))) throw new Error("Expected a CSS color.");
  return color;
}

class ElementHandle extends RpcTarget {
  #act: (action: ElementAction) => Promise<string | null>;
  constructor(act: (action: ElementAction) => Promise<string | null>) {
    super();
    this.#act = act;
  }
  async #effect(action: ElementAction) {
    await this.#act(action);
    return null;
  }
  textContent() { return this.#act({ type: "textContent" }); }
  getAttribute(name: string) { return this.#act({ type: "getAttribute", name: text(name, 128) }); }
  value() { return this.#act({ type: "value" }); }
  highlight(color = "gold") { return this.#effect({ type: "highlight", color: checkColor(color) }); }
  scrollIntoView() { return this.#effect({ type: "scrollIntoView" }); }
  focus() { return this.#effect({ type: "focus" }); }
  click() { return this.#effect({ type: "click" }); }
  fill(value: string) { return this.#effect({ type: "fill", value: text(value, 65536) }); }
}

/** The sandbox gets no tab ID, extension API, generic property access or script execution. */
export class Page extends RpcTarget {
  #bridge: EvaluationBridge | undefined;
  #remaining = 500;
  constructor(bridge: EvaluationBridge) {
    super();
    this.#bridge = bridge;
  }
  [Symbol.dispose]() { this.#bridge = undefined; }
  #live() {
    if (!this.#bridge || --this.#remaining < 0) throw new Error("Page access expired or call limit reached.");
    return this.#bridge;
  }
  async #select(selector: string, all: boolean) {
    const ids = await this.#live().query(text(selector, 4096), all);
    return ids.map((id) => new ElementHandle((action) => this.#live().act(id, action)));
  }
  async querySelector(selector: string) { return (await this.#select(selector, false))[0] ?? null; }
  querySelectorAll(selector: string) { return this.#select(selector, true); }
}
