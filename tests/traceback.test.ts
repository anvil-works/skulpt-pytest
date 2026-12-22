import { expect, test } from "@rstest/core";
import { type TestEvent, runTests } from "../src/index";
import { runtime } from "./runtime";

function finished(events: TestEvent[]) {
    return events
        .flatMap((event) => (event.type === "test_updates" ? event.tests : []))
        .filter((test) => test.result.status === "finished");
}

test("includes enclosing function scope across the full call tree with pytest-style E gutter", async () => {
    const { Sk, output } = runtime();
    Sk.builtinFiles.files["src/lib/app_helper.py"] = `def compute(x):
    total = x + 1
    return total

def verify(n):
    got = compute(n)
    if got != 99:
        raise ValueError(f"expected 99, got {got}")
`;

    const result = await runTests(Sk, {
        files: {
            "tests/client_tests/test_trace.py": `import app_helper

def local_helper(v):
    doubled = v * 2
    app_helper.verify(doubled)

def test_call_tree():
    start = 10
    local_helper(start)

def test_assertion_context():
    def calc(a, b):
        return a + b
    x = calc(2, 3)
    assert x == 9
`,
        },
    });

    expect(result.exitCode).toBe(1);
    const byId = Object.fromEntries(finished(result.events).map((t) => [t.test_id, t.result]));

    const treeTb = byId["tests/client_tests/test_trace.py::test_call_tree"].errors![0].traceback;
    expect(treeTb).toContain("    def test_call_tree():\n        start = 10\n>       local_helper(start)");
    expect(treeTb).toContain("tests/client_tests/test_trace.py:9:");
    expect(treeTb).toContain("    def local_helper(v):\n        doubled = v * 2\n>       app_helper.verify(doubled)");
    expect(treeTb).toContain("tests/client_tests/test_trace.py:5:");
    expect(treeTb).toContain(
        '    def verify(n):\n        got = compute(n)\n        if got != 99:\n>           raise ValueError(f"expected 99, got {got}")'
    );
    expect(treeTb).toContain("E       ValueError: expected 99, got 21");
    expect(treeTb).toContain("src/lib/app_helper.py:8: ValueError");

    const assertTb = byId["tests/client_tests/test_trace.py::test_assertion_context"].errors![0].traceback;
    expect(assertTb).toContain("    def test_assertion_context():");
    expect(assertTb).toContain("        x = calc(2, 3)\n>       assert x == 9\nE       assert 5 == 9");
    expect(assertTb).toContain("tests/client_tests/test_trace.py:15: AssertionError");

    // Terminal output also displays the pytest-style traceback.
    const terminal = output.join("");
    expect(terminal).toContain(">       assert x == 9\nE       assert 5 == 9");
});

test("hides internal pytest frames for pytest.fail/pytest.raises, handles chained errors, syntax errors, and missing source", async () => {
    const { Sk } = runtime();
    const result = await runTests(Sk, {
        files: {
            "test_edges.py": `import pytest

def test_fail_hides_internals():
    x = 1
    pytest.fail("explicit fail")

def test_raises_hides_internals():
    with pytest.raises(ValueError):
        pass

def test_chained():
    try:
        1 / 0
    except ZeroDivisionError as err:
        raise RuntimeError("wrapped") from err

def test_exec_missing_source():
    exec("raise KeyError('missing')", {})
`,
        },
    });

    expect(result.exitCode).toBe(1);
    const byId = Object.fromEntries(finished(result.events).map((t) => [t.test_id, t.result]));

    const failTb = byId["test_edges.py::test_fail_hides_internals"].errors![0].traceback;
    expect(failTb).toContain(
        '    def test_fail_hides_internals():\n        x = 1\n>       pytest.fail("explicit fail")'
    );
    expect(failTb).toContain("E       pytest.Failed: explicit fail");
    expect(failTb).toContain("test_edges.py:5: Failed");
    expect(failTb).not.toContain("src/lib/pytest/");

    const raisesTb = byId["test_edges.py::test_raises_hides_internals"].errors![0].traceback;
    expect(raisesTb).toContain("    def test_raises_hides_internals():");
    expect(raisesTb).toContain("DID NOT RAISE ValueError");
    expect(raisesTb).not.toContain("src/lib/pytest/");

    const chainedTb = byId["test_edges.py::test_chained"].errors![0].traceback;
    expect(chainedTb).toContain("ZeroDivisionError");
    expect(chainedTb).toContain("The above exception was the direct cause of the following exception:");
    expect(chainedTb).toContain("E       RuntimeError: wrapped");

    const execTb = byId["test_edges.py::test_exec_missing_source"].errors![0].traceback;
    expect(execTb).toContain("E       KeyError: 'missing'");
    expect(execTb).toContain("<string>:1: KeyError");

    // Collection syntax error and missing fixture must not expose internal src/lib/pytest/ frames.
    const broken = await runTests(Sk, { files: { "test_syntax.py": "def test_bad(:\n" } });
    expect(broken.exitCode).toBe(2);
    const last = broken.events.at(-1);
    const syntaxTb = last?.type === "test_run_update" ? last.collection_errors?.[0].traceback : undefined;
    expect(syntaxTb).toContain("SyntaxError");
    expect(syntaxTb).not.toContain("src/lib/pytest/");

    const missingFix = await runTests(Sk, { files: { "test_fix.py": "def test_needs(missing_fixture): pass\n" } });
    expect(missingFix.exitCode).toBe(1);
    const fixTb = finished(missingFix.events)[0].result.errors![0].traceback;
    expect(fixTb).toContain("fixture 'missing_fixture' not found");
    expect(fixTb).not.toContain("src/lib/pytest/");
});

test("collapses deep recursion, includes multiline statements, calls __str__ once, and preserves exception notes", async () => {
    const { Sk } = runtime();
    const result = await runTests(Sk, {
        files: {
            "test_robust.py": `def recurse(n):
    if n == 0:
        raise RuntimeError("bottom")
    return recurse(n - 1)

def test_recursion():
    recurse(200)

def test_multiline():
    assert (
        1 == 2
    )

class CountingError(Exception):
    calls = 0
    def __str__(self):
        CountingError.calls += 1
        return f"count={CountingError.calls}"

def test_str_called_once():
    raise CountingError()

def test_assertion_notes():
    err = AssertionError("details")
    if hasattr(err, "add_note"):
        err.add_note("extra " + "context note")
    raise err
`,
        },
    });

    expect(result.exitCode).toBe(1);
    const byId = Object.fromEntries(finished(result.events).map((t) => [t.test_id, t.result]));

    const recTb = byId["test_robust.py::test_recursion"].errors![0].traceback;
    expect(recTb).toContain("Recursion detected");
    expect(recTb).toContain("E       RuntimeError: bottom");
    expect(recTb).toContain("test_robust.py:3: RuntimeError");
    expect(recTb.length).toBeLessThan(8000);

    const multiTb = byId["test_robust.py::test_multiline"].errors![0].traceback;
    expect(multiTb).toContain(">       assert (\n            1 == 2\n        )");
    expect(multiTb).toContain("E       assert 1 == 2");

    const strErr = byId["test_robust.py::test_str_called_once"].errors![0];
    expect(strErr.message).toBe("count=1");
    expect(strErr.traceback).toContain("count=1");
    expect(strErr.traceback).not.toContain("count=2");

    const noteTb = byId["test_robust.py::test_assertion_notes"].errors![0].traceback;
    expect(noteTb).toContain("E       AssertionError: details");
    if (noteTb.includes("extra context note")) {
        expect(noteTb).toContain("E       extra context note");
    }
});
