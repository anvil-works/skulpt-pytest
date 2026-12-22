/**
 * Parser-agnostic pytest assertion AST rewriter for Skulpt.
 *
 * Works against both legacy Skulpt (`Sk.astFromParse` / `Sk.astnodes`) and the
 * modern direct-AST Skulpt parser (`Sk.parseModule` / plain `_type` nodes) via a
 * small adapter boundary.
 *
 * Diagnostic values are captured as raw tuples during evaluation and only
 * formatted (`repr`, container diffs) once the whole assertion fails and any
 * explicit message expression has already evaluated.
 */

interface AstLocation {
    lineno: number;
    col_offset: number;
    end_lineno: number;
    end_col_offset: number;
}

// External Skulpt AST nodes differ across legacy and modern parsers.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AstNode = Record<string, any>;

type ArrayMaker = <T>(items: T[]) => T[];

interface AstAdapter {
    nodeType(node: AstNode | null | undefined): string | null;
    opName(op: unknown): string | null;
    strValue(value: unknown): string;
    formatLiteral(node: AstNode): string | null;
    mkName(id: string, ctx: "Load" | "Store" | "Del", loc: AstLocation): AstNode;
    mkAttr(value: AstNode, attr: string, loc: AstLocation): AstNode;
    mkStr(value: string, loc: AstLocation): AstNode;
    mkNone(loc: AstLocation): AstNode;
    mkBool(value: boolean, loc: AstLocation): AstNode;
    mkTuple(elts: AstNode[], loc: AstLocation): AstNode;
    mkCall(func: AstNode, args: AstNode[], loc: AstLocation): AstNode;
    mkAssign(target: AstNode, value: AstNode, loc: AstLocation): AstNode;
    mkIf(test: AstNode, body: AstNode[], orelse: AstNode[], loc: AstLocation): AstNode;
    mkRaise(exc: AstNode, loc: AstLocation): AstNode;
    mkDelete(targets: AstNode[], loc: AstLocation): AstNode;
    mkCompare(left: AstNode, op: unknown, right: AstNode, loc: AstLocation): AstNode;
    mkUnaryNot(operand: AstNode, loc: AstLocation): AstNode;
}

// Synthetic identifiers containing `$` are valid JS identifiers in Skulpt's
// compiler and illegal Python syntax, so user bindings can never shadow them.
const HELPER_GLOBAL = "py$ar";

const CMP_OP_SYMBOLS: Record<string, string> = {
    Eq: "==",
    NotEq: "!=",
    Lt: "<",
    LtE: "<=",
    Gt: ">",
    GtE: ">=",
    Is: "is",
    IsNot: "is not",
    In: "in",
    NotIn: "not in",
};

const BIN_OP_INFO: Record<string, { sym: string; prec: number; rightAssoc?: boolean }> = {
    BitOr: { sym: "|", prec: 1 },
    BitXor: { sym: "^", prec: 2 },
    BitAnd: { sym: "&", prec: 3 },
    LShift: { sym: "<<", prec: 4 },
    RShift: { sym: ">>", prec: 4 },
    Add: { sym: "+", prec: 5 },
    Sub: { sym: "-", prec: 5 },
    Mult: { sym: "*", prec: 6 },
    Div: { sym: "/", prec: 6 },
    FloorDiv: { sym: "//", prec: 6 },
    Mod: { sym: "%", prec: 6 },
    MatMult: { sym: "@", prec: 6 },
    Pow: { sym: "**", prec: 8, rightAssoc: true },
};

const UNARY_OP_INFO: Record<string, { sym: string; prec: number }> = {
    UAdd: { sym: "+", prec: 7 },
    USub: { sym: "-", prec: 7 },
    Invert: { sym: "~", prec: 7 },
    Not: { sym: "not ", prec: 0 },
};

