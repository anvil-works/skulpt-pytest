"""Pytest-style failure traceback formatting with enclosing function source context."""
import linecache
import traceback

_FRAME_SEP = ('_ ' * 40).rstrip()
_MAX_FUNC_CONTEXT = 50
_MAX_MODULE_CONTEXT = 6
_MAX_STATEMENT_LINES = 10
_MAX_CONSECUTIVE_REPEAT = 3
_MAX_TOTAL_FRAMES = 40
_HEAD_FRAMES = 10
_TAIL_FRAMES = 30
_UNSET = object()


def _safe_str(value):
    try:
        return str(value)
    except BaseException as err:
        return '<unprintable %s: %s>' % (type(value).__name__, type(err).__name__)


def _collect_frames(tb):
    frames = []
    cur = tb
    while cur is not None:
        frame = cur.tb_frame
        code = frame.f_code
        filename = code.co_filename
        if not filename.startswith(('src/lib/pytest/', 'src/lib/unittest/')):
            frames.append((
                filename,
                code.co_name,
                getattr(code, 'co_firstlineno', None),
                cur.tb_lineno,
            ))
        cur = cur.tb_next
    return frames


def _collapse_frames(frames):
    """Collapse repeated recursive frames and cap total depth so leaf frames are never truncated away."""
    collapsed = []
    idx = 0
    total = len(frames)
    while idx < total:
        key = (frames[idx][0], frames[idx][1], frames[idx][3])
        run_end = idx + 1
        while run_end < total and (frames[run_end][0], frames[run_end][1], frames[run_end][3]) == key:
            run_end += 1
        run_len = run_end - idx
        if run_len > _MAX_CONSECUTIVE_REPEAT + 1:
            collapsed.extend(frames[idx:idx + _MAX_CONSECUTIVE_REPEAT])
            omitted = run_len - _MAX_CONSECUTIVE_REPEAT - 1
            collapsed.append(('__omitted__', '!!! Recursion detected (%d repeated frames omitted) !!!' % omitted, None, 0))
            collapsed.append(frames[run_end - 1])
        else:
            collapsed.extend(frames[idx:run_end])
        idx = run_end

    if len(collapsed) > _MAX_TOTAL_FRAMES:
        omitted = len(collapsed) - _HEAD_FRAMES - _TAIL_FRAMES
        return (
            collapsed[:_HEAD_FRAMES]
            + [('__omitted__', '!!! %d frames omitted !!!' % omitted, None, 0)]
            + collapsed[-_TAIL_FRAMES:]
        )
    return collapsed


def _statement_end_lineno(lines, lineno):
    """Extend `lineno` through continuation lines of a multiline parenthesized or backslash-continued statement."""
    limit = min(len(lines), lineno + _MAX_STATEMENT_LINES - 1)
    depth = 0
    quote = None
    cur = lineno
    while cur <= limit:
        text = lines[cur - 1].rstrip('\r\n')
        i = 0
        n = len(text)
        while i < n:
            ch = text[i]
            if quote is not None:
                if ch == '\\':
                    i += 2
                    continue
                if text[i:i + len(quote)] == quote:
                    i += len(quote)
                    quote = None
                    continue
                i += 1
                continue
            if ch == '#':
                break
            if ch in ('"', "'"):
                if text[i:i + 3] == ch * 3:
                    quote = ch * 3
                    i += 3
                else:
                    quote = ch
                    i += 1
                continue
            if ch in '([{':
                depth += 1
            elif ch in ')]}':
                depth = max(0, depth - 1)
            i += 1
        if depth == 0 and quote is None and not text.rstrip().endswith('\\'):
            return cur
        cur += 1
    return limit


