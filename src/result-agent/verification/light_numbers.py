"""Task-local numeric-source matching, deliberately without sentence semantics.

Display numbers are checked outside known metadata. A match is evidence of a value's
presence, never proof of its label, unit, date, scope or interpretation.
"""
from bisect import bisect_left, bisect_right
import decimal
import re
import unicodedata
from decimal import Decimal, localcontext

NUMBER = re.compile(
    r'(?<![A-Za-z0-9_.])(?P<value>[+−﹣－＋-]?(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)'
    r'(?P<suffix>[ \t]*(?:个?百分点|[Pp][Pp]|[KM万亿](?:元)?|[%％]|元))?(?![A-Za-z0-9_.])')
DISPLAY_SIGNS = str.maketrans('−﹣－＋', '---+')
CHANGE_DIRECTION = re.compile(
    r'(?P<negation>(?:并未|没有|未|不)(?:再|曾|有)?)?(?P<verb>减少|下降|降低|下滑|增加|上升|提高|增长|上涨|提升)'
    r'(?:了)?[ \t]*(?:约[ \t]*)?$')
NEGATIVE_VERBS = {'减少', '下降', '降低', '下滑'}
DATE_OR_REFERENCE = re.compile(
    r'(?<![0-9])[0-9]{4}[-/.][0-9]{1,2}[-/.][0-9]{1,2}(?:[ T][0-9]{2}:[0-9]{2}(?::[0-9]{2})?)?(?![0-9])'
    r'|[0-9]{4}[ \t]*年(?:[0-9]{1,2}月(?:[0-9]{1,2}日)?)?'
    r'|(?<![0-9])(?:0?[1-9]|1[0-2])[-/](?:0?[1-9]|[12][0-9]|3[01])(?![0-9])'
    r'|[0-9]+[ \t]*(?:天|日|周|月|年|号)|(?:年份|年度)[：: \t]*[0-9]{4}'
    r'|第[0-9]+[行列项]|^[ \t]*[0-9]+[.)、](?=[ \t])', re.M)
SCALES = {'K': Decimal(1000), 'M': Decimal(1000000), '万': Decimal(10000), '亿': Decimal(100000000)}
UNMATCHED_MARK = '（未核对）'
PERCENT = {'%', '％'}
PERCENTAGE_POINT = {'百分点', '个百分点', 'pp'}
LINK = re.compile(r'!?\[[^\]\n]*\]\([^\n]*?\)|(?:https?://|hxxps?://|mailto:)[^\s<>\x22\x60\\\])}]+', re.I)
CHART = re.compile(r'^[ \t]{0,3}(?P<fence>`{3,}|~{3,})(?:vega-lite|vegalite)[ \t]*\r?\n'
                   r'[\s\S]*?^[ \t]{0,3}(?P=fence)[`~]*[ \t]*(?:\r?\n|$)', re.M)


def numeric(value):
    if isinstance(value, bool) or value is None or not isinstance(value, (str, int, float, Decimal)):
        return None
    text = str(value).translate(DISPLAY_SIGNS)
    if len(text) > 4096 and not isinstance(value, Decimal): return None
    try:
        n = Decimal(text)
        return n if n.is_finite() and abs(n.adjusted()) <= 2000 else None
    except decimal.DecimalException:
        return None


def rounded(value, places, scale):
    with localcontext() as ctx:
        ctx.prec = max(80, len(value.as_tuple().digits) + abs(value.adjusted()) + places + 32)
        return (value / scale).quantize(Decimal(1).scaleb(-places), rounding=decimal.ROUND_HALF_UP)