function locationOf(node: AstNode): AstLocation {
    const lineno = node.lineno ?? 1;
    const col_offset = node.col_offset ?? 0;
    return {
        lineno,
        col_offset,
        end_lineno: node.end_lineno ?? lineno,
        end_col_offset: node.end_col_offset ?? col_offset,
    };
}

function quotePythonString(value: string): string {
    const escaped = value
        .replace(/\\/g, "\\\\")
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t")
        .replace(/'/g, "\\'");
    return `'${escaped}'`;
}

// Allocate arrays using the AST's own realm Array constructor so cross-realm VM
// checks like Skulpt's `Sk.isArrayLike` accept generated (including empty) arrays.
function makeArrayMaker(ast: AstNode): ArrayMaker {
    const ctor = Array.isArray(ast?.body) ? (ast.body.constructor as ArrayConstructor) : Array;
    return <T>(items: T[]): T[] => {
        const out = new ctor<T>(items.length);
        for (let i = 0; i < items.length; i++) out[i] = items[i];
        return out;
    };
}

function createModernAdapter(arr: ArrayMaker): AstAdapter {
    return {
        nodeType: (node) => (node && typeof node._type === "string" ? node._type : null),
        opName: (op) => (op && typeof (op as AstNode)._type === "string" ? (op as AstNode)._type : null),
        strValue: (value) => (typeof value === "string" ? value : ""),
        formatLiteral(node) {
            if (node._type !== "Constant") return null;
            const val = node.value;
            if (!val || typeof val !== "object") return null;
            switch (val.type) {
                case "str":
                    return quotePythonString(String(val.value));
                case "int":
                case "float":
                    return String(val.value);
                case "bool":
                    return val.value ? "True" : "False";
                case "none":
                    return "None";
                case "ellipsis":
                    return "...";
                default:
                    return null;
            }
        },
        mkName: (id, ctx, loc) => ({ _type: "Name", id, ctx: { _type: ctx }, ...loc }),
        mkAttr: (value, attr, loc) => ({ _type: "Attribute", value, attr, ctx: { _type: "Load" }, ...loc }),
        mkStr: (value, loc) => ({ _type: "Constant", value: { type: "str", value }, kind: null, ...loc }),
        mkNone: (loc) => ({ _type: "Constant", value: { type: "none" }, kind: null, ...loc }),
        mkBool: (value, loc) => ({ _type: "Constant", value: { type: "bool", value }, kind: null, ...loc }),
        mkTuple: (elts, loc) => ({ _type: "Tuple", elts: arr(elts), ctx: { _type: "Load" }, ...loc }),
        mkCall: (func, args, loc) => ({ _type: "Call", func, args: arr(args), keywords: arr([]), ...loc }),
        mkAssign: (target, value, loc) => ({
            _type: "Assign",
            targets: arr([target]),
            value,
            type_comment: null,
            ...loc,
        }),
        mkIf: (test, body, orelse, loc) => ({ _type: "If", test, body: arr(body), orelse: arr(orelse), ...loc }),
        mkRaise: (exc, loc) => ({ _type: "Raise", exc, cause: null, ...loc }),
        mkDelete: (targets, loc) => ({ _type: "Delete", targets: arr(targets), ...loc }),
        mkCompare: (left, op, right, loc) => ({
            _type: "Compare",
            left,
            ops: arr([op]),
            comparators: arr([right]),
            ...loc,
        }),
        mkUnaryNot: (operand, loc) => ({ _type: "UnaryOp", op: { _type: "Not" }, operand, ...loc }),
    };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createLegacyAdapter(Sk: any, arr: ArrayMaker): AstAdapter {
    const A = Sk.astnodes;
    const pyStr = (s: string) => new Sk.builtin.str(s);
    const ctxMap = { Load: A.Load, Store: A.Store, Del: A.Del };

    return {
        nodeType: (node) => (node && typeof node._astname === "string" ? node._astname : null),
        opName: (op) => {
            if (typeof op === "function" && op.prototype && typeof op.prototype._astname === "string") {
                return op.prototype._astname;
            }
            if (op && typeof (op as AstNode)._astname === "string") {
                return (op as AstNode)._astname;
            }
            return null;
        },
        strValue: (value) =>
            typeof value === "string"
                ? value
                : value && typeof (value as AstNode).v === "string"
                  ? (value as AstNode).v
                  : "",
        formatLiteral(node) {
            const kind = node._astname;
            if (kind === "Str") {
                return quotePythonString(typeof node.s === "string" ? node.s : String(node.s?.v ?? ""));
            }
            if (kind === "Num") {
                const n = node.n;
                if (n && typeof n.v !== "undefined") return String(n.v);
                return null;
            }
            if (kind === "NameConstant") {
                if (node.value === Sk.builtin.none.none$) return "None";
                if (node.value === Sk.builtin.bool.true$) return "True";
                if (node.value === Sk.builtin.bool.false$) return "False";
                return null;
            }
            if (kind === "Ellipsis") return "...";
            return null;
        },
        mkName: (id, ctx, loc) => new A.Name(pyStr(id), ctxMap[ctx], loc.lineno, loc.col_offset),
        mkAttr: (value, attr, loc) => new A.Attribute(value, pyStr(attr), A.Load, loc.lineno, loc.col_offset),
        mkStr: (value, loc) => new A.Str(pyStr(value), loc.lineno, loc.col_offset),
        mkNone: (loc) => new A.NameConstant(Sk.builtin.none.none$, loc.lineno, loc.col_offset),
        mkBool: (value, loc) =>
            new A.NameConstant(value ? Sk.builtin.bool.true$ : Sk.builtin.bool.false$, loc.lineno, loc.col_offset),
        mkTuple: (elts, loc) => new A.Tuple(arr(elts), A.Load, loc.lineno, loc.col_offset),
        mkCall: (func, args, loc) => new A.Call(func, arr(args), arr([]), loc.lineno, loc.col_offset),
        mkAssign: (target, value, loc) => new A.Assign(arr([target]), value, loc.lineno, loc.col_offset),
        mkIf: (test, body, orelse, loc) => new A.If(test, arr(body), arr(orelse), loc.lineno, loc.col_offset),
        mkRaise: (exc, loc) => new A.Raise(exc, null, null, null, loc.lineno, loc.col_offset),
        mkDelete: (targets, loc) => new A.Delete(arr(targets), loc.lineno, loc.col_offset),
        mkCompare: (left, op, right, loc) => new A.Compare(left, arr([op]), arr([right]), loc.lineno, loc.col_offset),
        mkUnaryNot: (operand, loc) => new A.UnaryOp(A.Not, operand, loc.lineno, loc.col_offset),
    };
}

const MAX_LABEL_LEN = 80;
const ATOM_PREC = 10;

interface FormattedExpr {
    text: string;
    prec: number;
}

function formatSubExpr(node: AstNode, adapter: AstAdapter, depth = 0): FormattedExpr | null {
    if (!node || depth > 8) return null;
    const kind = adapter.nodeType(node);
    if (!kind) return null;

    const literal = adapter.formatLiteral(node);
    if (literal !== null) return { text: literal, prec: ATOM_PREC };

    switch (kind) {
        case "Name":
            return { text: adapter.strValue(node.id), prec: ATOM_PREC };
        case "Attribute": {
            const base = formatSubExpr(node.value, adapter, depth + 1);
            if (base === null) return null;
            const baseText = base.prec < ATOM_PREC ? `(${base.text})` : base.text;
            return { text: `${baseText}.${adapter.strValue(node.attr)}`, prec: ATOM_PREC };
        }
        case "Subscript": {
            const base = formatSubExpr(node.value, adapter, depth + 1);
            if (base === null) return null;
            const baseText = base.prec < ATOM_PREC ? `(${base.text})` : base.text;
            const sliceNode = adapter.nodeType(node.slice) === "Index" ? node.slice.value : node.slice;
            if (adapter.nodeType(sliceNode) === "Slice") {
                const lo = sliceNode.lower
                    ? formatSubExpr(sliceNode.lower, adapter, depth + 1)
                    : { text: "", prec: ATOM_PREC };
                const hi = sliceNode.upper
                    ? formatSubExpr(sliceNode.upper, adapter, depth + 1)
                    : { text: "", prec: ATOM_PREC };
                const st = sliceNode.step ? formatSubExpr(sliceNode.step, adapter, depth + 1) : null;
                if (lo === null || hi === null || (sliceNode.step && st === null)) return null;
                return {
                    text:
                        st !== null
                            ? `${baseText}[${lo.text}:${hi.text}:${st.text}]`
                            : `${baseText}[${lo.text}:${hi.text}]`,
                    prec: ATOM_PREC,
                };
            }
            const idx = formatSubExpr(sliceNode, adapter, depth + 1);
            return idx === null ? null : { text: `${baseText}[${idx.text}]`, prec: ATOM_PREC };
        }
        case "Call": {
            const fn = formatSubExpr(node.func, adapter, depth + 1);
            if (fn === null) return null;
            const fnText = fn.prec < ATOM_PREC ? `(${fn.text})` : fn.text;
            const parts: string[] = [];
            for (const arg of node.args ?? []) {
                if (adapter.nodeType(arg) === "Starred") {
                    const inner = formatSubExpr(arg.value, adapter, depth + 1);
                    if (inner === null) return null;
                    parts.push(`*${inner.text}`);
                } else {
                    const inner = formatSubExpr(arg, adapter, depth + 1);
                    if (inner === null) return null;
                    parts.push(inner.text);
                }
            }
            for (const kw of node.keywords ?? []) {
                const val = formatSubExpr(kw.value, adapter, depth + 1);
                if (val === null) return null;
                const argName = kw.arg == null ? null : adapter.strValue(kw.arg);
                parts.push(argName ? `${argName}=${val.text}` : `**${val.text}`);
            }
            return { text: `${fnText}(${parts.join(", ")})`, prec: ATOM_PREC };
        }
        case "UnaryOp": {
            const info = UNARY_OP_INFO[adapter.opName(node.op) ?? ""];
            const inner = formatSubExpr(node.operand, adapter, depth + 1);
            if (!info || inner === null) return null;
            const innerText = inner.prec < info.prec ? `(${inner.text})` : inner.text;
            return { text: `${info.sym}${innerText}`, prec: info.prec };
        }
        case "BinOp": {
            const info = BIN_OP_INFO[adapter.opName(node.op) ?? ""];
            const left = formatSubExpr(node.left, adapter, depth + 1);
            const right = formatSubExpr(node.right, adapter, depth + 1);
            if (!info || left === null || right === null) return null;
            const needLeftParen = info.rightAssoc ? left.prec <= info.prec : left.prec < info.prec;
            const needRightParen = info.rightAssoc ? right.prec < info.prec : right.prec <= info.prec;
            const leftText = needLeftParen ? `(${left.text})` : left.text;
            const rightText = needRightParen ? `(${right.text})` : right.text;
            return { text: `${leftText} ${info.sym} ${rightText}`, prec: info.prec };
        }
        case "List":
        case "Tuple": {
            const items: string[] = [];
            for (const elt of node.elts ?? []) {
                const formatted = formatSubExpr(elt, adapter, depth + 1);
                if (formatted === null) return null;
                items.push(formatted.text);
            }
            if (kind === "List") return { text: `[${items.join(", ")}]`, prec: ATOM_PREC };
            if (items.length === 1) return { text: `(${items[0]},)`, prec: ATOM_PREC };
            return { text: `(${items.join(", ")})`, prec: ATOM_PREC };
        }
        default:
            return null;
    }
}

/**
 * Format a helpful `where <val> = <label>` expression label for compound expressions.
 * Returns null for literals, plain variable names, or overly long/complex expressions.
 */
function labelForExpr(node: AstNode, adapter: AstAdapter): string | null {
    const kind = adapter.nodeType(node);
    if (
        !kind ||
        kind === "Name" ||
        kind === "Constant" ||
        kind === "Num" ||
        kind === "Str" ||
        kind === "Bytes" ||
        kind === "NameConstant" ||
        kind === "List" ||
        kind === "Tuple" ||
        kind === "Dict" ||
        kind === "Set"
    ) {
        return null;
    }
    const formatted = formatSubExpr(node, adapter);
    if (!formatted || formatted.text.length > MAX_LABEL_LEN) return null;
    return formatted.text;
}

class AssertRewriter {
    private counter = 0;
    private readonly a: AstAdapter;
    private readonly arr: ArrayMaker;

    constructor(adapter: AstAdapter, arr: ArrayMaker) {
        this.a = adapter;
        this.arr = arr;
    }

    private nextTemp(): string {
        return `py$assert${this.counter++}`;
    }

    private load(name: string, loc: AstLocation): AstNode {
        return this.a.mkName(name, "Load", loc);
    }

    private assign(name: string, value: AstNode, loc: AstLocation): AstNode {
        return this.a.mkAssign(this.a.mkName(name, "Store", loc), value, loc);
    }

    private deleteTemps(names: string[], loc: AstLocation): AstNode {
        return this.a.mkDelete(
            names.map((name) => this.a.mkName(name, "Del", loc)),
            loc
        );
    }

    private helperCall(method: string, args: AstNode[], loc: AstLocation): AstNode {
        return this.a.mkCall(this.a.mkAttr(this.load(HELPER_GLOBAL, loc), method, loc), args, loc);
    }

    private labelNode(expr: AstNode, loc: AstLocation): AstNode {
        const label = labelForExpr(expr, this.a);
        return label === null ? this.a.mkNone(loc) : this.a.mkStr(label, loc);
    }

    private failRecord(tag: string, fields: AstNode[], loc: AstLocation): AstNode {
        return this.a.mkTuple([this.a.mkStr(tag, loc), ...fields], loc);
    }

    /**
     * Emit statements evaluating `expr` into `okVar` (bool) and, only on failure,
     * `failVar` (a raw tuple of captured values, deferring `repr()` until raise).
     */
    private emitCondition(expr: AstNode, okVar: string, failVar: string, loc: AstLocation): AstNode[] {
        const kind = this.a.nodeType(expr);

        if (kind === "BoolOp") {
            const op = this.a.opName(expr.op);
            const values: AstNode[] = expr.values ?? [];
            if (op === "And" && values.length >= 2) {
                return this.emitAnd(values, 0, okVar, failVar, loc);
            }
            if (op === "Or" && values.length >= 2) {
                return this.emitOr(values, 0, okVar, failVar, loc);
            }
        }

        if (kind === "UnaryOp" && this.a.opName(expr.op) === "Not") {
            return this.emitNot(expr.operand, okVar, failVar, loc);
        }

        if (kind === "Compare" && (expr.ops?.length ?? 0) >= 1) {
            return this.emitCompare(expr, okVar, failVar, loc);
        }

        return this.emitUnaryCheck(expr, false, okVar, failVar, loc);
    }

    private emitUnaryCheck(
        expr: AstNode,
        negated: boolean,
        okVar: string,
        failVar: string,
        loc: AstLocation
    ): AstNode[] {
        const valVar = this.nextTemp();
        const test = negated ? this.a.mkUnaryNot(this.load(valVar, loc), loc) : this.load(valVar, loc);
        const tag = negated ? "not" : "value";
        return [
            this.assign(valVar, expr, loc),
            this.a.mkIf(
                test,
                [this.assign(okVar, this.a.mkBool(true, loc), loc)],
                [
                    this.assign(okVar, this.a.mkBool(false, loc), loc),
                    this.assign(
                        failVar,
                        this.failRecord(tag, [this.load(valVar, loc), this.labelNode(expr, loc)], loc),
                        loc
                    ),
                ],
                loc
            ),
            this.deleteTemps([valVar], loc),
        ];
    }

    private emitAnd(values: AstNode[], index: number, okVar: string, failVar: string, loc: AstLocation): AstNode[] {
        const stmts = this.emitCondition(values[index], okVar, failVar, loc);
        if (index + 1 >= values.length) return stmts;
        const rest = this.emitAnd(values, index + 1, okVar, failVar, loc);
        stmts.push(this.a.mkIf(this.load(okVar, loc), rest, [], loc));
        return stmts;
    }

    private emitOr(values: AstNode[], index: number, okVar: string, failVar: string, loc: AstLocation): AstNode[] {
        const stmts = this.emitCondition(values[index], okVar, failVar, loc);
        if (index + 1 >= values.length) return stmts;

        const accVar = this.nextTemp();
        const restBody: AstNode[] = [
            this.assign(accVar, this.load(failVar, loc), loc),
            ...this.emitOr(values, index + 1, okVar, failVar, loc),
            this.a.mkIf(
                this.a.mkUnaryNot(this.load(okVar, loc), loc),
                [
                    this.assign(
                        failVar,
                        this.failRecord("or", [this.load(accVar, loc), this.load(failVar, loc)], loc),
                        loc
                    ),
                ],
                [],
                loc
            ),
            this.deleteTemps([accVar], loc),
        ];

        stmts.push(this.a.mkIf(this.a.mkUnaryNot(this.load(okVar, loc), loc), restBody, [], loc));
        return stmts;
    }

    private emitNot(operand: AstNode, okVar: string, failVar: string, loc: AstLocation): AstNode[] {
        if (this.a.nodeType(operand) === "Compare" && (operand.ops?.length ?? 0) >= 1) {
            const ops: unknown[] = operand.ops;
            const comparators: AstNode[] = operand.comparators;
            const opSyms = ops.map((op) => CMP_OP_SYMBOLS[this.a.opName(op) ?? ""]);
            if (opSyms.every(Boolean)) {
                if (ops.length === 1) {
                    const leftVar = this.nextTemp();
                    const rightVar = this.nextTemp();
                    const cmp = this.a.mkCompare(this.load(leftVar, loc), ops[0], this.load(rightVar, loc), loc);
                    return [
                        this.assign(leftVar, operand.left, loc),
                        this.assign(rightVar, comparators[0], loc),
                        this.a.mkIf(
                            this.a.mkUnaryNot(cmp, loc),
                            [this.assign(okVar, this.a.mkBool(true, loc), loc)],
                            [
                                this.assign(okVar, this.a.mkBool(false, loc), loc),
                                this.assign(
                                    failVar,
                                    this.failRecord(
                                        "not_cmp",
                                        [
                                            this.a.mkStr(opSyms[0], loc),
                                            this.load(leftVar, loc),
                                            this.load(rightVar, loc),
                                            this.labelNode(operand.left, loc),
                                            this.labelNode(comparators[0], loc),
                                        ],
                                        loc
                                    ),
                                    loc
                                ),
                            ],
                            loc
                        ),
                        this.deleteTemps([leftVar, rightVar], loc),
                    ];
                }
                return this.emitNotChainCompare(operand.left, ops, opSyms, comparators, okVar, failVar, loc);
            }
        }

        return this.emitUnaryCheck(operand, true, okVar, failVar, loc);
    }

    private emitNotChainCompare(
        leftExpr: AstNode,
        ops: unknown[],
        opSyms: string[],
        comparators: AstNode[],
        okVar: string,
        failVar: string,
        loc: AstLocation
    ): AstNode[] {
        const valVars = [this.nextTemp(), ...comparators.map(() => this.nextTemp())];
        const allExprs = [leftExpr, ...comparators];

        const buildLeg = (index: number): AstNode[] => {
            const cmp = this.a.mkCompare(
                this.load(valVars[index], loc),
                ops[index],
                this.load(valVars[index + 1], loc),
                loc
            );
            const shortCircuitOk = [this.assign(okVar, this.a.mkBool(true, loc), loc)];

            if (index + 1 >= ops.length) {
                const failStmts: AstNode[] = [
                    this.assign(okVar, this.a.mkBool(false, loc), loc),
                    this.assign(
                        failVar,
                        this.failRecord(
                            "not_chain",
                            [
                                this.a.mkTuple(
                                    opSyms.map((sym) => this.a.mkStr(sym, loc)),
                                    loc
                                ),
                                this.a.mkTuple(
                                    valVars.map((name) => this.load(name, loc)),
                                    loc
                                ),
                                this.a.mkTuple(
                                    allExprs.map((expr) => this.labelNode(expr, loc)),
                                    loc
                                ),
                            ],
                            loc
                        ),
                        loc
                    ),
                ];
                return [this.a.mkIf(cmp, failStmts, shortCircuitOk, loc)];
            }

            const nextVar = valVars[index + 2];
            const nextBody: AstNode[] = [
                this.assign(nextVar, comparators[index + 1], loc),
                ...buildLeg(index + 1),
                this.deleteTemps([nextVar], loc),
            ];
            return [this.a.mkIf(cmp, nextBody, shortCircuitOk, loc)];
        };

        return [
            this.assign(valVars[0], leftExpr, loc),
            this.assign(valVars[1], comparators[0], loc),
            ...buildLeg(0),
            this.deleteTemps([valVars[0], valVars[1]], loc),
        ];
    }

    private emitCompare(node: AstNode, okVar: string, failVar: string, loc: AstLocation): AstNode[] {
        const ops: unknown[] = node.ops;
        const comparators: AstNode[] = node.comparators;
        const prevVar = this.nextTemp();
        const currVar = this.nextTemp();

        const buildStep = (index: number, leftExpr: AstNode): AstNode[] => {
            const op = ops[index];
            const rightExpr = comparators[index];
            const opSym = CMP_OP_SYMBOLS[this.a.opName(op) ?? ""] ?? "?";
            const cmp = this.a.mkCompare(this.load(prevVar, loc), op, this.load(currVar, loc), loc);

            const failBranch: AstNode[] = [
                this.assign(okVar, this.a.mkBool(false, loc), loc),
                this.assign(
                    failVar,
                    this.failRecord(
                        "cmp",
                        [
                            this.a.mkStr(opSym, loc),
                            this.load(prevVar, loc),
                            this.load(currVar, loc),
                            this.labelNode(leftExpr, loc),
                            this.labelNode(rightExpr, loc),
                        ],
                        loc
                    ),
                    loc
                ),
            ];

            let passBranch: AstNode[];
            if (index + 1 >= ops.length) {
                passBranch = [this.assign(okVar, this.a.mkBool(true, loc), loc)];
            } else {
                passBranch = [
                    this.assign(prevVar, this.load(currVar, loc), loc),
                    this.assign(currVar, comparators[index + 1], loc),
                    ...buildStep(index + 1, rightExpr),
                ];
            }

            return [this.a.mkIf(cmp, passBranch, failBranch, loc)];
        };

        return [
            this.assign(prevVar, node.left, loc),
            this.assign(currVar, comparators[0], loc),
            ...buildStep(0, node.left),
            this.deleteTemps([prevVar, currVar], loc),
        ];
    }

    rewriteAssert(node: AstNode): AstNode[] {
        const loc = locationOf(node);
        const okVar = this.nextTemp();
        const failVar = this.nextTemp();
        const makeErrorArgs = node.msg != null ? [this.load(failVar, loc), node.msg] : [this.load(failVar, loc)];

        return [
            this.assign(failVar, this.a.mkNone(loc), loc),
            ...this.emitCondition(node.test, okVar, failVar, loc),
            this.a.mkIf(
                this.a.mkUnaryNot(this.load(okVar, loc), loc),
                [
                    this.deleteTemps([okVar], loc),
                    this.a.mkRaise(this.helperCall("make_error", makeErrorArgs, loc), loc),
                ],
                [this.deleteTemps([okVar, failVar], loc)],
                loc
            ),
        ];
    }

    rewriteBody(stmts: AstNode[]): AstNode[] {
        const out: AstNode[] = [];
        for (const stmt of stmts) {
            const kind = this.a.nodeType(stmt);
            if (kind === "Assert") {
                out.push(...this.rewriteAssert(stmt));
                continue;
            }
            this.walkStmt(stmt, kind);
            out.push(stmt);
        }
        return this.arr(out);
    }

    private walkStmt(stmt: AstNode, kind: string | null): void {
        switch (kind) {
            case "FunctionDef":
            case "AsyncFunctionDef":
            case "ClassDef":
            case "With":
            case "AsyncWith":
                if (Array.isArray(stmt.body)) stmt.body = this.rewriteBody(stmt.body);
                break;
            case "If":
            case "For":
            case "AsyncFor":
            case "While":
                if (Array.isArray(stmt.body)) stmt.body = this.rewriteBody(stmt.body);
                if (Array.isArray(stmt.orelse)) stmt.orelse = this.rewriteBody(stmt.orelse);
                break;
            case "Try":
            case "TryStar":
                if (Array.isArray(stmt.body)) stmt.body = this.rewriteBody(stmt.body);
                if (Array.isArray(stmt.handlers)) {
                    for (const handler of stmt.handlers) {
                        if (Array.isArray(handler.body)) handler.body = this.rewriteBody(handler.body);
                    }
                }
                if (Array.isArray(stmt.orelse)) stmt.orelse = this.rewriteBody(stmt.orelse);
                if (Array.isArray(stmt.finalbody)) stmt.finalbody = this.rewriteBody(stmt.finalbody);
                break;
            case "Match":
                if (Array.isArray(stmt.cases)) {
                    for (const matchCase of stmt.cases) {
                        if (Array.isArray(matchCase.body)) matchCase.body = this.rewriteBody(matchCase.body);
                    }
                }
                break;
        }
    }
}

export function rewriteModernAst(ast: AstNode): AstNode {
    const arr = makeArrayMaker(ast);
    if (ast && Array.isArray(ast.body)) {
        ast.body = new AssertRewriter(createModernAdapter(arr), arr).rewriteBody(ast.body);
    }
    return ast;
}

/**
 * Compile a test module with assertion rewriting enabled for that single compile call.
 * Uses `Sk.parseModule` on modern direct-AST Skulpt and `Sk.astFromParse` on legacy Skulpt.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function compileRewritten(Sk: any, source: unknown, filename: unknown): unknown {
    const execMode = new Sk.builtin.str("exec");
    if (typeof Sk.parseModule === "function") {
        const origParseModule = Sk.parseModule;
        Sk.parseModule = function (src: string, file: string) {
            const ast = origParseModule.call(this, src, file);
            return rewriteModernAst(ast);
        };
        try {
            return Sk.builtin.compile(source, filename, execMode);
        } finally {
            Sk.parseModule = origParseModule;
        }
    }

    if (typeof Sk.astFromParse === "function" && Sk.astnodes) {
        const origAstFromParse = Sk.astFromParse;
        Sk.astFromParse = function (cst: unknown, file: string, flags: unknown) {
            const ast = origAstFromParse.call(this, cst, file, flags);
            const arr = makeArrayMaker(ast);
            if (ast && Array.isArray(ast.body)) {
                ast.body = new AssertRewriter(createLegacyAdapter(Sk, arr), arr).rewriteBody(ast.body);
            }
            return ast;
        };
        try {
            return Sk.builtin.compile(source, filename, execMode);
        } finally {
            Sk.astFromParse = origAstFromParse;
        }
    }

    return Sk.builtin.compile(source, filename, execMode);
}
