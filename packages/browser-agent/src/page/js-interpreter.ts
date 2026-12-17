import { parse, type Node as AcornNode } from "acorn";

// Lightweight, zero-eval, zero-WASM ESTree AST interpreter ("JS in JS") for MV3 activeTab pages.
// Runs directly against live DOM / window objects with no CSP `unsafe-eval` requirement.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyNode = AcornNode & Record<string, any>;

const MAX_STEPS = 200_000;

class ReturnSignal {
  constructor(public readonly value: unknown) {}
}

class BreakSignal {
  constructor(public readonly label?: string) {}
}

class ContinueSignal {
  constructor(public readonly label?: string) {}
}

/**
 * Non-thenable wrapper so async AST evaluation never implicitly assimilates
 * Promises returned by expressions like `fetch(...)` or `sleep(10).then(...)`.
 * Promises are only unwrapped at `AwaitExpression` or async function return.
 */
interface Box {
  readonly v: unknown;
}

const box = (v: unknown): Box => ({ v });

interface Binding {
  value: unknown;
  kind: "var" | "let" | "const";
}

class Env {
  private readonly bindings = new Map<string, Binding>();

  constructor(
    private readonly parent: Env | null,
    private readonly globalObj: Record<string, unknown>,
  ) {}

  declare(name: string, value: unknown, kind: "var" | "let" | "const"): void {
    this.bindings.set(name, { value, kind });
  }

  hasOwn(name: string): boolean {
    return this.bindings.has(name);
  }

  get(name: string): unknown {
    return this.getWithOrigin(name).value;
  }

  getWithOrigin(name: string): { value: unknown; isGlobal: boolean } {
    let cur: Env | null = this;
    while (cur) {
      const b = cur.bindings.get(name);
      if (b) return { value: b.value, isGlobal: false };
      cur = cur.parent;
    }
    if (name in this.globalObj) {
      return { value: this.globalObj[name], isGlobal: true };
    }
    throw new ReferenceError(`${name} is not defined`);
  }

  getOptional(name: string): unknown {
    let cur: Env | null = this;
    while (cur) {
      const b = cur.bindings.get(name);
      if (b) return b.value;
      cur = cur.parent;
    }
    return this.globalObj[name];
  }

  set(name: string, value: unknown): unknown {
    let cur: Env | null = this;
    while (cur) {
      const b = cur.bindings.get(name);
      if (b) {
        if (b.kind === "const") {
          throw new TypeError(`Assignment to constant variable "${name}"`);
        }
        b.value = value;
        return value;
      }
      cur = cur.parent;
    }
    this.globalObj[name] = value;
    return value;
  }
}

class JsInterpreter {
  private steps = 0;

  constructor(private readonly globalObj: Record<string, unknown>) {}

  private tick(): void {
    this.steps += 1;
    if (this.steps > MAX_STEPS) {
      throw new Error(`Evaluation exceeded step limit (${MAX_STEPS})`);
    }
  }

  async runFunctionSource(source: string, args: unknown[] = []): Promise<unknown> {
    const trimmed = source.trim();
    let program: AnyNode;
    try {
      program = parse(`(${trimmed})`, { ecmaVersion: 2022, sourceType: "script" }) as AnyNode;
    } catch {
      program = parse(trimmed, { ecmaVersion: 2022, sourceType: "script" }) as AnyNode;
    }

    const rootEnv = new Env(null, this.globalObj);
    const body = program.body as AnyNode[];
    if (body.length === 1 && body[0]?.type === "ExpressionStatement") {
      const val = (await this.evalNode(body[0].expression as AnyNode, rootEnv, this.globalObj)).v;
      if (typeof val === "function") {
        return await (val as (...a: unknown[]) => unknown).apply(this.globalObj, args);
      }
      return await val;
    }

    const result = (await this.evalBlockStatements(body, rootEnv, this.globalObj)).v;
    if (result instanceof ReturnSignal) return await result.value;
    return await result;
  }

  private createCallable(
    fnNode: AnyNode,
    closureEnv: Env,
    lexicalThis: unknown,
  ): (...callArgs: unknown[]) => unknown {
    const isArrow = fnNode.type === "ArrowFunctionExpression";
    const isAsync = Boolean(fnNode.async);
    const params = (fnNode.params as AnyNode[]) ?? [];
    const body = fnNode.body as AnyNode;
    const self = this;

    const execSync = function (this: unknown, ...callArgs: unknown[]): unknown {
      const fnEnv = new Env(closureEnv, self.globalObj);
      const thisVal = isArrow ? lexicalThis : this;
      if (fnNode.id?.name) {
        fnEnv.declare(fnNode.id.name as string, fn, "const");
      }
      fnEnv.declare("arguments", callArgs, "const");
      for (let i = 0; i < params.length; i++) {
        const param = params[i]!;
        if (param.type === "RestElement") {
          self.bindPatternSync(param.argument as AnyNode, callArgs.slice(i), fnEnv, "let", thisVal);
        } else {
          self.bindPatternSync(param, callArgs[i], fnEnv, "let", thisVal);
        }
      }
      if (body.type === "BlockStatement") {
        const res = self.evalBlockStatementsSync(body.body as AnyNode[], fnEnv, thisVal);
        return res instanceof ReturnSignal ? res.value : undefined;
      }
      return self.evalNodeSync(body, fnEnv, thisVal);
    };

    const execAsync = async function (this: unknown, ...callArgs: unknown[]): Promise<unknown> {
      const fnEnv = new Env(closureEnv, self.globalObj);
      const thisVal = isArrow ? lexicalThis : this;
      if (fnNode.id?.name) {
        fnEnv.declare(fnNode.id.name as string, fn, "const");
      }
      fnEnv.declare("arguments", callArgs, "const");
      for (let i = 0; i < params.length; i++) {
        const param = params[i]!;
        if (param.type === "RestElement") {
          await self.bindPattern(param.argument as AnyNode, callArgs.slice(i), fnEnv, "let", thisVal);
        } else {
          await self.bindPattern(param, callArgs[i], fnEnv, "let", thisVal);
        }
      }
      if (body.type === "BlockStatement") {
        const res = (await self.evalBlockStatements(body.body as AnyNode[], fnEnv, thisVal)).v;
        return res instanceof ReturnSignal ? await res.value : undefined;
      }
      return await (await self.evalNode(body, fnEnv, thisVal)).v;
    };

    const fn = isAsync ? execAsync : execSync;
    return fn;
  }

