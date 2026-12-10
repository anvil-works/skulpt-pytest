"""Minimal pytest-compatible terminal reporter writing to the host stdout stream."""
import time

_WIDTH = 80

_OUTCOME_SYMBOLS = {
    'passed': '.',
    'failed': 'F',
    'error': 'E',
    'skipped': 's',
    'xfailed': 'x',
    'xpassed': 'X',
}

_SUMMARY_TAGS = {
    'failed': 'FAILED',
    'error': 'ERROR',
    'skipped': 'SKIPPED',
    'xfailed': 'XFAIL',
    'xpassed': 'XPASS',
}

_COUNT_ORDER = ('failed', 'passed', 'skipped', 'xfailed', 'xpassed', 'error')


def _plural(count, singular, plural=None):
    return singular if count == 1 else (plural or singular + 's')


def _strip_trailing_newline(text):
    if text.endswith('\r\n'):
        return text[:-2]
    if text.endswith('\n'):
        return text[:-1]
    return text


def _first_line(text):
    if text is None or text == '':
        return ''
    for line in str(text).splitlines():
        stripped = line.strip()
        if stripped:
            return stripped
    return ''


def _error_label(test_id, error):
    subtest = error.get('subtest')
    return '%s %s' % (test_id, subtest) if subtest else test_id


def _format_error(error):
    tb = _strip_trailing_newline(str(error.get('traceback') or ''))
    if tb.strip():
        return tb
    err_type = error.get('type')
    message = str(error.get('message') or '')
    if err_type and not message.startswith(str(err_type)):
        return '%s: %s' % (err_type, message)
    return message


