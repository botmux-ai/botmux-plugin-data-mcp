"""Check arithmetic against the independently verified numbers in a local span."""
from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from fractions import Fraction
from itertools import permutations
import re


SENTENCE_END = re.compile(r'[。！？；!?;|]+|(?<![0-9])\.|\.(?![0-9])')
PIPE = re.compile(r'(?<!\\)\|')
DIVIDER = re.compile(r':?-+:?')
FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
METADATA_HEADER = re.compile(r'(?:序号|编号|排名|日期|时间|rank|index|id|date|time|#)', re.I)
TIME = re.compile(r'(?<!\d)\d{1,2}:\d{2}(?::\d{2})?(?!\d)')


@dataclass(frozen=True)
class Quantity:
    value: Fraction
    quantum: Fraction
    unit: str
    display_unit: str
    sign: str
    direction: int | None

    @property
    def key(self):
        return self.value, self.display_unit, self.sign

    @property
    def signed(self):
        return self.direction is not None or bool(self.sign)

    def agrees(self, value):
        required = self.direction if self.direction is not None else {'+': 1, '-': -1}.get(self.sign)
        if required is not None and required != (value > 0) - (value < 0): return False
        # Compare exactly at the original precision, with half-away-from-zero ties.
        error = (value - self.value) / self.quantum
        half = Fraction(1, 2)
        return (abs(error) < half or self.value > 0 and error == -half
                or self.value < 0 and error == half)


def cells(line):
    return [cell.strip() for cell in PIPE.split(line.strip().removeprefix('|').removesuffix('|'))]


def scopes(text):
    lines, start, header, fence = text.splitlines(keepends=True), 0, [], None
    for i, line in enumerate(lines):
        end = start + len(line)
        pipes = [start + match.start() for match in PIPE.finditer(line)]
        if fence:
            if re.fullmatch(r' {0,3}' + re.escape(fence[0]) + '{' + str(len(fence)) + r',}[ \t]*', line.rstrip('\r\n')):
                fence = None
        elif match := FENCE.match(line):
            fence, header = match[1], []
        elif pipes:
            parts = cells(line)
            following = cells(lines[i + 1]) if i + 1 < len(lines) and PIPE.search(lines[i + 1]) else []
            if len(parts) == len(following) and all(DIVIDER.fullmatch(cell) for cell in following):
                header = parts
            elif header and len(parts) == len(header) and not all(DIVIDER.fullmatch(cell) for cell in parts):
                columns = ([''] if line.lstrip().startswith('|') else []) + header
                yield start, end, pipes, columns
            elif not all(DIVIDER.fullmatch(cell) for cell in parts):
                header = []
        else:
            header = []
            begin = start
            for stop in SENTENCE_END.finditer(line):
                yield begin, start + stop.start(), (), ()
                begin = start + stop.end()
            yield begin, end, (), ()
        start = end


def arithmetic_results(target, left, right, ordered):
    if left.unit != right.unit: return
    if target.unit == '%':
        if right.value == 0: return
        ratio = left.value / right.value
        if not target.signed: yield ratio
        if not target.signed or ordered and right.value > 0: yield ratio - 1
    elif (left.unit == target.unit or target.unit == 'pp' and left.unit == '%') and (ordered or not target.signed):
        yield left.value - right.value


def derived_positions(text, known, pending):
    known_starts, pending_starts = sorted(known), sorted(pending)
    proofs, eligible = {}, set()
    for start, end, pipes, columns in scopes(text):
        times = [match.span() for match in TIME.finditer(text, start, end)]

        def numeric_positions(positions):
            for position in positions[bisect_left(positions, start):bisect_left(positions, end)]:
                column = bisect_right(pipes, position)
                if column < len(columns) and METADATA_HEADER.fullmatch(columns[column]): continue
                if not any(first <= position < last for first, last in times): yield position

        targets = list(numeric_positions(pending_starts))
        if not targets: continue
        inputs = list(numeric_positions(known_starts))
        eligible.update(targets)
        if len(inputs) > 14: continue
        pairs = []
        for a, b in permutations(inputs, 2):
            end_a, left = known[a]
            end_b, right = known[b]
            # A written subtraction or arrow establishes order without guessing period labels.
            ordered = (a < b and text[end_a:b].strip() in ('-', '−')
                       or b < a and text[end_b:a].strip() in ('→', '->'))
            pairs.append((left, right, ordered))
        for position in targets:
            target = pending[position]
            for left, right, ordered in pairs:
                for value in arithmetic_results(target, left, right, ordered):
                    if target.agrees(value): proofs.setdefault(target.key, set()).add(value)
    return {position for position in eligible
            if any(pending[position].agrees(value) for value in proofs.get(pending[position].key, ()))}