  // ---------------------------------------------------------------------------
  // Async Evaluator (supports `await` + sync functions via native callbacks)
  // ---------------------------------------------------------------------------

  private hoistDeclarations(stmts: AnyNode[], env: Env, thisVal: unknown): void {
    for (const stmt of stmts) {
      if (stmt.type === "FunctionDeclaration" && stmt.id?.name) {
        env.declare(stmt.id.name as string, this.createCallable(stmt, env, thisVal), "var");
      } else if (stmt.type === "VariableDeclaration" && stmt.kind === "var") {
        for (const decl of stmt.declarations as AnyNode[]) {
          this.hoistPatternNames(decl.id as AnyNode, env);
        }
      }
    }
  }

  private hoistPatternNames(pattern: AnyNode, env: Env): void {
    if (pattern.type === "Identifier") {
      if (!env.hasOwn(pattern.name as string)) env.declare(pattern.name as string, undefined, "var");
    } else if (pattern.type === "ArrayPattern") {
      for (const el of pattern.elements as (AnyNode | null)[]) {
        if (el) this.hoistPatternNames(el.type === "RestElement" ? (el.argument as AnyNode) : el, env);
      }
    } else if (pattern.type === "ObjectPattern") {
      for (const prop of pattern.properties as AnyNode[]) {
        this.hoistPatternNames(
          prop.type === "RestElement" ? (prop.argument as AnyNode) : (prop.value as AnyNode),
          env,
        );
      }
    } else if (pattern.type === "AssignmentPattern") {
      this.hoistPatternNames(pattern.left as AnyNode, env);
    }
  }

  private async bindPattern(
    pattern: AnyNode,
    value: unknown,
    env: Env,
    kind: "var" | "let" | "const",
    thisVal: unknown,
  ): Promise<void> {
    if (pattern.type === "Identifier") {
      env.declare(pattern.name as string, value, kind);
      return;
    }
    if (pattern.type === "AssignmentPattern") {
      const resolved =
        value === undefined ? (await this.evalNode(pattern.right as AnyNode, env, thisVal)).v : value;
      await this.bindPattern(pattern.left as AnyNode, resolved, env, kind, thisVal);
      return;
    }
    if (pattern.type === "ArrayPattern") {
      const arr = Array.from(value as Iterable<unknown>);
      const elements = pattern.elements as (AnyNode | null)[];
      for (let i = 0; i < elements.length; i++) {
        const el = elements[i];
        if (!el) continue;
        if (el.type === "RestElement") {
          await this.bindPattern(el.argument as AnyNode, arr.slice(i), env, kind, thisVal);
        } else {
          await this.bindPattern(el, arr[i], env, kind, thisVal);
        }
      }
      return;
    }
    if (pattern.type === "ObjectPattern") {
      const obj = value as Record<string, unknown>;
      const usedKeys = new Set<string>();
      for (const prop of pattern.properties as AnyNode[]) {
        if (prop.type === "RestElement") {
          const rest: Record<string, unknown> = {};
          for (const k of Object.keys(obj)) {
            if (!usedKeys.has(k)) rest[k] = obj[k];
          }
          await this.bindPattern(prop.argument as AnyNode, rest, env, kind, thisVal);
        } else {
          const key = prop.computed
            ? String((await this.evalNode(prop.key as AnyNode, env, thisVal)).v)
            : prop.key.type === "Identifier"
              ? (prop.key.name as string)
              : String(prop.key.value);
          usedKeys.add(key);
          await this.bindPattern(prop.value as AnyNode, obj[key], env, kind, thisVal);
        }
      }
    }
  }

  private async evalBlockStatements(
    stmts: AnyNode[],
    env: Env,
    thisVal: unknown,
  ): Promise<Box> {
    this.hoistDeclarations(stmts, env, thisVal);
    let lastValue: unknown = undefined;
    for (const stmt of stmts) {
      const res = (await this.evalNode(stmt, env, thisVal)).v;
      if (
        res instanceof ReturnSignal ||
        res instanceof BreakSignal ||
        res instanceof ContinueSignal
      ) {
        return box(res);
      }
      lastValue = res;
    }
    return box(lastValue);
  }

