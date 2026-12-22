# skulpt-pytest

A first pytest-compatible module for Python running in Skulpt. Tests execute in
an existing browser Python environment, including app modules and suspended
JavaScript calls. This is an explicit API subset, not upstream pytest.

## Embedding

```ts
import { runTests } from '@anvil-works/skulpt-pytest';

const result = await runTests(Sk, {
  files: { 'tests/client_tests/test_example.py': 'def test_example(): assert 1 == 1' },
  onEvent: event => console.log(event),
});
console.log(result.exitCode);
```

Configure Skulpt normally. Its `read` callback must serve
`Sk.builtinFiles.files`, including any split stdlib chunks. `installPytest(Sk)`
registers the module sources there; `runTests` also calls it automatically.
The package preserves the host's imports, output and suspension handling and
ships without a Skulpt runtime dependency.

Supply `test_*.py`, `*_test.py` and relevant ancestor `conftest.py` files in the
manifest. App/support imports continue through the host's normal importer; the
manifest is not a filesystem. Each run re-creates its test modules and restores
their temporary module/source-cache entries afterwards. Imported app state
remains owned by the host; use a fresh browser/runtime for a fresh app.

`targets` selects virtual directories, files, `file.py::test_function` IDs,
and unittest classes or methods such as `file.py::TestCase::test_method`.
`keywordExpression` filters collected tests with pytest's `-k` boolean substring
syntax (`and`, `or`, `not`, parentheses; matching path segments, class/test names,
parametrize IDs, markers and function attributes; invalid syntax exits 4).
`collectOnly: true` discovers tests and validates selection without running any
tests or fixtures, omitting `counts` from the completion event.
Discovery imports all test modules before selection so it can report the full
inventory; a collection error in any of them prevents execution.
Module-level skips are reported in the completion event's `collection_skips`
array (`file_path`, `reason`), without fabricated test cases. `counts.skipped`
includes those records as well as skipped tests. Skipped conftests block their
subtrees and are reported once per conftest; this includes root conftests in the
browser manifest. Selection does not suppress collection skips elsewhere in the
manifest. A run with no selected test cases still exits 5, including when every
module skips during collection.
Events are `discovered_tests`, `test_updates` and `test_run_update`, with separate
setup/call/teardown errors. Each finished test includes nonempty `stdout`/`stderr`
captured across setup, call and teardown. Pytest's terminal report, Python output
during collection and `capsys.disabled()` all write to the host streams. Exit codes: 0
(passed), 1 (test/setup/teardown failure), 2 (collection error), 4 (unknown target)
and 5 (no tests). One run can be active per runtime. `Sk.pytest` holds its source,
targets, event callback and active state for the native bridge.

## Supported API

- Function tests and rewritten assertions in manifest test modules (`test_*.py`,
  `*_test.py`) and `conftest.py` (comparisons, `and`/`or`/`not`, chained
  comparisons, `where` lines for compound expressions, list/tuple/dict/set/string
  diffs, and lazy explicit messages) with original source lines and native
  tracebacks. Imported app/helper modules are not rewritten and
  `pytest.register_assert_rewrite` is unsupported.
- `pytest.mark.parametrize`: names, rows, stacked combinations, IDs, `pytest.param`
  and indirect arguments. Empty parameter sets skip; malformed rows are errors.
- Function, module and session fixtures, conftest overrides, `autouse`, names,
  return/yield values and function-scoped fixture `params`/`ids`. Dependencies are
  cached per definition and scope; broader fixtures cannot use narrower ones.
- `request.param`, `scope`, `fixturename`, `addfinalizer` and `getfixturevalue`.
  Cached dependencies remain available during teardown; creating a new fixture
  during teardown fails explicitly.
- Function-scoped `monkeypatch` and `pytest.MonkeyPatch`: reversible object/class/
  module attributes, dotted import targets, dictionary entries, `context` and `undo`.