class NumericSources:
    def __init__(self, rows):
        self.values, self.ordered, self.checked = set(), None, 0
        self.unmatched_types = dict.fromkeys(('amount', 'percentage', 'count', 'other'), 0)
        self.add(rows)

    def add(self, value):
        if isinstance(value, dict):
            for item in value.values(): self.add(item)
        elif isinstance(value, (list, tuple)):
            for item in value: self.add(item)
        elif (n := numeric(value)) is not None:
            self.values.add(n)
        elif isinstance(value, str) and (match := NUMBER.fullmatch(value.strip())):
            self.add_match(match)
        self.ordered = None

    def add_match(self, match, direction=None):
        n = numeric(match['value'].replace(',', ''))
        if n is None: return
        suffix = (match['suffix'] or '').strip()
        if direction == -1 and n > 0 and match['value'][0].isdigit():
            n = n.copy_negate()
        scale = displayed_scales(suffix)[0]
        with localcontext() as ctx:
            ctx.prec = max(80, len(n.as_tuple().digits) + 32)
            self.values.add(n * scale)
        self.ordered = None

    def add_output(self, text):
        if isinstance(text, str):
            for match in NUMBER.finditer(text):
                direction = adjacent_direction(text, match)
                if direction != 0:
                    self.add_match(match, direction)

    def matches(self, match, direction):
        token = match['value']
        text = token.replace(',', '').translate(DISPLAY_SIGNS)
        n = numeric(text)
        if n is None: return False
        places = len(text.partition('.')[2])
        suffix = (match['suffix'] or '').strip()
        if self.ordered is None: self.ordered = sorted(self.values)
        targets = (n,)
        if token[0].isdigit() and n > 0:
            if direction == -1:
                targets = (n.copy_negate(),)
            elif direction is None:
                targets = (n, n.copy_negate())
        for target in targets:
            for scale in displayed_scales(suffix):
                with localcontext() as ctx:
                    ctx.prec = max(80, len(target.as_tuple().digits) + 32)
                    center = target * scale
                at = bisect_left(self.ordered, center)
                # Rounding is monotonic. Only the nearest values around the
                # displayed center can round to this displayed value.
                if any(rounded(value, places, scale) == target
                       for value in self.ordered[max(0, at-1):at+1]):
                    return True
        return False


def displayed_scales(suffix):
    if suffix in PERCENT:
        return (Decimal('0.01'),)
    if suffix.lower() in PERCENTAGE_POINT:
        return (Decimal('0.01'), Decimal(1))
    return (SCALES.get(suffix.removesuffix('元'), Decimal(1)),)


def adjacent_direction(text, match):
    before = re.sub(r'[*_`]', '', text[max(0, match.start() - 48):match.start()])
    direction = CHANGE_DIRECTION.search(before)
    if not direction:
        return None
    if direction['negation']:
        return 0  # No negative-magnitude match from a negated decrease.
    return -1 if direction['verb'] in NEGATIVE_VERBS else 1

def computed_description(text, match):
    """Explicit numeric counts/comparisons, without interpreting business claims."""
    before = text[max(0, match.start()-48):match.start()]
    after = text[match.end():match.end()+64]
    before = re.sub(r'[*_`]', '', before)
    after = re.sub(r'^[*_`]+', '', after)
    # Display ranks and reporting windows stay metadata, not measured counts.
    if re.search(r'(?:Top|前|第)[ \t]*$', before, re.I): return False
    if re.match(r'[ \t]*(?:天|日)', after) and (
        re.search(r'(?:最近|近|过去|未来|前|后)[ \t]*$', before)
        or re.match(r'[ \t]*(?:天|日)(?:内|前|后|范围)', after)
    ): return False
    return bool(re.search(r'(?:最高|最低|最大|最小|超过|高于|低于|多于|少于|领先|落后|反超|[\u4e00-\u9fff]{1,12}数)(?:值|为|是|达到|约|了|：|:|[ \t]){0,8}$', before))


CLAUSE_END = re.compile(r'[。！？；!?;\n]|\.(?![0-9])')


def arithmetic_value(match, direction, unit):
    raw = match['value'].translate(DISPLAY_SIGNS).replace(',', '')
    shown = numeric(raw)
    if shown is None or direction == 0: return None
    sign = raw[0] if raw[0] in '+-' else ''
    if direction and sign and sign != ('-' if direction < 0 else '+'): return None
    if direction == -1 and not sign: shown = shown.copy_negate()
    scale = displayed_scales((match['suffix'] or '').strip())[0]
    return shown, scale, unit, direction is not None or bool(sign)


def derives(text, target, scope):
    """Check difference, share or change rate using only directly verified operands."""
    if not 2 <= len(scope) <= 14: return False
    shown, scale, unit, signed = target
    places = max(0, -shown.as_tuple().exponent)
    with localcontext() as ctx:
        ctx.prec = max(80, max(len(item[1][0].as_tuple().digits) for item in scope) * 2 + places + 32)
        for left, (a, a_scale, a_unit, _) in scope:
            for right, (b, b_scale, b_unit, _) in scope:
                if left is right or a_unit != b_unit: continue
                if signed and not (left.start() < right.start() and text[left.end():right.start()].strip() in ('-', '−')
                                   or right.start() < left.start() and text[right.end():left.start()].strip() in ('→', '->')):
                    continue
                a_value, b_value = a * a_scale, b * b_scale
                if a_value == b_value: continue
                if unit == '%':
                    if not b_value: continue
                    ratio = a_value / b_value
                    results = (ratio - 1,) if signed else (ratio, ratio - 1)
                elif a_unit == ('%' if unit == 'pp' else unit):
                    results = (a_value - b_value,)
                else:
                    continue
                if any((not signed or result.is_signed() == shown.is_signed())
                       and rounded(result, places, scale) == shown for result in results):
                    return True
    return False