  private async evalNode(node: AnyNode, env: Env, thisVal: unknown): Promise<Box> {
    this.tick();

    switch (node.type) {
      case "Literal":
        return box(
          node.regex
            ? new RegExp(node.regex.pattern as string, node.regex.flags as string)
            : node.value,
        );

      case "Identifier":
        return box(env.get(node.name as string));

      case "ThisExpression":
        return box(thisVal);

      case "EmptyStatement":
        return box(undefined);

      case "ExpressionStatement":
        return await this.evalNode(node.expression as AnyNode, env, thisVal);

      case "BlockStatement":
        return await this.evalBlockStatements(
          node.body as AnyNode[],
          new Env(env, this.globalObj),
          thisVal,
        );

      case "VariableDeclaration": {
        const kind = node.kind as "var" | "let" | "const";
        for (const decl of node.declarations as AnyNode[]) {
          const initVal = decl.init
            ? (await this.evalNode(decl.init as AnyNode, env, thisVal)).v
            : undefined;
          await this.bindPattern(decl.id as AnyNode, initVal, env, kind, thisVal);
        }
        return box(undefined);
      }

      case "FunctionDeclaration":
        return box(undefined);

      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return box(this.createCallable(node, env, thisVal));

      case "ReturnStatement":
        return box(
          new ReturnSignal(
            node.argument ? (await this.evalNode(node.argument as AnyNode, env, thisVal)).v : undefined,
          ),
        );

      case "BreakStatement":
        return box(new BreakSignal(node.label?.name as string | undefined));

      case "ContinueStatement":
        return box(new ContinueSignal(node.label?.name as string | undefined));

      case "ThrowStatement":
        throw (await this.evalNode(node.argument as AnyNode, env, thisVal)).v;

      case "IfStatement": {
        const test = (await this.evalNode(node.test as AnyNode, env, thisVal)).v;
        if (test) return await this.evalNode(node.consequent as AnyNode, env, thisVal);
        if (node.alternate) return await this.evalNode(node.alternate as AnyNode, env, thisVal);
        return box(undefined);
      }

      case "ConditionalExpression": {
        const test = (await this.evalNode(node.test as AnyNode, env, thisVal)).v;
        return test
          ? await this.evalNode(node.consequent as AnyNode, env, thisVal)
          : await this.evalNode(node.alternate as AnyNode, env, thisVal);
      }

      case "WhileStatement": {
        while ((await this.evalNode(node.test as AnyNode, env, thisVal)).v) {
          const res = (await this.evalNode(node.body as AnyNode, env, thisVal)).v;
          if (res instanceof ReturnSignal) return box(res);
          if (res instanceof BreakSignal) break;
        }
        return box(undefined);
      }

      case "DoWhileStatement": {
        do {
          const res = (await this.evalNode(node.body as AnyNode, env, thisVal)).v;
          if (res instanceof ReturnSignal) return box(res);
          if (res instanceof BreakSignal) break;
        } while ((await this.evalNode(node.test as AnyNode, env, thisVal)).v);
        return box(undefined);
      }

      case "ForStatement": {
        const loopEnv = new Env(env, this.globalObj);
        if (node.init) await this.evalNode(node.init as AnyNode, loopEnv, thisVal);
        while (!node.test || (await this.evalNode(node.test as AnyNode, loopEnv, thisVal)).v) {
          const res = (await this.evalNode(node.body as AnyNode, loopEnv, thisVal)).v;
          if (res instanceof ReturnSignal) return box(res);
          if (res instanceof BreakSignal) break;
          if (node.update) await this.evalNode(node.update as AnyNode, loopEnv, thisVal);
        }
        return box(undefined);
      }

      case "ForOfStatement": {
        const iterable = (await this.evalNode(node.right as AnyNode, env, thisVal)).v as
          | Iterable<unknown>
          | AsyncIterable<unknown>;
        const iter = node.await ? iterable : (iterable as Iterable<unknown>);
        for await (const item of iter) {
          const iterEnv = new Env(env, this.globalObj);
          await this.assignLoopLeft(node.left as AnyNode, item, iterEnv, thisVal);
          const res = (await this.evalNode(node.body as AnyNode, iterEnv, thisVal)).v;
          if (res instanceof ReturnSignal) return box(res);
          if (res instanceof BreakSignal) break;
        }
        return box(undefined);
      }

      case "ForInStatement": {
        const obj = (await this.evalNode(node.right as AnyNode, env, thisVal)).v as Record<
          string,
          unknown
        >;
        if (obj != null) {
          for (const key in obj) {
            const iterEnv = new Env(env, this.globalObj);
            await this.assignLoopLeft(node.left as AnyNode, key, iterEnv, thisVal);
            const res = (await this.evalNode(node.body as AnyNode, iterEnv, thisVal)).v;
            if (res instanceof ReturnSignal) return box(res);
            if (res instanceof BreakSignal) break;
          }
        }
        return box(undefined);
      }

      case "SwitchStatement": {
        const disc = (await this.evalNode(node.discriminant as AnyNode, env, thisVal)).v;
        const switchEnv = new Env(env, this.globalObj);
        let matched = false;
        let defaultIdx = -1;
        const cases = node.cases as AnyNode[];
        for (let i = 0; i < cases.length; i++) {
          const c = cases[i]!;
          if (!c.test) {
            defaultIdx = i;
            continue;
          }
          if (!matched && (await this.evalNode(c.test as AnyNode, switchEnv, thisVal)).v === disc) {
            matched = true;
          }
          if (matched) {
            const res = (await this.evalBlockStatements(c.consequent as AnyNode[], switchEnv, thisVal)).v;
            if (res instanceof ReturnSignal) return box(res);
            if (res instanceof BreakSignal) return box(undefined);
          }
        }
        if (!matched && defaultIdx >= 0) {
          for (let i = defaultIdx; i < cases.length; i++) {
            const res = (
              await this.evalBlockStatements(cases[i]!.consequent as AnyNode[], switchEnv, thisVal)
            ).v;
            if (res instanceof ReturnSignal) return box(res);
            if (res instanceof BreakSignal) return box(undefined);
          }
        }
        return box(undefined);
      }

      case "TryStatement": {
        let res: Box = box(undefined);
        try {
          res = await this.evalNode(node.block as AnyNode, env, thisVal);
        } catch (err) {
          if (node.handler) {
            const catchEnv = new Env(env, this.globalObj);
            if (node.handler.param) {
              await this.bindPattern(node.handler.param as AnyNode, err, catchEnv, "let", thisVal);
            }
            res = await this.evalBlockStatements(
              node.handler.body.body as AnyNode[],
              catchEnv,
              thisVal,
            );
          } else {
            if (node.finalizer) await this.evalNode(node.finalizer as AnyNode, env, thisVal);
            throw err;
          }
        } finally {
          if (node.finalizer) {
            await this.evalNode(node.finalizer as AnyNode, env, thisVal);
          }
        }
        return res;
      }

      case "ArrayExpression": {
        const out: unknown[] = [];
        for (const el of node.elements as (AnyNode | null)[]) {
          if (!el) {
            out.push(undefined);
          } else if (el.type === "SpreadElement") {
            const items = (await this.evalNode(el.argument as AnyNode, env, thisVal)).v as Iterable<unknown>;
            out.push(...items);
          } else {
            out.push((await this.evalNode(el, env, thisVal)).v);
          }
        }
        return box(out);
      }

      case "ObjectExpression": {
        const obj: Record<string, unknown> = {};
        for (const prop of node.properties as AnyNode[]) {
          if (prop.type === "SpreadElement") {
            Object.assign(obj, (await this.evalNode(prop.argument as AnyNode, env, thisVal)).v);
          } else {
            const key = prop.computed
              ? String((await this.evalNode(prop.key as AnyNode, env, thisVal)).v)
              : prop.key.type === "Identifier"
                ? (prop.key.name as string)
                : String(prop.key.value);
            obj[key] = (await this.evalNode(prop.value as AnyNode, env, thisVal)).v;
          }
        }
        return box(obj);
      }

      case "TemplateLiteral": {
        let out = "";
        const quasis = node.quasis as AnyNode[];
        const exprs = node.expressions as AnyNode[];
        for (let i = 0; i < quasis.length; i++) {
          out += quasis[i]!.value.cooked ?? quasis[i]!.value.raw;
          if (i < exprs.length) {
            out += String((await this.evalNode(exprs[i]!, env, thisVal)).v);
          }
        }
        return box(out);
      }

      case "AwaitExpression":
        return box(await (await this.evalNode(node.argument as AnyNode, env, thisVal)).v);

      case "SequenceExpression": {
        let val: Box = box(undefined);
        for (const expr of node.expressions as AnyNode[]) {
          val = await this.evalNode(expr, env, thisVal);
        }
        return val;
      }

      case "UnaryExpression": {
        const op = node.operator as string;
        if (op === "typeof") {
          if (node.argument.type === "Identifier") {
            return box(typeof env.getOptional(node.argument.name as string));
          }
          return box(typeof (await this.evalNode(node.argument as AnyNode, env, thisVal)).v);
        }
        if (op === "delete") {
          if (node.argument.type === "MemberExpression") {
            const target = (await this.evalNode(node.argument.object as AnyNode, env, thisVal)).v as Record<
              string,
              unknown
            >;
            const key = node.argument.computed
              ? ((await this.evalNode(node.argument.property as AnyNode, env, thisVal)).v as string)
              : (node.argument.property.name as string);
            return box(delete target[key]);
          }
          return box(true);
        }
        const val = (await this.evalNode(node.argument as AnyNode, env, thisVal)).v;
        switch (op) {
          case "!":
            return box(!val);
          case "+":
            return box(+(val as number));
          case "-":
            return box(-(val as number));
          case "~":
            return box(~(val as number));
          case "void":
            return box(undefined);
          default:
            throw new Error(`Unsupported unary operator: ${op}`);
        }
      }

      case "UpdateExpression": {
        const delta = node.operator === "++" ? 1 : -1;
        const oldVal = Number((await this.evalNode(node.argument as AnyNode, env, thisVal)).v);
        const newVal = oldVal + delta;
        await this.writeTarget(node.argument as AnyNode, newVal, env, thisVal);
        return box(node.prefix ? newVal : oldVal);
      }

      case "BinaryExpression": {
        const left = (await this.evalNode(node.left as AnyNode, env, thisVal)).v;
        const right = (await this.evalNode(node.right as AnyNode, env, thisVal)).v;
        return box(applyBinaryOp(node.operator as string, left, right));
      }

      case "LogicalExpression": {
        const left = (await this.evalNode(node.left as AnyNode, env, thisVal)).v;
        if (node.operator === "&&") return left ? await this.evalNode(node.right as AnyNode, env, thisVal) : box(left);
        if (node.operator === "||") return left ? box(left) : await this.evalNode(node.right as AnyNode, env, thisVal);
        if (node.operator === "??") return left != null ? box(left) : await this.evalNode(node.right as AnyNode, env, thisVal);
        throw new Error(`Unsupported logical operator: ${String(node.operator)}`);
      }

      case "AssignmentExpression": {
        const op = node.operator as string;
        if (op === "=") {
          const right = (await this.evalNode(node.right as AnyNode, env, thisVal)).v;
          return await this.writeTarget(node.left as AnyNode, right, env, thisVal);
        }
        const cur = (await this.evalNode(node.left as AnyNode, env, thisVal)).v;
        if (op === "&&=")
          return cur
            ? await this.writeTarget(
                node.left as AnyNode,
                (await this.evalNode(node.right as AnyNode, env, thisVal)).v,
                env,
                thisVal,
              )
            : box(cur);
        if (op === "||=")
          return cur
            ? box(cur)
            : await this.writeTarget(
                node.left as AnyNode,
                (await this.evalNode(node.right as AnyNode, env, thisVal)).v,
                env,
                thisVal,
              );
        if (op === "??=")
          return cur != null
            ? box(cur)
            : await this.writeTarget(
                node.left as AnyNode,
                (await this.evalNode(node.right as AnyNode, env, thisVal)).v,
                env,
                thisVal,
              );
        const right = (await this.evalNode(node.right as AnyNode, env, thisVal)).v;
        const next = applyBinaryOp(op.slice(0, -1), cur, right);
        return await this.writeTarget(node.left as AnyNode, next, env, thisVal);
      }

      case "ChainExpression":
        return await this.evalChain(node.expression as AnyNode, env, thisVal);

      case "MemberExpression": {
        const obj = (await this.evalNode(node.object as AnyNode, env, thisVal)).v as Record<
          string,
          unknown
        >;
        if (node.optional && obj == null) return box(undefined);
        const prop = node.computed
          ? ((await this.evalNode(node.property as AnyNode, env, thisVal)).v as string)
          : (node.property.name as string);
        return box(obj[prop]);
      }

      case "CallExpression":
        return await this.evalCall(node, env, thisVal);

      case "NewExpression": {
        const ctor = (await this.evalNode(node.callee as AnyNode, env, thisVal)).v as new (
          ...args: unknown[]
        ) => unknown;
        const args = await this.evalArgs(node.arguments as AnyNode[], env, thisVal);
        return box(new ctor(...args));
      }

      default:
        throw new Error(`Unsupported JS syntax: ${node.type}`);
    }
  }

