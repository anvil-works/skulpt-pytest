import { expect, test } from "@rstest/core";
import { runTests } from "../src/index";
import { runtime } from "./runtime";

test("streams pytest terminal output for all outcomes, dual call/teardown errors, and collection skips", async () => {
    const { Sk, output } = runtime();
    const snapshots: string[] = [];
    const result = await runTests(Sk, {
        files: {
            "test_optional.py": "import pytest\npytest.skip('optional skipped', allow_module_level=True)\n",
            "test_suite.py": `import sys
import pytest

@pytest.fixture
def bad_setup():
    print('setup print')
    raise RuntimeError('fixture boom')

@pytest.fixture
def bad_teardown():
    yield
    print('teardown print')
    raise RuntimeError('teardown boom')

def test_pass():
    print('passing secret')

def test_fail():
    print('fail stdout')
    sys.stderr.write('fail stderr\\n')
    assert 1 == 2

def test_setup_err(bad_setup):
    pass

def test_call_and_teardown(bad_teardown):
    print('call print')
    assert False, 'call failed'

@pytest.mark.skip(reason='not ready')
def test_skip():
    pass

@pytest.mark.xfail(reason='known bug')
def test_xfail():
    assert False

@pytest.mark.xfail(reason='fixed upstream')
def test_xpass():
    assert True
`,
        },
        onEvent(event) {
            if (event.type === "test_updates" && event.tests[0].result.status === "finished") {
                snapshots.push(output.join(""));
            }
        },
    });

    expect(result.exitCode).toBe(1);
    // Progress streams live as tests finish, before the post-run summary.
    expect(snapshots[0]).toContain("test_suite.py .");
    expect(snapshots[0]).not.toContain("FAILURES");

    const text = output.join("");
    expect(text).toContain("============================= test session starts ==============================");
    expect(text).toContain("collected 7 items / 1 skipped");
    expect(text).toContain("test_suite.py .FEEsxX");
    expect(text).toContain("[100%]");
    expect(text).toContain("==================================== ERRORS ====================================");
    expect(text).toContain("ERROR at setup of test_suite.py::test_setup_err");
    expect(text).toContain("setup print");
    expect(text).toContain("ERROR at teardown of test_suite.py::test_call_and_teardown");
    expect(text).toContain("=================================== FAILURES ===================================");
    expect(text).toContain("test_suite.py::test_fail");
    expect(text).toContain("fail stdout");
    expect(text).toContain("fail stderr");
    expect(text).not.toContain("passing secret");
    // Captured output for a test with both call and teardown errors is printed once (the source line also appears in the traceback).
    expect(text.match(/^call print$/gm)).toHaveLength(1);
    expect(text).toContain("=========================== short test summary info ============================");
    expect(text).toContain("FAILED test_suite.py::test_fail - assert 1 == 2");
    expect(text).toContain("ERROR test_suite.py::test_setup_err - fixture boom");
    expect(text).toContain("FAILED test_suite.py::test_call_and_teardown - call failed");
    expect(text).toContain("ERROR test_suite.py::test_call_and_teardown - teardown boom");
    expect(text).toContain("SKIPPED test_suite.py::test_skip - not ready");
    expect(text).toContain("XFAIL test_suite.py::test_xfail - known bug");
    expect(text).toContain("XPASS test_suite.py::test_xpass - fixed upstream");
    expect(text).toContain("SKIPPED test_optional.py - optional skipped");
    // test_call_and_teardown failed during call and errored in teardown, so the terminal footer counts both.
    expect(text).toMatch(/2 failed, 1 passed, 2 skipped, 1 xfailed, 1 xpassed, 2 errors in \d+\.\d{2}s/);
});

test("reports deselected counts, filtered collect-only trees, collection errors, usage errors, and empty runs", async () => {
    const files = {
        "test_a.py": "def test_alpha(): pass\ndef test_beta(): pass\n",
    };

    // Filtered execution (-k)
    {
        const { Sk, output } = runtime();
        const res = await runTests(Sk, { files, keywordExpression: "alpha" });
        expect(res.exitCode).toBe(0);
        const text = output.join("");
        expect(text).toContain("collected 2 items / 1 deselected / 1 selected");
        expect(text).toContain("test_a.py .");
        expect(text).toContain("[100%]");
        expect(text).toMatch(/1 passed, 1 deselected in \d+\.\d{2}s/);
    }

    // Filtered collect-only lists only selected tests
    {
        const { Sk, output } = runtime();
        const res = await runTests(Sk, { files, keywordExpression: "alpha", collectOnly: true });
        expect(res.exitCode).toBe(0);
        const text = output.join("");
        expect(text).toContain("collected 2 items / 1 deselected / 1 selected");
        expect(text).toContain("<Module test_a.py>\n  <Function test_alpha>");
        expect(text).not.toContain("test_beta");
        expect(text).toMatch(/1 test collected, 1 deselected in \d+\.\d{2}s/);
    }

    // Filtered collect-only matching nothing
    {
        const { Sk, output } = runtime();
        const res = await runTests(Sk, { files, keywordExpression: "missing", collectOnly: true });
        expect(res.exitCode).toBe(5);
        const text = output.join("");
        expect(text).toContain("collected 2 items / 2 deselected / 0 selected");
        expect(text).not.toContain("<Function");
        expect(text).toMatch(/2 deselected in \d+\.\d{2}s/);
    }

    // Collection error
    {
        const { Sk, output } = runtime();
        const res = await runTests(Sk, { files: { "test_broken.py": "def test_bad(:\n" } });
        expect(res.exitCode).toBe(2);
        const text = output.join("");
        expect(text).toContain("collected 0 items / 1 error");
        expect(text).toContain("ERROR collecting test_broken.py");
        expect(text).toContain("Interrupted: 1 error during collection");
        expect(text).toMatch(/1 error in \d+\.\d{2}s/);
    }

    // Usage errors (-k syntax and unknown target)
    {
        const { Sk, output } = runtime();
        const res = await runTests(Sk, { files, keywordExpression: "and" });
        expect(res.exitCode).toBe(4);
        expect(output.join("")).toContain("ERROR: Wrong expression passed to '-k': and");
    }
    {
        const { Sk, output } = runtime();
        const res = await runTests(Sk, { files, targets: ["test_missing.py"] });
        expect(res.exitCode).toBe(4);
        expect(output.join("")).toContain("ERROR: test target not found: test_missing.py");
    }

    // Empty run
    {
        const { Sk, output } = runtime();
        const res = await runTests(Sk, { files: {} });
        expect(res.exitCode).toBe(5);
        expect(output.join("")).toMatch(/no tests ran in \d+\.\d{2}s/);
    }

    // Non-string xfail reason and unavailable sys.stdout do not crash the reporter
    {
        const { Sk, output } = runtime();
        const res = await runTests(Sk, {
            files: {
                "test_reason.py":
                    "import pytest\n@pytest.mark.xfail(reason=123)\ndef test_int_reason():\n    assert False\n",
            },
        });
        expect(res.exitCode).toBe(0);
        expect(output.join("")).toContain("XFAIL test_reason.py::test_int_reason - 123");
    }
    {
        const { Sk } = runtime();
        const sys = await Sk.misceval.asyncToPromise(() => Sk.importModule("sys", false, true));
        const prevStdout = sys.$d.stdout;
        sys.$d.stdout = Sk.builtin.none.none$;
        try {
            const res = await runTests(Sk, { files: { "test_none.py": "def test_ok(): pass\n" } });
            expect(res.exitCode).toBe(0);
        } finally {
            sys.$d.stdout = prevStdout;
        }
    }
});