class TerminalReporter:
    def __init__(self, stream):
        self._stream = stream
        self._started = time.time()
        self._current_path = None
        self._line_len = 0
        self._has_progress = False
        self._results = []

    def _write(self, text):
        if self._stream is None:
            return
        self._stream.write(text)
        flush = getattr(self._stream, 'flush', None)
        if flush is not None:
            flush()

    def _line(self, text=''):
        self._write(text + '\n')

    def _sep(self, title, fill='='):
        label = ' %s ' % title
        if len(label) + 2 >= _WIDTH:
            self._line('%s%s%s' % (fill, label, fill))
            return
        remaining = _WIDTH - len(label)
        left = remaining // 2
        right = remaining - left
        self._line(fill * left + label + fill * right)

    def _elapsed(self):
        return max(0.0, time.time() - self._started)

    def _write_captured(self, result):
        stdout = result.get('stdout')
        if stdout:
            self._sep('Captured stdout', '-')
            self._line(_strip_trailing_newline(stdout))
        stderr = result.get('stderr')
        if stderr:
            self._sep('Captured stderr', '-')
            self._line(_strip_trailing_newline(stderr))

    def session_start(self):
        self._sep('test session starts', '=')

    def usage_error(self, message):
        self._line('ERROR: ' + message)

    def collection_finish(self, total, deselected=0, selected=None, errors=0, skips=0):
        line = 'collected %d %s' % (total, _plural(total, 'item'))
        if errors:
            line += ' / %d %s' % (errors, _plural(errors, 'error'))
        if skips:
            line += ' / %d skipped' % skips
        if deselected:
            selected_count = (total - deselected) if selected is None else selected
            line += ' / %d deselected / %d selected' % (deselected, selected_count)
        self._line(line)

    def collect_only(self, selected, deselected=0, skips=0):
        if selected:
            self._line()
            current = None
            for case in selected:
                if case.path != current:
                    current = case.path
                    self._line('<Module %s>' % current)
                self._line('  <Function %s>' % case.name)
        self._line()
        parts = []
        if selected:
            parts.append('%d %s collected' % (len(selected), _plural(len(selected), 'test')))
        elif not deselected and not skips:
            parts.append('no tests collected')
        if skips:
            parts.append('%d skipped' % skips)
        if deselected:
            parts.append('%d deselected' % deselected)
        self._sep('%s in %.2fs' % (', '.join(parts), self._elapsed()), '=')

    def start_test(self, case):
        if case.path != self._current_path:
            if not self._has_progress:
                self._line()
            self._has_progress = True
            self._current_path = case.path
            prefix = case.path + ' '
            self._write(prefix)
            self._line_len = len(prefix)

    def finish_test(self, case, result, completed, total, close_file):
        self._results.append((case.test_id, result))
        symbol = _OUTCOME_SYMBOLS.get(result.get('outcome'), '?')
        self._write(symbol)
        self._line_len += len(symbol)
        if close_file:
            pct = (completed * 100) // total if total else 100
            pct_label = '[%3d%%]' % pct
            padding = max(1, _WIDTH - self._line_len - len(pct_label))
            self._line(' ' * padding + pct_label)
            self._current_path = None
            self._line_len = 0

    def summary(self, counts, collection_errors=(), collection_skips=(), deselected=0):
        error_blocks = []
        for err in collection_errors:
            error_blocks.append(('ERROR collecting ' + err['file_path'], _format_error(err), None))
        for test_id, result in self._results:
            errors = result.get('errors') or ()
            phase_errors = [err for err in errors if err.get('phase') != 'call']
            # Defer captured output to FAILURES when a test also has a call error so it is not printed twice.
            has_call_error = any(err.get('phase') == 'call' for err in errors)
            for idx, err in enumerate(phase_errors):
                capture = result if (idx == len(phase_errors) - 1 and not has_call_error) else None
                error_blocks.append(('ERROR at %s of %s' % (err['phase'], _error_label(test_id, err)), _format_error(err), capture))

        failure_blocks = []
        for test_id, result in self._results:
            call_errors = [err for err in (result.get('errors') or ()) if err.get('phase') == 'call']
            for idx, err in enumerate(call_errors):
                capture = result if idx == len(call_errors) - 1 else None
                failure_blocks.append((_error_label(test_id, err), _format_error(err), capture))

        if error_blocks:
            self._line()
            self._sep('ERRORS', '=')
            for title, body, capture in error_blocks:
                self._sep(title, '_')
                self._line(body)
                if capture is not None:
                    self._write_captured(capture)

        if failure_blocks:
            self._line()
            self._sep('FAILURES', '=')
            for title, body, capture in failure_blocks:
                self._sep(title, '_')
                self._line(body)
                if capture is not None:
                    self._write_captured(capture)

        short_lines = []
        for test_id, result in self._results:
            outcome = result.get('outcome')
            tag = _SUMMARY_TAGS.get(outcome)
            if not tag:
                continue
            errors = result.get('errors') or ()
            if outcome in ('failed', 'error') and errors:
                for err in errors:
                    err_tag = 'FAILED' if err.get('phase') == 'call' else 'ERROR'
                    label = _error_label(test_id, err)
                    detail = _first_line(err.get('message'))
                    short_lines.append('%s %s - %s' % (err_tag, label, detail) if detail else '%s %s' % (err_tag, label))
            else:
                detail = _first_line(result.get('reason'))
                short_lines.append('%s %s - %s' % (tag, test_id, detail) if detail else '%s %s' % (tag, test_id))
        for skip in collection_skips:
            detail = _first_line(skip.get('reason'))
            path = skip['file_path']
            short_lines.append('SKIPPED %s - %s' % (path, detail) if detail else 'SKIPPED %s' % path)
        for err in collection_errors:
            detail = _first_line(err.get('message'))
            path = err['file_path']
            short_lines.append('ERROR %s - %s' % (path, detail) if detail else 'ERROR %s' % path)

        if not error_blocks and not failure_blocks:
            self._line()

        if short_lines:
            self._sep('short test summary info', '=')
            for line in short_lines:
                self._line(line)

        if collection_errors:
            n = len(collection_errors)
            self._sep('Interrupted: %d %s during collection' % (n, _plural(n, 'error')), '!')

        # A test that fails during call AND errors in teardown has outcome 'error' in structured counts,
        # but pytest's terminal summary tallies both the failure and the teardown error.
        extra_call_failures = sum(
            1 for _, result in self._results
            if result.get('outcome') == 'error'
            and any(err.get('phase') == 'call' for err in (result.get('errors') or ()))
        )

        parts = []
        for key in _COUNT_ORDER:
            count = counts.get(key, 0) if counts else 0
            if key == 'failed':
                count += extra_call_failures
            elif key == 'error':
                count += len(collection_errors)
            if count:
                label = _plural(count, 'error') if key == 'error' else key
                parts.append('%d %s' % (count, label))
            if key == 'skipped' and deselected:
                parts.append('%d deselected' % deselected)

        summary_text = ', '.join(parts) if parts else 'no tests ran'
        self._sep('%s in %.2fs' % (summary_text, self._elapsed()), '=')