  private async evalChain(node: AnyNode, env: Env, thisVal: unknown): Promise<Box> {
    if (node.type === "MemberExpression") {
      const obj = (await this.evalChain(node.object as AnyNode, env, thisVal)).v as
        | Record<string, unknown>
        | null
        | undefined;
      if (obj == null) {
        return box(undefined);
      }
      const prop = node.computed
        ? ((await this.evalNode(node.property as AnyNode, env, thisVal)).v as string)
        : (node.property.name as string);
      return box(obj[prop]);
    }
    if (node.type === "CallExpression") {
      return await this.evalCall(node, env, thisVal, true);
    }
    return await this.evalNode(node, env, thisVal);
  }

  private async evalCall(
    node: AnyNode,
    env: Env,
    thisVal: unknown,
    inChain = false,
  ): Promise<Box> {
    const callee = node.callee as AnyNode;
    let fn: unknown;
    let receiver: unknown = undefined;

    if (callee.type === "MemberExpression") {
      const obj = inChain
        ? (await this.evalChain(callee.object as AnyNode, env, thisVal)).v
        : (await this.evalNode(callee.object as AnyNode, env, thisVal)).v;
      if (obj == null && (callee.optional || node.optional || inChain)) {
        return box(undefined);
      }
      const prop = callee.computed
        ? ((await this.evalNode(callee.property as AnyNode, env, thisVal)).v as string)
        : (callee.property.name as string);
      receiver = obj;
      fn = (obj as Record<string, unknown>)[prop];
    } else if (callee.type === "Identifier") {
      const resolved = env.getWithOrigin(callee.name as string);
      fn = resolved.value;
      if (resolved.isGlobal) {
        receiver = this.globalObj;
      }
    } else {
      fn = inChain
        ? (await this.evalChain(callee, env, thisVal)).v
        : (await this.evalNode(callee, env, thisVal)).v;
    }

    if (fn == null && node.optional) {
      return box(undefined);
    }
    if (typeof fn !== "function") {
      throw new TypeError(`${callee.type === "Identifier" ? callee.name : "callee"} is not a function`);
    }
    const args = await this.evalArgs(node.arguments as AnyNode[], env, thisVal);
    return box((fn as (...a: unknown[]) => unknown).apply(receiver, args));
  }

