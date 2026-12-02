"""Runtime formatting for rewritten pytest assertions."""

# Capture builtin AssertionError at import time so user code shadowing it cannot break raises.
_AssertionError = AssertionError
_NO_MSG = object()
_MAX_REPR = 240
_MAX_DIFF_ITEMS = 6
_MAX_DIFF_LINES = 20
_MAX_DIFF_LINE_LEN = 160
_MAX_SAFE_CONTAINER = 200
_MAX_SAFE_DEPTH = 6
_SAFE_ATOM_TYPES = (int, float, bool, str, bytes, type(None))


def _coerce_plain_str(text):
    return text if type(text) is str else str.__str__(text)


def _truncate_text(text, maxsize):
    if maxsize and len(text) > maxsize:
        half = (maxsize - 3) // 2
        return text[:half] + '...' + text[-half:]
    return text


def safe_repr(value, maxsize=_MAX_REPR):
    try:
        text = _coerce_plain_str(repr(value))
    except BaseException as error:
        err_name = type(error).__name__
        try:
            detail = _coerce_plain_str(str(error))
        except BaseException:
            detail = ''
        if detail:
            text = '<[%s raised in repr(): %s]>' % (err_name, detail)
        else:
            text = '<[%s raised in repr()]>' % err_name
    return _truncate_text(text, maxsize)


def _is_safe_diff_value(value, depth=0):
    """Return True only when comparing/hashing `value` cannot dispatch user Python methods."""
    t = type(value)
    if t in _SAFE_ATOM_TYPES:
        return True
    if depth >= _MAX_SAFE_DEPTH:
        return False
    if t in (list, tuple, set, frozenset):
        if len(value) > _MAX_SAFE_CONTAINER:
            return False
        return all(_is_safe_diff_value(item, depth + 1) for item in value)
    if t is dict:
        if len(value) > _MAX_SAFE_CONTAINER:
            return False
        return all(
            _is_safe_diff_value(k, depth + 1) and _is_safe_diff_value(v, depth + 1)
            for k, v in value.items()
        )
    return False


def _where_lines(entries):
    lines = []
    for label, value_repr in entries:
        if label and label != value_repr:
            lines.append(' +  where %s = %s' % (value_repr, label))
    return lines


def _format_seq_diff(left, right):
    lines = []
    min_len = min(len(left), len(right))
    for index in range(min_len):
        if left[index] != right[index]:
            lines.append(
                '  At index %d diff: %s != %s'
                % (index, safe_repr(left[index], 120), safe_repr(right[index], 120))
            )
            break
    if len(left) > len(right):
        extra = len(left) - len(right)
        plural = 'item' if extra == 1 else 'items'
        lines.append('  Left contains %d more %s, first extra item: %s' % (extra, plural, safe_repr(left[min_len], 120)))
    elif len(right) > len(left):
        extra = len(right) - len(left)
        plural = 'item' if extra == 1 else 'items'
        lines.append('  Right contains %d more %s, first extra item: %s' % (extra, plural, safe_repr(right[min_len], 120)))
    return lines


def _format_dict_diff(left, right):
    lines = []
    common_diff = []
    left_only = []
    right_only = []
    for key in left:
        if key in right:
            if left[key] != right[key]:
                common_diff.append(key)
        else:
            left_only.append(key)
    for key in right:
        if key not in left:
            right_only.append(key)
    if common_diff:
        lines.append('  Differing items:')
        for key in common_diff[:_MAX_DIFF_ITEMS]:
            lines.append(
                '  %s: %s != %s'
                % (safe_repr(key, 60), safe_repr(left[key], 100), safe_repr(right[key], 100))
            )
        if len(common_diff) > _MAX_DIFF_ITEMS:
            lines.append('  ... and %d more differing items' % (len(common_diff) - _MAX_DIFF_ITEMS))
    if left_only:
        shown = ', '.join('%s: %s' % (safe_repr(k, 60), safe_repr(left[k], 80)) for k in left_only[:_MAX_DIFF_ITEMS])
        more = ', ...' if len(left_only) > _MAX_DIFF_ITEMS else ''
        plural = 'item' if len(left_only) == 1 else 'items'
        lines.append('  Left contains %d more %s: {%s%s}' % (len(left_only), plural, shown, more))
    if right_only:
        shown = ', '.join('%s: %s' % (safe_repr(k, 60), safe_repr(right[k], 80)) for k in right_only[:_MAX_DIFF_ITEMS])
        more = ', ...' if len(right_only) > _MAX_DIFF_ITEMS else ''
        plural = 'item' if len(right_only) == 1 else 'items'
        lines.append('  Right contains %d more %s: {%s%s}' % (len(right_only), plural, shown, more))
    return lines


