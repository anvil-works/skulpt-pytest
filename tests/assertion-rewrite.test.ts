import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, test } from "@rstest/core";
import { type AstNode, compileRewritten, rewriteModernAst } from "../src/assert-rewrite";
import { type TestResult, runTests } from "../src/index";
import { runtime } from "./runtime";

function finishedById(events: Awaited<ReturnType<typeof runTests>>["events"]): Record<string, TestResult> {
    const results: Record<string, TestResult> = {};
    for (const event of events) {
        if (event.type === "test_updates") {
            for (const update of event.tests) {
                if (update.result.status === "finished") results[update.test_id] = update.result;
            }
        }
    }
    return results;
}

describe("assertion rewriting", () => {
    test("explains comparison operators, rich diffs, where-lines and approx", async () => {
        const { Sk } = runtime();
        const { exitCode, events } = await runTests(Sk, {
            files: {
                "test_cmp.py": `
import pytest

class Box:
    def __init__(self, text):
        self.text = text

def test_list_diff():
    items = ["Draft demo"]
    assert items == ["Run in standup"]

def test_list_extra():
    assert [1, 2, 3] == [1, 2]

def test_dict_diff():
    assert {"a": 1, "b": 2, "only_left": 9} == {"a": 1, "b": 3, "only_right": 8}

def test_set_diff():
    assert {1, 2} == {2, 3}

def test_multiline_str_diff_skips_common_prefix():
    prefix = "\\n".join("same %d" % i for i in range(25))
    assert prefix + "\\nactual" == prefix + "\\nexpected"

def test_long_str_diff_is_bounded():
    assert ("a" * 5000) == ("b" * 5000)

def test_operators():
    assert "z" in ["a", "b"]

def test_not_in():
    assert "a" not in ["a", "b"]

def test_is_none():
    x = 42
    assert x is None

def test_where_compound():
    box = Box("0 remaining")
    assert box.text == "1 remaining"

def test_where_call():
    items = [1, 2]
    assert len(items) == 3

def test_where_binop_grouping():
    a, b, c = 2, 3, 4
    assert a * (b + c) == 20

def test_where_binop_left_grouping():
    a, b, c = 1, 2, 3
    assert (a + b) * c == 0

def test_approx():
    assert 0.1 + 0.2 == pytest.approx(0.4)
`,
            },
        });
        expect(exitCode).toBe(1);
        const results = finishedById(events);

        expect(results["test_cmp.py::test_list_diff"].errors?.[0].message).toContain(
            "assert ['Draft demo'] == ['Run in standup']\n  At index 0 diff: 'Draft demo' != 'Run in standup'"
        );
        expect(results["test_cmp.py::test_list_extra"].errors?.[0].message).toContain(
            "Left contains 1 more item, first extra item: 3"
        );

        const dictMsg = results["test_cmp.py::test_dict_diff"].errors?.[0].message ?? "";
        expect(dictMsg).toContain("Differing items:");
        expect(dictMsg).toContain("'b': 2 != 3");
        expect(dictMsg).toContain("Left contains 1 more item: {'only_left': 9}");
        expect(dictMsg).toContain("Right contains 1 more item: {'only_right': 8}");

        const setMsg = results["test_cmp.py::test_set_diff"].errors?.[0].message ?? "";
        expect(setMsg).toContain("Extra items in the left set: 1");
        expect(setMsg).toContain("Extra items in the right set: 3");

        const strMsg = results["test_cmp.py::test_multiline_str_diff_skips_common_prefix"].errors?.[0].message ?? "";
        expect(strMsg).toContain("25 identical leading lines skipped");
        expect(strMsg).toContain("  - expected");
        expect(strMsg).toContain("  + actual");

        const longStrMsg = results["test_cmp.py::test_long_str_diff_is_bounded"].errors?.[0].message ?? "";
        expect(longStrMsg.length).toBeLessThan(1600);
        expect(longStrMsg).toContain("...");

        expect(results["test_cmp.py::test_operators"].errors?.[0].message).toContain("assert 'z' in ['a', 'b']");
        expect(results["test_cmp.py::test_not_in"].errors?.[0].message).toContain("assert 'a' not in ['a', 'b']");
        expect(results["test_cmp.py::test_is_none"].errors?.[0].message).toContain("assert 42 is None");

        const attrMsg = results["test_cmp.py::test_where_compound"].errors?.[0].message ?? "";
        expect(attrMsg).toContain("assert '0 remaining' == '1 remaining'");
        expect(attrMsg).toContain("+  where '0 remaining' = box.text");

        const callMsg = results["test_cmp.py::test_where_call"].errors?.[0].message ?? "";
        expect(callMsg).toContain("assert 2 == 3");
        expect(callMsg).toContain("+  where 2 = len(items)");

        expect(results["test_cmp.py::test_where_binop_grouping"].errors?.[0].message).toContain(
            "+  where 14 = a * (b + c)"
        );
        expect(results["test_cmp.py::test_where_binop_left_grouping"].errors?.[0].message).toContain(
            "+  where 9 = (a + b) * c"
        );

        expect(results["test_cmp.py::test_approx"].errors?.[0].message).toContain("approx(0.4");
    });

    test("preserves short-circuiting, single evaluation, deferred repr and explains and/or/not/chains", async () => {
        const { Sk } = runtime();
        const { exitCode, events } = await runTests(Sk, {
            files: {
                "test_bool.py": `
import pytest

def test_single_eval():
    it = iter([10, 20])
    assert next(it) == 10
    assert next(it) == 20

def test_and_short_circuits():
    calls = []
    def rhs():
        calls.append("called")
        return True
    with pytest.raises(AssertionError, match="assert 1 == 2"):
        assert 1 == 2 and rhs()
    assert calls == []

def test_or_short_circuits_on_pass():
    calls = []
    def rhs():
        calls.append("called")
        return False
    assert 1 == 1 or rhs()
    assert calls == []

def test_or_defers_repr_until_full_failure():
    calls = []
    class Falsey:
        def __bool__(self):
            return False
        def __repr__(self):
            calls.append("repr")
            return "<Falsey>"
    assert Falsey() or not calls
    assert calls == []

def test_explicit_message_runs_before_repr():
    calls = []
    class Falsey:
        def __bool__(self):
            return False
        def __repr__(self):
            calls.append("repr")
            return "<Falsey>"
    def make_msg():
        calls.append("msg")
        return "custom msg"
    with pytest.raises(AssertionError, match="custom msg"):
        assert Falsey(), make_msg()
    assert calls == ["msg", "repr"]

def test_container_diff_does_not_reinvoke_user_eq():
    eq_calls = []
    ne_calls = []
    class Item:
        def __eq__(self, other):
            eq_calls.append("eq")
            return False
        def __ne__(self, other):
            ne_calls.append("ne")
            return True
        def __repr__(self):
            return "Item()"
    with pytest.raises(AssertionError, match="assert \\[Item\\(\\)\\] == \\[Item\\(\\)\\]"):
        assert [Item()] == [Item()]
    assert eq_calls == ["eq"]
    assert ne_calls == []

def test_or_failure_combines_branches():
    a, b = 1, 2
    assert a == 3 or b == 4

def test_chained_compare_short_circuits():
    calls = []
    def third():
        calls.append("called")
        return 100
    with pytest.raises(AssertionError, match="assert 5 < 3"):
        assert 5 < 3 < third()
    assert calls == []

def test_chained_compare_second_leg_fails():
    x = 12
    assert 0 < x < 10

def test_not_compare():
    x = 5
    assert not (x == 5)

def test_not_chained_compare():
    x = 2
    assert not (1 < x < 3)

def test_not_chained_compare_short_circuits():
    calls = []
    def third():
        calls.append("called")
        return 10
    assert not (5 < 3 < third())
    assert calls == []

def test_not_truthy():
    items = [1, 2]
    assert not items

def test_plain_truthy_with_where():
    class Flag:
        visible = False
    f = Flag()
    assert f.visible
`,
            },
        });
        expect(exitCode).toBe(1);
        const results = finishedById(events);

        expect(results["test_bool.py::test_single_eval"].outcome).toBe("passed");
        expect(results["test_bool.py::test_and_short_circuits"].outcome).toBe("passed");
        expect(results["test_bool.py::test_or_short_circuits_on_pass"].outcome).toBe("passed");
        expect(results["test_bool.py::test_or_defers_repr_until_full_failure"].outcome).toBe("passed");
        expect(results["test_bool.py::test_explicit_message_runs_before_repr"].outcome).toBe("passed");
        expect(results["test_bool.py::test_container_diff_does_not_reinvoke_user_eq"].outcome).toBe("passed");
        expect(results["test_bool.py::test_chained_compare_short_circuits"].outcome).toBe("passed");
        expect(results["test_bool.py::test_not_chained_compare_short_circuits"].outcome).toBe("passed");

        expect(results["test_bool.py::test_or_failure_combines_branches"].errors?.[0].message).toContain(
            "assert (1 == 3 or 2 == 4)"
        );
        expect(results["test_bool.py::test_chained_compare_second_leg_fails"].errors?.[0].message).toContain(
            "assert 12 < 10"
        );
        expect(results["test_bool.py::test_not_compare"].errors?.[0].message).toContain("assert not (5 == 5)");
        expect(results["test_bool.py::test_not_chained_compare"].errors?.[0].message).toContain(
            "assert not (1 < 2 < 3)"
        );
        expect(results["test_bool.py::test_not_truthy"].errors?.[0].message).toContain("assert not [1, 2]");

        const truthyMsg = results["test_bool.py::test_plain_truthy_with_where"].errors?.[0].message ?? "";
        expect(truthyMsg).toContain("assert False");
        expect(truthyMsg).toContain("+  where False = f.visible");
    });

    test("avoids identifier collisions, cleans up caught failures, preserves tracebacks and handles broken reprs", async () => {
        const { Sk } = runtime();
        const { exitCode, events } = await runTests(Sk, {
            files: {
                "conftest.py": `
import pytest

@pytest.fixture
def failing_fixture():
    x = 1
    assert x == 2
`,
                "test_meta.py": `"""Module docstring stays intact."""
import pytest

_py_assert_0 = 7
__pytest_ar__ = None

assert 1 == 1

def test_docstring_and_clean_globals():
    assert __doc__ == "Module docstring stays intact."
    assert not any(k.startswith("py$assert") for k in globals())

def test_user_names_never_collide():
    assert _py_assert_0 == 7
    assert _py_assert_0 == 7
    __pytest_ar__ = "shadowed"
    with pytest.raises(AssertionError, match="assert False"):
        assert False
    assert __pytest_ar__ == "shadowed"

def test_class_body_clean_after_pass():
    class Box:
        assert 1 == 1
    assert not any(k.startswith("py$assert") for k in Box.__dict__)

def test_message_not_evaluated_on_pass():
    calls = []
    def make_msg():
        calls.append("ran")
        return "should not run"
    assert 1 == 1, make_msg()
    assert calls == []

def test_explicit_message_and_line_number():
    a, b = 10, 20
    if True: assert a == b, "values must match"

def test_explicit_none_message():
    assert False, None

def test_fixture_assert(failing_fixture):
    pass

def test_broken_repr_double_exception_and_truncation():
    class BadErr(Exception):
        def __str__(self):
            raise RuntimeError("str failed too")
    class BadRepr:
        def __repr__(self):
            raise BadErr("boom repr")
    with pytest.raises(AssertionError) as info:
        assert BadRepr() == 1
    assert "<[BadErr raised in repr()]>" in str(info.value)

    class LongErrRepr:
        def __repr__(self):
            raise ValueError("x" * 500)
    with pytest.raises(AssertionError) as info2:
        assert LongErrRepr() == 1
    assert "..." in str(info2.value)
    assert len(str(info2.value).splitlines()[0]) < 280

def test_bad_str_subclass_never_replaces_assertion_error():
    class BadStr(str):
        def __len__(self):
            raise RuntimeError("bad len")

    class BadReprObj:
        def __repr__(self):
            return BadStr("opaque")

    class BadErrStr(Exception):
        def __str__(self):
            return BadStr("err-detail")

    class BadReprErrObj:
        def __repr__(self):
            raise BadErrStr()

    with pytest.raises(AssertionError, match="opaque"):
        assert BadReprObj() == None
    with pytest.raises(AssertionError, match="err-detail"):
        assert BadReprErrObj() == None
    with pytest.raises(AssertionError, match="explicit-bad-str"):
        assert False, BadStr("explicit-bad-str")
`,
            },
        });
        expect(exitCode).toBe(1);
        const results = finishedById(events);

        expect(results["test_meta.py::test_docstring_and_clean_globals"].outcome).toBe("passed");
        expect(results["test_meta.py::test_user_names_never_collide"].outcome).toBe("passed");
        expect(results["test_meta.py::test_class_body_clean_after_pass"].outcome).toBe("passed");
        expect(results["test_meta.py::test_message_not_evaluated_on_pass"].outcome).toBe("passed");
        expect(results["test_meta.py::test_broken_repr_double_exception_and_truncation"].outcome).toBe("passed");
        expect(results["test_meta.py::test_bad_str_subclass_never_replaces_assertion_error"].outcome).toBe("passed");

        const explicitErr = results["test_meta.py::test_explicit_message_and_line_number"].errors?.[0];
        expect(explicitErr?.message).toContain("values must match\nassert 10 == 20");
        expect(explicitErr?.traceback).toContain("def test_explicit_message_and_line_number():");
        expect(explicitErr?.traceback).toContain("test_meta.py:36: AssertionError");
        expect(explicitErr?.traceback.match(/test_meta\.py:36:/g)?.length).toBe(1);
        expect(explicitErr?.traceback).toContain('>       if True: assert a == b, "values must match"');
        expect(explicitErr?.traceback).not.toContain("_assertion.py");

        expect(results["test_meta.py::test_explicit_none_message"].errors?.[0].message).toContain("None\nassert False");

        const fixtureErr = results["test_meta.py::test_fixture_assert"].errors?.[0];
        expect(fixtureErr?.phase).toBe("setup");
        expect(fixtureErr?.message).toContain("assert 1 == 2");
        expect(fixtureErr?.traceback).toContain("def failing_fixture():");
        expect(fixtureErr?.traceback).toContain("conftest.py:7: AssertionError");
    });

    test("supports Skulpt suspensions, restores parser hooks after syntax errors, and uses realm arrays", async () => {
        const { Sk } = runtime();
        Sk.builtinFiles.files["src/lib/_async_probe.js"] = `
var $builtinmodule = function () {
  var mod = {};
  mod.fetch_value = new Sk.builtin.func(function (n) {
    return Sk.misceval.promiseToSuspension(
      new Promise(function (resolve) { setTimeout(function () { resolve(n); }, 5); })
    );
  });
  return mod;
};
`;

        const origAstFromParse = Sk.astFromParse;
        const origParseModule = Sk.parseModule;

        // Verify all emitted AST arrays satisfy Sk.isArrayLike across VM realms (debug build check).
        const seenArrays: unknown[] = [];
        const origSymboltable = Sk.symboltable;
        Sk.symboltable = function (ast: unknown, filename: string) {
            const visit = (node: unknown) => {
                if (!node || typeof node !== "object") return;
                if (Array.isArray(node)) {
                    seenArrays.push(node);
                    node.forEach(visit);
                    return;
                }
                for (const value of Object.values(node)) visit(value);
            };
            visit(ast);
            return origSymboltable.call(this, ast, filename);
        };

        try {
            const bad = await runTests(Sk, {
                files: { "test_bad.py": "def test_bad(:\n    pass\n" },
            });
            expect(bad.exitCode).toBe(2);
            expect(Sk.astFromParse).toBe(origAstFromParse);
            expect(Sk.parseModule).toBe(origParseModule);

            const { exitCode, events } = await runTests(Sk, {
                files: {
                    "test_suspend.py": `
import _async_probe

def test_suspend_pass():
    assert _async_probe.fetch_value(7) == 7

def test_suspend_fail():
    assert _async_probe.fetch_value(7) == 8
`,
                },
            });
            expect(exitCode).toBe(1);
            expect(Sk.astFromParse).toBe(origAstFromParse);
            expect(Sk.parseModule).toBe(origParseModule);
            expect(seenArrays.length).toBeGreaterThan(0);
            expect(seenArrays.every((arr) => Sk.isArrayLike(arr))).toBe(true);

            const results = finishedById(events);
            expect(results["test_suspend.py::test_suspend_pass"].outcome).toBe("passed");
            expect(results["test_suspend.py::test_suspend_fail"].errors?.[0].message).toContain("assert 7 == 8");
            expect(results["test_suspend.py::test_suspend_fail"].errors?.[0].message).toContain(
                "+  where 7 = _async_probe.fetch_value(7)"
            );

            // Non-test code compiled afterwards must remain unrewritten (bare AssertionError).
            const plainCode = Sk.builtin.compile(
                new Sk.builtin.str("assert 1 == 2\n"),
                new Sk.builtin.str("app.py"),
                new Sk.builtin.str("exec")
            );
            let plainMessage = "unset";
            try {
                await Sk.misceval.asyncToPromise(() => Sk.builtin.exec(plainCode, {}));
            } catch (err: unknown) {
                const pyErr = err as { args?: { v?: Array<{ v?: string }> } };
                plainMessage = pyErr.args?.v?.[0]?.v ?? "";
            }
            expect(plainMessage).toBe("");
        } finally {
            Sk.symboltable = origSymboltable;
        }
    });

    test("rewriteModernAst emits valid direct-AST node shapes and preserves realm arrays", () => {
        const realmCtx = vm.createContext({});
        const RealmArray = vm.runInContext("Array", realmCtx) as ArrayConstructor;
        const realmArr = <T>(...items: T[]): T[] => {
            const out = new RealmArray<T>(items.length);
            for (let i = 0; i < items.length; i++) out[i] = items[i];
            return out;
        };
        const loc = { lineno: 5, col_offset: 4, end_lineno: 5, end_col_offset: 30 };

        // Build `assert a * (b + 1) == 10, "msg"` in modern direct-AST format inside another realm.
        const ast: AstNode = {
            _type: "Module",
            body: realmArr({
                _type: "Assert",
                test: {
                    _type: "Compare",
                    left: {
                        _type: "BinOp",
                        left: { _type: "Name", id: "a", ctx: { _type: "Load" }, ...loc },
                        op: { _type: "Mult" },
                        right: {
                            _type: "BinOp",
                            left: { _type: "Name", id: "b", ctx: { _type: "Load" }, ...loc },
                            op: { _type: "Add" },
                            right: { _type: "Constant", value: { type: "int", value: 1 }, kind: null, ...loc },
                            ...loc,
                        },
                        ...loc,
                    },
                    ops: realmArr({ _type: "Eq" }),
                    comparators: realmArr({ _type: "Constant", value: { type: "int", value: 10 }, kind: null, ...loc }),
                    ...loc,
                },
                msg: { _type: "Constant", value: { type: "str", value: "msg" }, kind: null, ...loc },
                ...loc,
            }),
            type_ignores: realmArr(),
        };

        const rewritten = rewriteModernAst(ast);
        expect(rewritten.body instanceof RealmArray).toBe(true);
        expect(rewritten.body.some((stmt: AstNode) => stmt._type === "Assert")).toBe(false);
        expect(rewritten.body.every((stmt: AstNode) => stmt.lineno === 5)).toBe(true);

        // Every generated array must belong to the AST's realm (prevents Sk.isArrayLike failure on empty arrays).
        const collectNodes = (node: unknown, nodes: AstNode[] = []): AstNode[] => {
            if (!node || typeof node !== "object") return nodes;
            if (Array.isArray(node)) {
                expect(node instanceof RealmArray).toBe(true);
                for (const item of node) collectNodes(item, nodes);
                return nodes;
            }
            nodes.push(node as AstNode);
            for (const value of Object.values(node)) collectNodes(value, nodes);
            return nodes;
        };
        const allNodes = collectNodes(rewritten);

        // Verify modern direct-AST shapes: Constant str/none/bool, Raise, Delete, Tuple, Attribute, Call.
        expect(allNodes.some((n) => n._type === "Raise" && n.cause === null)).toBe(true);
        expect(allNodes.some((n) => n._type === "Delete" && n.targets[0].ctx._type === "Del")).toBe(true);
        expect(
            allNodes.some((n) => n._type === "Constant" && n.value?.type === "str" && n.value.value === "a * (b + 1)")
        ).toBe(true);
        expect(allNodes.some((n) => n._type === "Name" && n.id === "py$ar" && n.ctx._type === "Load")).toBe(true);
    });

    if (process.env.SKULPT_DIRECT_AST_DIST) {
        test("compiles and executes live against direct-AST Skulpt when SKULPT_DIRECT_AST_DIST is set", async () => {
            const directAstDist = resolve(process.env.SKULPT_DIRECT_AST_DIST!);
            const ctx = vm.createContext({ console, setTimeout, clearTimeout, TextEncoder, TextDecoder });
            vm.runInContext(readFileSync(`${directAstDist}/skulpt.min.js`, "utf8"), ctx);
            vm.runInContext(readFileSync(`${directAstDist}/skulpt-stdlib.js`, "utf8"), ctx);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const Sk = ctx.Sk as any;
            Sk.configure({
                __future__: Sk.python3,
                output: () => {},
                read(path: string) {
                    const src = Sk.builtinFiles.files[path];
                    if (src === undefined) throw new Error(`Missing: ${path}`);
                    return src;
                },
            });
            Sk.builtinFiles.files["src/lib/_assertion.py"] = readFileSync(
                resolve("src/python/pytest/_assertion.py"),
                "utf8"
            );
            const assertMod = await Sk.misceval.asyncToPromise(() => Sk.importModule("_assertion", false, true));
            const source = `
def test_fail():
    items = ["Draft demo"]
    assert items == ["Run in standup"]

def test_not_chain():
    assert not (1 < 2 < 3)

def test_pass():
    assert 0 < 5 < 10 and (1 == 2 or 3 == 3)
`;
            const codeObj = compileRewritten(Sk, new Sk.builtin.str(source), new Sk.builtin.str("test_modern.py"));
            const globals: Record<string, unknown> = { __name__: new Sk.builtin.str("test_modern"), py$ar: assertMod };
            await Sk.misceval.asyncToPromise(() => Sk.builtin.exec(codeObj, globals));

            await Sk.misceval.asyncToPromise(() => Sk.misceval.callsimOrSuspendArray(globals.test_pass, []));

            const catchFail = async (fn: unknown) => {
                try {
                    await Sk.misceval.asyncToPromise(() => Sk.misceval.callsimOrSuspendArray(fn, []));
                    return null;
                } catch (err: unknown) {
                    const pyErr = err as {
                        args?: { v?: Array<{ v?: string }> };
                        traceback?: Array<{ lineno?: number }>;
                    };
                    return { msg: pyErr.args?.v?.[0]?.v ?? "", frames: pyErr.traceback?.length ?? 0 };
                }
            };

            const failRes = await catchFail(globals.test_fail);
            expect(failRes?.msg).toContain("assert ['Draft demo'] == ['Run in standup']");
            expect(failRes?.msg).toContain("At index 0 diff: 'Draft demo' != 'Run in standup'");
            expect(failRes?.frames).toBe(1);
            expect((await catchFail(globals.test_not_chain))?.msg).toContain("assert not (1 < 2 < 3)");
        });
    }
});