  private async evalArgs(argNodes: AnyNode[], env: Env, thisVal: unknown): Promise<unknown[]> {
    const args: unknown[] = [];
    for (const arg of argNodes) {
      if (arg.type === "SpreadElement") {
        const items = (await this.evalNode(arg.argument as AnyNode, env, thisVal)).v as Iterable<unknown>;
        args.push(...items);
      } else {
        args.push((await this.evalNode(arg, env, thisVal)).v);
      }
    }
    return args;
  }

  private async assignLoopLeft(
    left: AnyNode,
    value: unknown,
    env: Env,
    thisVal: unknown,
  ): Promise<void> {
    if (left.type === "VariableDeclaration") {
      const decl = (left.declarations as AnyNode[])[0]!;
      await this.bindPattern(decl.id as AnyNode, value, env, left.kind as "var" | "let" | "const", thisVal);
      return;
    }
    await this.writeTarget(left, value, env, thisVal);
  }

  private async writeTarget(
    target: AnyNode,
    value: unknown,
    env: Env,
    thisVal: unknown,
  ): Promise<Box> {
    if (target.type === "Identifier") {
      return box(env.set(target.name as string, value));
    }
    if (target.type === "MemberExpression") {
      const obj = (await this.evalNode(target.object as AnyNode, env, thisVal)).v as Record<
        string,
        unknown
      >;
      const prop = target.computed
        ? ((await this.evalNode(target.property as AnyNode, env, thisVal)).v as string)
        : (target.property.name as string);
      obj[prop] = value;
      return box(value);
    }
    throw new Error(`Invalid assignment target: ${target.type}`);
  }

  // ---------------------------------------------------------------------------
  // Sync Evaluator (critical so array.map(x => ...), filter(), sort() work natively!)
  // ---------------------------------------------------------------------------

  private bindPatternSync(
    pattern: AnyNode,
    value: unknown,
    env: Env,
    kind: "var" | "let" | "const",
    thisVal: unknown,
  ): void {
    if (pattern.type === "Identifier") {
      env.declare(pattern.name as string, value, kind);
      return;
    }
    if (pattern.type === "AssignmentPattern") {
      const resolved =
        value === undefined ? this.evalNodeSync(pattern.right as AnyNode, env, thisVal) : value;
      this.bindPatternSync(pattern.left as AnyNode, resolved, env, kind, thisVal);
      return;
    }
    if (pattern.type === "ArrayPattern") {
      const arr = Array.from(value as Iterable<unknown>);
      const elements = pattern.elements as (AnyNode | null)[];
      for (let i = 0; i < elements.length; i++) {
        const el = elements[i];
        if (!el) continue;
        if (el.type === "RestElement") {
          this.bindPatternSync(el.argument as AnyNode, arr.slice(i), env, kind, thisVal);
        } else {
          this.bindPatternSync(el, arr[i], env, kind, thisVal);
        }
      }
      return;
    }
    if (pattern.type === "ObjectPattern") {
      const obj = value as Record<string, unknown>;
      const usedKeys = new Set<string>();
      for (const prop of pattern.properties as AnyNode[]) {
        if (prop.type === "RestElement") {
          const rest: Record<string, unknown> = {};
          for (const k of Object.keys(obj)) {
            if (!usedKeys.has(k)) rest[k] = obj[k];
          }
          this.bindPatternSync(prop.argument as AnyNode, rest, env, kind, thisVal);
        } else {
          const key = prop.computed
            ? String(this.evalNodeSync(prop.key as AnyNode, env, thisVal))
            : prop.key.type === "Identifier"
              ? (prop.key.name as string)
              : String(prop.key.value);
          usedKeys.add(key);
          this.bindPatternSync(prop.value as AnyNode, obj[key], env, kind, thisVal);
        }
      }
    }
  }

