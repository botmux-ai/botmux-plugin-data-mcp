"""Bounded arithmetic evidence from already-checked display tokens."""
from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from fractions import Fraction
from itertools import permutations
import re


MAX_INPUTS = 14
SENTENCE_END = re.compile(r'[。！？；!?;]+|(?<![0-9])\.|\.(?![0-9])')
PIPE = re.compile(r'(?<!\\)\|')
ALIGNMENT = re.compile(r':?-+:?')
FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
INDEX_HEADER = re.compile(r'(?:序号|编号|排名|日期|时间|rank|index|id|date|time|#)', re.I)
TIME_OR_RANK = re.compile(r'(?<!\d)\d{1,2}:\d{2}(?::\d{2})?(?!\d)|^\s*(?:[-*+]\s+)?\**\d+[.)、](?=\s|\*)')
PAST_PERIOD = r'上期|前期|基期|上月|上周|上季|上年|去年'
CURRENT_PERIOD = r'本期|当期|本月|本周|本季|本年|今年|当前|现在'
OLDER = re.compile(r'(?:' + PAST_PERIOD + r'|此前|之前|原为|由|从)[\s:：为约]*$')
NEWER = re.compile(r'(?:' + CURRENT_PERIOD + r'|升至|降至|增至|减至|到|至)[\s:：为约]*$')
CHANGE_LABEL = re.compile(r'(?:同比|环比|变化率|增幅|降幅|涨幅|跌幅)[\s:：为约]*$')


@dataclass(frozen=True)
class Quantity:
    value: Fraction
    quantum: Fraction
    kind: str
    unit: str
    display_unit: str
    sign: str
    direction: int | None

    @property
    def key(self):
        return self.value, self.display_unit, self.sign

    def agrees(self, value):
        sign = (value > 0) - (value < 0)
        required = self.direction if self.direction is not None else {'+': 1, '-': -1}.get(self.sign)
        if required is not None and required != sign: return False
        error = (value - self.value) / self.quantum
        return (-Fraction(1, 2) < error < Fraction(1, 2)
                or self.value > 0 and error == -Fraction(1, 2)
                or self.value < 0 and error == Fraction(1, 2))


@dataclass(frozen=True)
class Scope:
    start: int
    end: int
    line: str
    pipes: tuple[int, ...] = ()
    header: tuple[str, ...] = ()

    def column(self, position):
        return bisect_right(self.pipes, position)

    def prefix(self, position):
        column = self.column(position)
        start = self.pipes[column - 1] + 1 if column else self.start
        return self.line[start - self.start:position - self.start]


def table_parts(line):
    stripped = line.strip()
    if not PIPE.search(stripped): return ()
    return tuple(part.strip() for part in PIPE.split(stripped.removeprefix('|').removesuffix('|')))


def scopes(text):
    lines = text.splitlines(keepends=True)
    starts = [0]
    for line in lines: starts.append(starts[-1] + len(line))
    fence, header, previous = None, (), None
    for i, line in enumerate(lines):
        start, end = starts[i:i + 2]
        if fence:
            if re.fullmatch(r' {0,3}' + re.escape(fence[0]) + '{' + str(len(fence)) + r',}[ \t]*\r?\n?', line):
                fence = None
            continue
        if match := FENCE.match(line):
            fence = match[1]
            header, previous = (), None
            continue
        parts = table_parts(line)
        next_parts = table_parts(lines[i + 1]) if i + 1 < len(lines) else ()
        if parts and len(parts) == len(next_parts) and all(ALIGNMENT.fullmatch(part) for part in next_parts):
            header, previous = parts, None
            continue
        if header and len(parts) == len(header):
            if all(ALIGNMENT.fullmatch(part) for part in parts): continue
            pipes = tuple(start + match.start() for match in PIPE.finditer(line))
            padding = ('',) if line.lstrip().startswith('|') else ()
            row = Scope(start, end, line, pipes, padding + header)
            yield row, previous
            previous = row
            continue
        header, previous = (), None
        begin = 0
        for stop in SENTENCE_END.finditer(line):
            yield Scope(start + begin, start + stop.start(), line[begin:stop.start()]), None
            begin = stop.end()
        yield Scope(start + begin, end, line[begin:]), None


def period(role_text):
    text = role_text.strip().strip('*_`').strip()
    if OLDER.search(text): return -1
    if NEWER.search(text): return 1
    # Headings and short clauses can name a period before the metric label.
    if re.match(PAST_PERIOD, text) and not re.search(CURRENT_PERIOD, text): return -1
    if re.match(CURRENT_PERIOD, text) and not re.search(PAST_PERIOD, text): return 1
    return 0


def role(scope, position):
    column = scope.column(position)
    if scope.header:
        if column < len(scope.header) and (hint := period(scope.header[column])): return hint
        if column and (hint := period(next((part for part in table_parts(scope.line) if part), ''))): return hint
    return period(re.split(r'[，,、()]', scope.prefix(position))[-1])


def is_metadata(scope, position):
    column = scope.column(position)
    if scope.header and column < len(scope.header) and INDEX_HEADER.fullmatch(scope.header[column]): return True
    return any(match.start() <= position - scope.start < match.end() for match in TIME_OR_RANK.finditer(scope.line))


def operand_order(a, b):
    sa, pa, _ = a
    sb, pb, _ = b
    ra, rb = role(sa, pa), role(sb, pb)
    if ra or rb: return (ra > rb) - (ra < rb)
    if sa is not sb and sa.column(pa) == sb.column(pb): return (sa.start > sb.start) - (sa.start < sb.start)
    return 0


def operations(target, a, b, change_only):
    _, _, x = a
    _, _, y = b
    if x.unit != y.unit: return
    signed = target.direction is not None or bool(target.sign)
    ordered = operand_order(a, b) >= (1 if signed else 0)
    if (target.kind == 'points' and x.unit == 'percent'
            or target.kind == 'number' and x.unit == target.unit):
        if ordered: yield x.value - y.value
    elif target.kind in ('percent', 'times') and y.value != 0:
        ratio = x.value / y.value
        if target.kind == 'times' or not change_only: yield ratio
        if target.kind == 'percent' and ordered and (not signed or y.value > 0): yield ratio - 1


def derived_positions(text, known, pending):
    known_starts = sorted(known)
    pending_starts = sorted(pending)
    proofs, eligible = {}, set()
    # Only the frozen first-pass matches can serve as operands, even across repeats.
    for scope, previous in scopes(text):
        targets = [position for position in pending_starts[bisect_left(pending_starts, scope.start):bisect_left(pending_starts, scope.end)]
                   if not is_metadata(scope, position)]
        if not targets: continue
        start = previous.start if previous else scope.start
        inputs = []
        for position in known_starts[bisect_left(known_starts, start):bisect_left(known_starts, scope.end)]:
            owner = previous if previous and position < scope.start else scope
            if not is_metadata(owner, position): inputs.append((owner, position, known[position]))
            if len(inputs) > MAX_INPUTS: break
        if len(inputs) > MAX_INPUTS: continue
        eligible.update(targets)
        pairs = tuple(permutations(inputs, 2))
        for position in targets:
            target = pending[position]
            change_only = bool(target.direction or target.sign or CHANGE_LABEL.search(scope.prefix(position)))
            for a, b in pairs:
                for result in operations(target, a, b, change_only):
                    if target.agrees(result): proofs.setdefault(target.key, set()).add(result)
    return {position for position in eligible
            if any(pending[position].agrees(result) for result in proofs.get(pending[position].key, ()))}
