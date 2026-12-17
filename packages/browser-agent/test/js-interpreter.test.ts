import { describe, expect, it } from "vitest";
import { evaluateJsInJs } from "../src/page/js-interpreter";

describe("JS-in-JS AST interpreter (CSP-safe browser_evaluate)", () => {
  it("evaluates arrow functions, array callbacks, destructuring, spread, and template literals", async () => {
    const mockGlobals = {
      Array,
      Object,
      JSON,
      URL,
      items: [
        { name: "alpha", count: 2 },
        { name: "beta", count: 5 },
      ],
    };

    const result = await evaluateJsInJs(
      `() => {
        const [{ name }, ...rest] = items;
        const labels = [...items].map((item) => \`\${item.name}:\${item.count * 2}\`);
        return { first: name, restCount: rest.length, labels };
      }`,
      [],
      mockGlobals,
    );

    expect(result).toEqual({
      first: "alpha",
      restCount: 1,
      labels: ["alpha:4", "beta:10"],
    });
  });

  it("supports async/await, optional chaining, nullish coalescing, and element arguments", async () => {
    const mockElement = {
      tagName: "A",
      dataset: { id: "42" },
      getAttribute: (name: string) => (name === "href" ? "https://example.com/path" : null),
    };

    const result = await evaluateJsInJs(
      `async (el) => {
        const href = await Promise.resolve(el?.getAttribute("href"));
        const host = new URL(href).host;
        const missing = el?.nonExistent?.value ?? "fallback";
        return { tag: el.tagName, id: el.dataset.id, host, missing };
      }`,
      [mockElement],
      { Promise, URL },
    );

    expect(result).toEqual({
      tag: "A",
      id: "42",
      host: "example.com",
      missing: "fallback",
    });
  });

  it("preserves unawaited Promises for .then(), Promise.all, try/catch, loops, and global this binding", async () => {
    const fakeGlobal: Record<string, unknown> = {
      Promise,
      Error,
      setTimeout,
      fakeFetch(this: unknown, path: string) {
        if (this !== fakeGlobal) {
          throw new TypeError("Illegal invocation");
        }
        return Promise.resolve({ status: 200, path });
      },
    };

    const result = await evaluateJsInJs(
      `async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const pending = sleep(5).then(() => "first");
        const [a, b] = await Promise.all([
          pending,
          fakeFetch("/ok").then((r) => r.status),
        ]);
        const steps = [];
        for (const label of ["one", "two"]) {
          await sleep(5);
          steps.push(label);
        }
        let caught = null;
        try {
          await Promise.reject(new Error("boom"));
        } catch (err) {
          caught = err.message;
        }
        return { a, status: b, steps, caught };
      }`,
      [],
      fakeGlobal,
    );

    expect(result).toEqual({
      a: "first",
      status: 200,
      steps: ["one", "two"],
      caught: "boom",
    });
  });

  it("stops infinite loops via the step budget guard", async () => {
    await expect(
      evaluateJsInJs(`() => { let i = 0; while (true) { i++; } return i; }`, [], {}),
    ).rejects.toThrow(/step limit/i);
  });
});