  private evalBlockStatementsSync(stmts: AnyNode[], env: Env, thisVal: unknown): unknown {
    this.hoistDeclarations(stmts, env, thisVal);
    let lastValue: unknown = undefined;
    for (const stmt of stmts) {
      const res = this.evalNodeSync(stmt, env, thisVal);
      if (
        res instanceof ReturnSignal ||
        res instanceof BreakSignal ||
        res instanceof ContinueSignal
      ) {
        return res;
      }
      lastValue = res;
    }
    return lastValue;
  }

  private evalNodeSync(node: AnyNode, env: Env, thisVal: unknown): unknown {
    this.tick();

    switch (node.type) {
      case "Literal":
        return node.regex
          ? new RegExp(node.regex.pattern as string, node.regex.flags as string)
          : node.value;
      case "Identifier":
        return env.get(node.name as string);
      case "ThisExpression":
        return thisVal;
      case "EmptyStatement":
        return undefined;
      case "ExpressionStatement":
        return this.evalNodeSync(node.expression as AnyNode, env, thisVal);
      case "BlockStatement":
        return this.evalBlockStatementsSync(
          node.body as AnyNode[],
          new Env(env, this.globalObj),
          thisVal,
        );
      case "VariableDeclaration": {
        const kind = node.kind as "var" | "let" | "const";
        for (const decl of node.declarations as AnyNode[]) {
          const initVal = decl.init ? this.evalNodeSync(decl.init as AnyNode, env, thisVal) : undefined;
          this.bindPatternSync(decl.id as AnyNode, initVal, env, kind, thisVal);
        }
        return undefined;
      }
      case "FunctionDeclaration":
        return undefined;
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return this.createCallable(node, env, thisVal);
      case "ReturnStatement":
        return new ReturnSignal(
          node.argument ? this.evalNodeSync(node.argument as AnyNode, env, thisVal) : undefined,
        );
      case "BreakStatement":
        return new BreakSignal(node.label?.name as string | undefined);
      case "ContinueStatement":
        return new ContinueSignal(node.label?.name as string | undefined);
      case "ThrowStatement":
        throw this.evalNodeSync(node.argument as AnyNode, env, thisVal);
      case "IfStatement": {
        if (this.evalNodeSync(node.test as AnyNode, env, thisVal)) {
          return this.evalNodeSync(node.consequent as AnyNode, env, thisVal);
        }
        return node.alternate ? this.evalNodeSync(node.alternate as AnyNode, env, thisVal) : undefined;
      }
      case "ConditionalExpression":
        return this.evalNodeSync(node.test as AnyNode, env, thisVal)
          ? this.evalNodeSync(node.consequent as AnyNode, env, thisVal)
          : this.evalNodeSync(node.alternate as AnyNode, env, thisVal);
      case "WhileStatement": {
        while (this.evalNodeSync(node.test as AnyNode, env, thisVal)) {
          const res = this.evalNodeSync(node.body as AnyNode, env, thisVal);
          if (res instanceof ReturnSignal) return res;
          if (res instanceof BreakSignal) break;
        }
        return undefined;
      }
      case "DoWhileStatement": {
        do {
          const res = this.evalNodeSync(node.body as AnyNode, env, thisVal);
          if (res instanceof ReturnSignal) return res;
          if (res instanceof BreakSignal) break;
        } while (this.evalNodeSync(node.test as AnyNode, env, thisVal));
        return undefined;
      }
      case "ForStatement": {
        const loopEnv = new Env(env, this.globalObj);
        if (node.init) this.evalNodeSync(node.init as AnyNode, loopEnv, thisVal);
        while (!node.test || this.evalNodeSync(node.test as AnyNode, loopEnv, thisVal)) {
          const res = this.evalNodeSync(node.body as AnyNode, loopEnv, thisVal);
          if (res instanceof ReturnSignal) return res;
          if (res instanceof BreakSignal) break;
          if (node.update) this.evalNodeSync(node.update as AnyNode, loopEnv, thisVal);
        }
        return undefined;
      }
      case "ForOfStatement": {
        const iterable = this.evalNodeSync(node.right as AnyNode, env, thisVal) as Iterable<unknown>;
        for (const item of iterable) {
          const iterEnv = new Env(env, this.globalObj);
          this.assignLoopLeftSync(node.left as AnyNode, item, iterEnv, thisVal);
          const res = this.evalNodeSync(node.body as AnyNode, iterEnv, thisVal);
          if (res instanceof ReturnSignal) return res;
          if (res instanceof BreakSignal) break;
        }
        return undefined;
      }
      case "ForInStatement": {
        const obj = this.evalNodeSync(node.right as AnyNode, env, thisVal) as Record<string, unknown>;
        if (obj != null) {
          for (const key in obj) {
            const iterEnv = new Env(env, this.globalObj);
            this.assignLoopLeftSync(node.left as AnyNode, key, iterEnv, thisVal);
            const res = this.evalNodeSync(node.body as AnyNode, iterEnv, thisVal);
            if (res instanceof ReturnSignal) return res;
            if (res instanceof BreakSignal) break;
          }
        }
        return undefined;
      }
      case "TryStatement": {
        let res: unknown;
        try {
          res = this.evalNodeSync(node.block as AnyNode, env, thisVal);
        } catch (err) {
          if (node.handler) {
            const catchEnv = new Env(env, this.globalObj);
            if (node.handler.param) {
              this.bindPatternSync(node.handler.param as AnyNode, err, catchEnv, "let", thisVal);
            }
            res = this.evalBlockStatementsSync(node.handler.body.body as AnyNode[], catchEnv, thisVal);
          } else {
            if (node.finalizer) this.evalNodeSync(node.finalizer as AnyNode, env, thisVal);
            throw err;
          }
        } finally {
          if (node.finalizer) this.evalNodeSync(node.finalizer as AnyNode, env, thisVal);
        }
        return res;
      }
      case "ArrayExpression": {
        const out: unknown[] = [];
        for (const el of node.elements as (AnyNode | null)[]) {
          if (!el) out.push(undefined);
          else if (el.type === "SpreadElement") {
            out.push(...(this.evalNodeSync(el.argument as AnyNode, env, thisVal) as Iterable<unknown>));
          } else out.push(this.evalNodeSync(el, env, thisVal));
        }
        return out;
      }
      case "ObjectExpression": {
        const obj: Record<string, unknown> = {};
        for (const prop of node.properties as AnyNode[]) {
          if (prop.type === "SpreadElement") {
            Object.assign(obj, this.evalNodeSync(prop.argument as AnyNode, env, thisVal));
          } else {
            const key = prop.computed
              ? String(this.evalNodeSync(prop.key as AnyNode, env, thisVal))
              : prop.key.type === "Identifier"
                ? (prop.key.name as string)
                : String(prop.key.value);
            obj[key] = this.evalNodeSync(prop.value as AnyNode, env, thisVal);
          }
        }
        return obj;
      }
      case "TemplateLiteral": {
        let out = "";
        const quasis = node.quasis as AnyNode[];
        const exprs = node.expressions as AnyNode[];
        for (let i = 0; i < quasis.length; i++) {
          out += quasis[i]!.value.cooked ?? quasis[i]!.value.raw;
          if (i < exprs.length) out += String(this.evalNodeSync(exprs[i]!, env, thisVal));
        }
        return out;
      }
      case "SequenceExpression": {
        let val: unknown;
        for (const expr of node.expressions as AnyNode[]) {
          val = this.evalNodeSync(expr, env, thisVal);
        }
        return val;
      }
      case "UnaryExpression": {
        const op = node.operator as string;
        if (op === "typeof") {
          if (node.argument.type === "Identifier") {
            return typeof env.getOptional(node.argument.name as string);
          }
          return typeof this.evalNodeSync(node.argument as AnyNode, env, thisVal);
        }
        if (op === "delete") {
          if (node.argument.type === "MemberExpression") {
            const target = this.evalNodeSync(node.argument.object as AnyNode, env, thisVal) as Record<
              string,
              unknown
            >;
            const key = node.argument.computed
              ? (this.evalNodeSync(node.argument.property as AnyNode, env, thisVal) as string)
              : (node.argument.property.name as string);
            return delete target[key];
          }
          return true;
        }
        const val = this.evalNodeSync(node.argument as AnyNode, env, thisVal);
        switch (op) {
          case "!":
            return !val;
          case "+":
            return +(val as number);
          case "-":
            return -(val as number);
          case "~":
            return ~(val as number);
          case "void":
            return undefined;
          default:
            throw new Error(`Unsupported unary operator: ${op}`);
        }
      }
      case "UpdateExpression": {
        const delta = node.operator === "++" ? 1 : -1;
        const oldVal = Number(this.evalNodeSync(node.argument as AnyNode, env, thisVal));
        const newVal = oldVal + delta;
        this.writeTargetSync(node.argument as AnyNode, newVal, env, thisVal);
        return node.prefix ? newVal : oldVal;
      }
      case "BinaryExpression":
        return applyBinaryOp(
          node.operator as string,
          this.evalNodeSync(node.left as AnyNode, env, thisVal),
          this.evalNodeSync(node.right as AnyNode, env, thisVal),
        );
      case "LogicalExpression": {
        const left = this.evalNodeSync(node.left as AnyNode, env, thisVal);
        if (node.operator === "&&") return left ? this.evalNodeSync(node.right as AnyNode, env, thisVal) : left;
        if (node.operator === "||") return left ? left : this.evalNodeSync(node.right as AnyNode, env, thisVal);
        if (node.operator === "??") return left != null ? left : this.evalNodeSync(node.right as AnyNode, env, thisVal);
        throw new Error(`Unsupported logical operator: ${String(node.operator)}`);
      }
      case "AssignmentExpression": {
        const op = node.operator as string;
        if (op === "=") {
          return this.writeTargetSync(
            node.left as AnyNode,
            this.evalNodeSync(node.right as AnyNode, env, thisVal),
            env,
            thisVal,
          );
        }
        const cur = this.evalNodeSync(node.left as AnyNode, env, thisVal);
        if (op === "&&=") return cur ? this.writeTargetSync(node.left as AnyNode, this.evalNodeSync(node.right as AnyNode, env, thisVal), env, thisVal) : cur;
        if (op === "||=") return cur ? cur : this.writeTargetSync(node.left as AnyNode, this.evalNodeSync(node.right as AnyNode, env, thisVal), env, thisVal);
        if (op === "??=") return cur != null ? cur : this.writeTargetSync(node.left as AnyNode, this.evalNodeSync(node.right as AnyNode, env, thisVal), env, thisVal);
        return this.writeTargetSync(
          node.left as AnyNode,
          applyBinaryOp(op.slice(0, -1), cur, this.evalNodeSync(node.right as AnyNode, env, thisVal)),
          env,
          thisVal,
        );
      }
      case "ChainExpression":
        return this.evalChainSync(node.expression as AnyNode, env, thisVal);
      case "MemberExpression": {
        const obj = this.evalNodeSync(node.object as AnyNode, env, thisVal) as Record<string, unknown>;
        if (node.optional && obj == null) return undefined;
        const prop = node.computed
          ? (this.evalNodeSync(node.property as AnyNode, env, thisVal) as string)
          : (node.property.name as string);
        return obj[prop];
      }
      case "CallExpression":
        return this.evalCallSync(node, env, thisVal);
      case "NewExpression": {
        const ctor = this.evalNodeSync(node.callee as AnyNode, env, thisVal) as new (
          ...args: unknown[]
        ) => unknown;
        const args = this.evalArgsSync(node.arguments as AnyNode[], env, thisVal);
        return new ctor(...args);
      }
      default:
        throw new Error(`Unsupported sync JS syntax: ${node.type}`);
    }
  }