- Function-scoped `capsys`: Python `sys.stdout`/`sys.stderr` text capture,
  draining `readouterr()` results with `.out`/`.err` or tuple unpacking, and nested
  `disabled()` contexts. Cleanup restores the exact original streams and forwards
  unread output to the enclosing test report at phase boundaries. `readouterr()`
  clears the fixture's unread text; earlier phases already in the report remain.
  `disabled()` bypasses fixture and automatic test capture. Capture covers Python
  text streams; it does not capture JavaScript console output, file descriptors,
  stdin or Python logging records as a separate field.
- `pytest.approx`: numeric scalars and flat lists/tuples/dicts, with relative and
  absolute tolerances and `nan_ok`. Nonnumeric entries compare exactly.
- `raises`, `fail`, `skip`, `xfail`; `skip`, boolean `skipif`, `xfail` and
  `usefixtures` marks on functions/parameter rows. Module `pytestmark` is supported.
  Skip and `xfail(run=False)` avoid setup. Strict XPASS fails; non-strict XPASS
  reports `xpassed` without failing. Conditional marks require a reason.
- `raises(ExceptionType, match=..., check=predicate)` checks type, regex and then
  predicate truthiness. Predicate exceptions propagate; callable-form kwargs
  continue to be passed to the called function. The exception type is required.
- `skip(..., allow_module_level=True)` and `importorskip(module, reason=...)`.
  `importorskip` returns the requested dotted module and skips `ModuleNotFoundError`
  by default (including a missing dependency inside that module). Plain
  `ImportError` propagates unless `exc_type=ImportError` is supplied; other import
  failures propagate. `minversion` comparisons are explicitly unsupported.

Results distinguish `passed`, `failed`, `error`, `skipped`, `xfailed` and `xpassed`.
Fixture cleanup is LIFO and continues after a cleanup error. Module fixtures close
at the last selected test of that module; session fixtures close before completion,
including when the host callback aborts a run.

`unittest.TestCase` methods run on a fresh instance with `setUp` and `tearDown`.
Unittest assertions stop the method on failure and appear in its traceback.
Subclass constructors must accept the method name, as in CPython.
Class and module setup/teardown run around the selected tests. `expectedFailure`
reports an expected failure or failing unexpected success. Failed subtests keep
their labels and tracebacks in the parent method's result. Class cleanup and cleanup registered by a module hook run at the end of their
respective scopes. Fixture arguments, parametrisation and plain pytest test
classes are outside this subset.

Class/package/dynamic fixture scopes, parametrized module/session fixtures,
parametrisation `scope=`, keyword-only/positional-only fixture arguments,
generator tests, string mark conditions and CLI flags are unsupported.
There are no filesystem/environment fixtures, plugin hooks, collection output capture,
NumPy/Decimal/nested `approx` or hidden parameter IDs.
The chosen Skulpt formatter does not render exception groups or exception notes.

[Writing tests](docs/writing-tests.md) gives agents a copyable example and the
supported boundary. Sources remain supplied by the host; no npm Skulpt publish
is required for local development.

## Development

Use a Skulpt build with `unittest.TestCase.run` for `TestCase` discovery and
execution. CI builds the [pinned Skulpt revision](https://github.com/anvil-works/skulpt/commit/d0fb68e134d217375d505ba53791f5efaa1d2d9a).

```sh
pnpm install
pnpm exec playwright install chromium
export SKULPT_DIST=/absolute/path/to/skulpt/dist
pnpm test
pnpm check
pnpm lint
pnpm build
pnpm test:package
pnpm dev
```

Formatting and linting use Biome (`pnpm lint`, `pnpm lint:fix`). Without
`SKULPT_DIST`, development looks in `../skulpt/dist`. CI builds the pinned
Skulpt commit. Library builds use Rslib, the browser harness uses Rsbuild, and
Node/browser tests use Rstest. The harness intentionally includes a failed test
so its traceback and fixture cleanup are visible.

Selected [upstream pytest tests](tests/upstream/README.md) retain source
attribution and the MIT licence. The new integration checks cover the host
boundary, suspension and fixture lifetimes.