def _frame_source_lines(filename, func_name, firstlineno, lineno):
    if not isinstance(lineno, int) or lineno < 1:
        return None
    try:
        lines = linecache.getlines(filename)
    except BaseException:
        return None
    if not lines or lineno > len(lines):
        return None

    if func_name == '<module>':
        start = max(1, lineno - _MAX_MODULE_CONTEXT)
    elif isinstance(firstlineno, int) and 1 <= firstlineno <= lineno:
        start = max(firstlineno, lineno - _MAX_FUNC_CONTEXT)
    else:
        start = max(1, lineno - _MAX_MODULE_CONTEXT)

    while start < lineno and not lines[start - 1].strip():
        start += 1

    end = _statement_end_lineno(lines, lineno)
    raw_slice = [line.rstrip('\r\n') for line in lines[start - 1:end]]
    indents = [len(line) - len(line.lstrip(' \t')) for line in raw_slice if line.strip()]
    common_indent = min(indents) if indents else 0
    return [
        (start + idx, line[common_indent:] if len(line) >= common_indent else line.lstrip(' \t'))
        for idx, line in enumerate(raw_slice)
    ]


def _exception_only_text(error, exc_only_lines=None):
    if exc_only_lines is not None:
        return ''.join(exc_only_lines)
    try:
        return ''.join(traceback.format_exception_only(type(error), error))
    except BaseException:
        msg = _safe_str(error)
        return ('%s: %s\n' % (type(error).__name__, msg)) if msg else (type(error).__name__ + '\n')


def _format_exception_lines(error, exc_only_lines=None):
    formatted = _exception_only_text(error, exc_only_lines)
    lines = formatted.splitlines()
    if not lines:
        return ['E       ' + type(error).__name__]
    # For rewritten assertions (AssertionError: assert ...), omit the redundant AssertionError prefix
    # to match pytest's `E       assert ...` gutter while preserving any trailing exception notes.
    if type(error) is AssertionError and lines[0].startswith('AssertionError: assert '):
        lines[0] = lines[0][len('AssertionError: '):]
    return ['E       ' + line for line in lines]


def _format_single(error, tb, exc_only_lines=None):
    frames = _collapse_frames(_collect_frames(tb))
    if not frames:
        return _exception_only_text(error, exc_only_lines)

    out = []
    exc_name = type(error).__name__
    for idx, (filename, func_name, firstlineno, lineno) in enumerate(frames):
        is_last = idx == len(frames) - 1
        if filename == '__omitted__':
            out.append(func_name)
        else:
            src = _frame_source_lines(filename, func_name, firstlineno, lineno)
            if src is not None:
                for ln, text in src:
                    if ln == lineno:
                        out.append(('>   ' + text) if text else '>')
                    else:
                        out.append(('    ' + text) if text else '')
                if is_last:
                    out.extend(_format_exception_lines(error, exc_only_lines))
                out.append('')
                if is_last:
                    out.append('%s:%d: %s' % (filename, lineno, exc_name))
                else:
                    out.append('%s:%d: ' % (filename, lineno))
            else:
                if is_last:
                    out.extend(_format_exception_lines(error, exc_only_lines))
                    out.append('')
                    out.append('%s:%d: %s' % (filename, lineno, exc_name))
                else:
                    out.append('%s:%d: in %s' % (filename, lineno, func_name))

        if not is_last:
            out.append(_FRAME_SEP)
            out.append('')

    return '\n'.join(out) + '\n'


def format_traceback(error, tb=_UNSET, exc_only_lines=None, _seen=None):
    """Format `error` with pytest-style enclosing function source context for every frame."""
    if _seen is None:
        _seen = set()
    _seen.add(id(error))

    parts = []
    cause = getattr(error, '__cause__', None)
    context = getattr(error, '__context__', None)
    suppress_context = getattr(error, '__suppress_context__', False)

    if cause is not None and id(cause) not in _seen:
        parts.append(format_traceback(cause, getattr(cause, '__traceback__', None), None, _seen))
        parts.append('\nThe above exception was the direct cause of the following exception:\n\n')
    elif context is not None and not suppress_context and id(context) not in _seen:
        parts.append(format_traceback(context, getattr(context, '__traceback__', None), None, _seen))
        parts.append('\nDuring handling of the above exception, another exception occurred:\n\n')

    effective_tb = getattr(error, '__traceback__', None) if tb is _UNSET else tb
    parts.append(_format_single(error, effective_tb, exc_only_lines))
    return ''.join(parts)