  private evalChainSync(node: AnyNode, env: Env, thisVal: unknown): unknown {
    if (node.type === "MemberExpression") {
      const obj = this.evalChainSync(node.object as AnyNode, env, thisVal) as
        | Record<string, unknown>
        | null
        | undefined;
      if (obj == null) return undefined;
      const prop = node.computed
        ? (this.evalNodeSync(node.property as AnyNode, env, thisVal) as string)
        : (node.property.name as string);
      return obj[prop];
    }
    if (node.type === "CallExpression") {
      return this.evalCallSync(node, env, thisVal, true);
    }
    return this.evalNodeSync(node, env, thisVal);
  }

  private evalCallSync(node: AnyNode, env: Env, thisVal: unknown, inChain = false): unknown {
    const callee = node.callee as AnyNode;
    let fn: unknown;
    let receiver: unknown = undefined;

    if (callee.type === "MemberExpression") {
      const obj = inChain
        ? this.evalChainSync(callee.object as AnyNode, env, thisVal)
        : this.evalNodeSync(callee.object as AnyNode, env, thisVal);
      if (obj == null && (callee.optional || node.optional || inChain)) return undefined;
      const prop = callee.computed
        ? (this.evalNodeSync(callee.property as AnyNode, env, thisVal) as string)
        : (callee.property.name as string);
      receiver = obj;
      fn = (obj as Record<string, unknown>)[prop];
    } else if (callee.type === "Identifier") {
      const resolved = env.getWithOrigin(callee.name as string);
      fn = resolved.value;
      if (resolved.isGlobal) {
        receiver = this.globalObj;
      }
    } else {
      fn = inChain
        ? this.evalChainSync(callee, env, thisVal)
        : this.evalNodeSync(callee, env, thisVal);
    }

    if (fn == null && node.optional) return undefined;
    if (typeof fn !== "function") {
      throw new TypeError(`${callee.type === "Identifier" ? callee.name : "callee"} is not a function`);
    }
    const args = this.evalArgsSync(node.arguments as AnyNode[], env, thisVal);
    return (fn as (...a: unknown[]) => unknown).apply(receiver, args);
  }