def mark_unmatched(text, sources, resources=()):
    """Annotate unmatched display numbers in place."""
    # Dates and protocol references are metadata. Resource strings have already
    # passed the caller's URL allowlist and must not be rewritten bytewise.
    protected = list(DATE_OR_REFERENCE.finditer(text))
    resource_spans = [match.span() for rule in (LINK, CHART) for match in rule.finditer(text)]
    for resource in resources:
        start = 0
        while resource and (at := text.find(resource, start)) >= 0:
            resource_spans.append((at, at + len(resource)))
            start = at + len(resource)
    ends = []
    length_change = 0
    boundaries = [stop.end() for stop in CLAUSE_END.finditer(text)]
    pending, operands = {}, {}

    def check(match):
        direction = adjacent_direction(text, match)
        computed = direction is not None or computed_description(text, match)
        if any(match.start() < end and match.end() > start for start, end in resource_spans): return
        for meta in protected:
            if match.start() < meta.end() and match.end() > meta.start():
                if not computed or not re.fullmatch(r'[0-9]+[ \t]*(?:天|日)', meta[0]): return
        # Small unformatted integers commonly describe list sizes/ranks. Keep
        # currency, scale, percentage, decimal and grouped formats in scope.
        before, after = match.start() - 1, match.end()
        while before >= 0 and text[before] in ' \t': before -= 1
        while after < len(text) and text[after] in ' \t': after += 1
        currency = next((text[i] for i in (before, after) if 0 <= i < len(text)
                         and unicodedata.category(text[i]) == 'Sc'), '')
        if not currency and not (match['suffix'] or '').strip() and re.fullmatch(r'[+-]?[0-9]+', match['value'].translate(DISPLAY_SIGNS)):
            value = numeric(match['value'])
            if not computed and value is not None and abs(value) < 100: return
        sources.checked += 1
        suffix = (match['suffix'] or '').strip()
        trailing = re.match(r'[\u4e00-\u9fff]+', text[after:after + 24])
        unit = ('%' if suffix in PERCENT else 'pp' if suffix.lower() in PERCENTAGE_POINT
                else currency or ('元' if suffix.endswith('元') else trailing[0] if trailing else ''))
        quantity = arithmetic_value(match, direction, unit)
        clause = bisect_right(boundaries, match.start())
        if sources.matches(match, direction):
            if quantity is not None and (direction is not None or sources.matches(match, 1)):
                operands.setdefault(clause, []).append((match, quantity))
        else:
            pending[match.start()] = (currency, quantity, clause)

    for match in NUMBER.finditer(text):
        check(match)

    def key(quantity):
        shown, scale, unit, _ = quantity
        return shown, shown.as_tuple().exponent, shown.is_signed(), scale, unit

    passed = {key(quantity) for _, quantity, clause in pending.values()
              if quantity is not None and derives(text, quantity, operands.get(clause, ()))}

    def replace(match):
        nonlocal length_change
        position = match.start()
        if position not in pending: return match[0]
        currency, quantity, _ = pending[position]
        if quantity is not None and key(quantity) in passed: return match[0]
        length_change += len(UNMATCHED_MARK)
        ends.append(match.end() + length_change)
        suffix = (match['suffix'] or '').strip()
        if suffix in PERCENT or suffix.lower() in PERCENTAGE_POINT: kind = 'percentage'
        elif currency or suffix.endswith('元') or (suffix in ('万', '亿') and not re.match(r'[ \t]*[笔单人户]', text[match.end():])): kind = 'amount'
        elif re.match(r'[ \t]*(?:笔|单)(?![A-Za-z])', text[match.end():]): kind = 'count'
        else: kind = 'other'
        sources.unmatched_types[kind] += 1
        return match[0] + UNMATCHED_MARK
    return NUMBER.sub(replace, text), ends