def _format_set_diff(left, right):
    lines = []
    left_only = list(left - right)
    right_only = list(right - left)
    if left_only:
        shown = ', '.join(safe_repr(item, 80) for item in left_only[:_MAX_DIFF_ITEMS])
        more = ', ...' if len(left_only) > _MAX_DIFF_ITEMS else ''
        lines.append('  Extra items in the left set: %s%s' % (shown, more))
    if right_only:
        shown = ', '.join(safe_repr(item, 80) for item in right_only[:_MAX_DIFF_ITEMS])
        more = ', ...' if len(right_only) > _MAX_DIFF_ITEMS else ''
        lines.append('  Extra items in the right set: %s%s' % (shown, more))
    return lines


def _truncate_line(text):
    if len(text) <= _MAX_DIFF_LINE_LEN:
        return text
    half = (_MAX_DIFF_LINE_LEN - 3) // 2
    return text[:half] + '...' + text[-half:]


def _format_str_diff(left, right):
    if '\n' not in left and '\n' not in right and len(left) <= 60 and len(right) <= 60:
        return []
    left_lines = left.splitlines()
    right_lines = right.splitlines()
    if left_lines == right_lines:
        return []
    # Trim shared leading and trailing lines so diffs focus on what changed.
    prefix = 0
    limit = min(len(left_lines), len(right_lines))
    while prefix < limit and left_lines[prefix] == right_lines[prefix]:
        prefix += 1
    suffix = 0
    while (
        suffix < (len(left_lines) - prefix)
        and suffix < (len(right_lines) - prefix)
        and left_lines[len(left_lines) - 1 - suffix] == right_lines[len(right_lines) - 1 - suffix]
    ):
        suffix += 1
    left_mid = left_lines[prefix:len(left_lines) - suffix]
    right_mid = right_lines[prefix:len(right_lines) - suffix]
    lines = []
    if prefix > 0:
        lines.append('  ... (%d identical leading %s skipped)' % (prefix, 'line' if prefix == 1 else 'lines'))
    for line in right_mid:
        lines.append('  - ' + _truncate_line(line))
    for line in left_mid:
        lines.append('  + ' + _truncate_line(line))
    if len(lines) > _MAX_DIFF_LINES:
        return lines[:_MAX_DIFF_LINES] + ['  ...']
    return lines


def _compare_details(op, left, right):
    if op != '==':
        return []
    try:
        if type(left) is str and type(right) is str:
            return _format_str_diff(left, right)
        if not (_is_safe_diff_value(left) and _is_safe_diff_value(right)):
            return []
        if type(left) is type(right) and type(left) in (list, tuple):
            return _format_seq_diff(left, right)
        if type(left) is dict and type(right) is dict:
            return _format_dict_diff(left, right)
        if type(left) in (set, frozenset) and type(right) in (set, frozenset):
            return _format_set_diff(left, right)
    except BaseException:
        return []
    return []


def _format_failure(record):
    kind = record[0]
    if kind == 'value':
        _, value, label = record
        rep = safe_repr(value)
        return '\n'.join([rep] + _where_lines([(label, rep)]))
    if kind == 'not':
        _, value, label = record
        rep = safe_repr(value)
        return '\n'.join(['not ' + rep] + _where_lines([(label, rep)]))
    if kind == 'cmp':
        _, op, left, right, left_label, right_label = record
        left_rep = safe_repr(left)
        right_rep = safe_repr(right)
        lines = ['%s %s %s' % (left_rep, op, right_rep)]
        lines.extend(_where_lines([(left_label, left_rep), (right_label, right_rep)]))
        lines.extend(_compare_details(op, left, right))
        return '\n'.join(lines)
    if kind == 'not_cmp':
        _, op, left, right, left_label, right_label = record
        left_rep = safe_repr(left)
        right_rep = safe_repr(right)
        lines = ['not (%s %s %s)' % (left_rep, op, right_rep)]
        lines.extend(_where_lines([(left_label, left_rep), (right_label, right_rep)]))
        return '\n'.join(lines)
    if kind == 'not_chain':
        _, ops, values, labels = record
        reps = [safe_repr(v) for v in values]
        parts = [reps[0]]
        for op, rep in zip(ops, reps[1:]):
            parts.append(op)
            parts.append(rep)
        lines = ['not (%s)' % ' '.join(parts)]
        lines.extend(_where_lines(list(zip(labels, reps))))
        return '\n'.join(lines)
    if kind == 'or':
        _, left_rec, right_rec = record
        left_expl = _format_failure(left_rec)
        right_expl = _format_failure(right_rec)
        if '\n' in left_expl or '\n' in right_expl:
            return '(%s\nor %s)' % (left_expl, right_expl)
        return '(%s or %s)' % (left_expl, right_expl)
    return safe_repr(record)


def make_error(record, user_msg=_NO_MSG):
    try:
        explanation = _format_failure(record)
    except BaseException:
        explanation = 'assertion failed'
    if user_msg is _NO_MSG:
        return _AssertionError('assert ' + explanation)
    try:
        if isinstance(user_msg, str):
            prefix = _coerce_plain_str(user_msg)
        else:
            prefix = safe_repr(user_msg)
    except BaseException:
        prefix = safe_repr(user_msg)
    if not prefix:
        return _AssertionError('assert ' + explanation)
    return _AssertionError('%s\nassert %s' % (prefix, explanation))