  private evalArgsSync(argNodes: AnyNode[], env: Env, thisVal: unknown): unknown[] {
    const args: unknown[] = [];
    for (const arg of argNodes) {
      if (arg.type === "SpreadElement") {
        args.push(...(this.evalNodeSync(arg.argument as AnyNode, env, thisVal) as Iterable<unknown>));
      } else {
        args.push(this.evalNodeSync(arg, env, thisVal));
      }
    }
    return args;
  }

  private assignLoopLeftSync(left: AnyNode, value: unknown, env: Env, thisVal: unknown): void {
    if (left.type === "VariableDeclaration") {
      const decl = (left.declarations as AnyNode[])[0]!;
      this.bindPatternSync(decl.id as AnyNode, value, env, left.kind as "var" | "let" | "const", thisVal);
      return;
    }
    this.writeTargetSync(left, value, env, thisVal);
  }

  private writeTargetSync(target: AnyNode, value: unknown, env: Env, thisVal: unknown): unknown {
    if (target.type === "Identifier") return env.set(target.name as string, value);
    if (target.type === "MemberExpression") {
      const obj = this.evalNodeSync(target.object as AnyNode, env, thisVal) as Record<string, unknown>;
      const prop = target.computed
        ? (this.evalNodeSync(target.property as AnyNode, env, thisVal) as string)
        : (target.property.name as string);
      obj[prop] = value;
      return value;
    }
    throw new Error(`Invalid assignment target: ${target.type}`);
  }
}

function applyBinaryOp(op: string, l: unknown, r: unknown): unknown {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const a = l as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const b = r as any;
  switch (op) {
    case "+":
      return a + b;
    case "-":
      return a - b;
    case "*":
      return a * b;
    case "/":
      return a / b;
    case "%":
      return a % b;
    case "**":
      return a ** b;
    case "==":
      return a == b;
    case "!=":
      return a != b;
    case "===":
      return a === b;
    case "!==":
      return a !== b;
    case "<":
      return a < b;
    case "<=":
      return a <= b;
    case ">":
      return a > b;
    case ">=":
      return a >= b;
    case "&":
      return a & b;
    case "|":
      return a | b;
    case "^":
      return a ^ b;
    case "<<":
      return a << b;
    case ">>":
      return a >> b;
    case ">>>":
      return a >>> b;
    case "in":
      return a in b;
    case "instanceof":
      return a instanceof b;
    default:
      throw new Error(`Unsupported binary operator: ${op}`);
  }
}

export async function evaluateJsInJs(
  source: string,
  args: unknown[] = [],
  globalObj: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
): Promise<unknown> {
  const interpreter = new JsInterpreter(globalObj);
  return await interpreter.runFunctionSource(source, args);
}
