"""Optional local helpers. No query, network, shared mutation or acceptance gate.

Amounts stay Decimal. Floats use their round-trip decimal spelling, not hidden
binary digits. Missing/invalid values skip the WHOLE affected measure, never a
partial total. Date strings must be ISO calendar dates (no timezone guessing).
All helpers are optional; use ordinary Python/libraries for anything not covered.
"""
import os

_TRACE_ENABLED = os.environ.get('DM_ANALYSIS_EVALUATION_TRACE') == '1'
if _TRACE_ENABLED:
    from functools import wraps
    from time import perf_counter_ns, time_ns

    _IMPORT_EPOCH = time_ns() // 1_000_000
    _IMPORT_STARTED = perf_counter_ns()

from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, DecimalException, InvalidOperation, localcontext
import json
import math
import re
import stat

_FUNCTIONS = {'summarize', 'compare', 'chart', 'render_reply', 'check', 'judge'}
_REASONS = {'unsupported_input', 'missing_measure', 'non_numeric', 'all_null',
            'missing_date', 'invalid_date', 'invalid_group', 'group_limit',
            'zero_total', 'zero_baseline', 'date_gap', 'backend_unavailable',
            'unsupported_chart', 'output_error'}
_CATEGORIES = {'change', 'comparison', 'distribution', 'ranking', 'funnel', 'forecast', 'other'}


def _event(kind, value):
    """Best-effort fixed-enum event, never data/column names or exception text."""
    allowed = {'use': _FUNCTIONS, 'skip': _REASONS, 'custom': _CATEGORIES}
    if value not in allowed.get(kind, set()):
        return
    _write_audit({kind: value})


def _write_audit(event):
    path = os.environ.get('DM_ANALYSIS_AUDIT_FILE')
    if not path:
        return
    try:
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                return
            os.write(fd, (json.dumps(event) + '\n').encode())
        finally:
            os.close(fd)
    except OSError:
        pass  # Diagnostics must never turn an otherwise valid task into failure.


def _trace_finished(tool, epoch, started, status, function=None):
    event = {'tool': tool, 'started': epoch, 'elapsedMs': (perf_counter_ns() - started) // 1_000_000,
             'status': status}
    if function:
        event['function'] = function
    _write_audit({'trace': event})


def _trace_function(function):
    if not _TRACE_ENABLED:
        return function

    @wraps(function)
    def observed(*args, **kwargs):
        epoch, started = time_ns() // 1_000_000, perf_counter_ns()
        status = 'failed'
        try:
            result = function(*args, **kwargs)
            status = 'skipped' if isinstance(result, dict) and result.get('skipped') else 'completed'
            return result
        finally:
            _trace_finished('helper_function', epoch, started, status, function.__name__)

    return observed


def record_custom(category='other'):
    """Optional model self-report, not proof of all custom code or its necessity."""
    _event('custom', category if isinstance(category, str) and category in _CATEGORIES else 'other')


def _skip(result, feature, code, column=None):
    result['skipped'].append({'feature': feature, 'code': code,
                              **({'column': column} if column is not None else {})})
    _event('skip', code)


def _number(value):
    if isinstance(value, bool) or value is None or not isinstance(value, (str, int, float, Decimal)):
        raise ValueError('non_numeric')
    result = Decimal(str(value))
    if not result.is_finite():
        raise ValueError('non_numeric')
    return result


def _columns(value):
    values = [value] if isinstance(value, str) else value
    if not isinstance(values, (list, tuple)) or any(not isinstance(v, str) or not v for v in values):
        raise ValueError('unsupported_input')
    return list(dict.fromkeys(values))


def _rows(value):
    if not isinstance(value, (list, tuple)) or any(type(row) is not dict for row in value):
        raise ValueError('unsupported_input')
    return value


def _precision(values):
    # Covers mixed decimal scales and carry digits; do not silently round sums.
    needed = max((v.adjusted() + 1 for v in values), default=1) + max(0, max((-v.as_tuple().exponent for v in values), default=0))
    needed = max(80, needed + len(str(max(1, len(values)))) + 10)
    if needed > 4096:
        raise ValueError('unsupported_input')  # optional helper capacity, not a task gate
    return needed


def _percent(numerator, denominator):
    return (numerator / denominator * 100).quantize(Decimal('0.0001'))


@_trace_function
def summarize(rows, measures, date_col=None, group_by=None, top_n=None, max_groups=None, rank_by=None,
              shares=False, changes=False, calendar=False, period=None, start=None, end=None, year_over_year=False):
    """Exact totals and explicitly requested grouping/calendar analysis.

    top_n is applied only with an explicitly supplied rank_by measure.
    With period=None dates are observed days without filling. An explicit period
    (hour/day/week/month) fills missing buckets inside inclusive bounds. Weekday
    means Monday-Friday, not a regional working-day/holiday calendar.
    """
    _event('use', 'summarize')
    result = {'totals': {}, 'groups': [], 'daily': [], 'calendar': {}, 'skipped': [], 'warnings': []}
    try:
        rows, measures = _rows(rows), _columns(measures)
    except ValueError:
        _skip(result, 'summary', 'unsupported_input')
        return result
    with localcontext() as context:
        context.prec = 80
        values = {}
        for name in measures:
            raw = [row.get(name) for row in rows]
            if any(name not in row for row in rows):
                _skip(result, 'measure', 'missing_measure', name)
                continue
            if not raw or all(v is None for v in raw):
                _skip(result, 'measure', 'all_null', name)
                continue
            try:
                numbers = [_number(v) for v in raw]
                context.prec = max(context.prec, _precision(numbers))
                total = sum(numbers, Decimal(0))
            except (ValueError, DecimalException) as error:
                code = 'unsupported_input' if isinstance(error, ValueError) and str(error) == 'unsupported_input' else 'non_numeric'
                _skip(result, 'measure', code, name)
                continue
            values[name] = numbers
            if any(isinstance(v, float) for v in raw):
                result['warnings'].append({'code': 'float_decimal_spelling', 'column': name})
            result['totals'][name] = total
        if group_by is not None:
            try:
                columns = _columns(group_by)
                if not columns or any(any(c not in row for c in columns) for row in rows):
                    raise ValueError('invalid_group')
                groups = defaultdict(list)
                for index, row in enumerate(rows):
                    dimensions = tuple(row[c] for c in columns)
                    if any(not isinstance(v, (str, int, float, bool, type(None)))
                           or isinstance(v, float) and not math.isfinite(v) for v in dimensions):
                        raise ValueError('invalid_group')
                    key = tuple((type(v).__name__, v) for v in dimensions)
                    groups[key].append(index)
                if max_groups is not None:
                    if type(max_groups) is not int or max_groups < 1:
                        raise ValueError('invalid_group')
                    if len(groups) > max_groups:
                        raise ValueError('group_limit')
                buckets = [{'group': dict(zip(columns, (value for _, value in key))), 'is_other': False,
                            'totals': {m: sum((v[i] for i in indices), Decimal(0)) for m, v in values.items()}}
                           for key, indices in groups.items()]
                if top_n is not None:
                    if type(top_n) is not int or top_n < 1 or not isinstance(rank_by, str) or rank_by not in values:
                        raise ValueError('invalid_group')
                    buckets.sort(key=lambda bucket: (-bucket['totals'][rank_by], tuple(str(bucket['group'][c]) for c in columns)))
                    if len(buckets) > top_n:
                        others = buckets[top_n:]
                        buckets = buckets[:top_n] + [{'group': {}, 'is_other': True,
                            'totals': {m: sum((b['totals'][m] for b in others), Decimal(0)) for m in values}}]
                for bucket in buckets if shares else []:
                    bucket['shares_pct'] = {m: _percent(v, result['totals'][m]) if result['totals'][m] else None
                                            for m, v in bucket['totals'].items()}
                result['groups'] = buckets
                if shares and any(not total for total in result['totals'].values()):
                    _skip(result, 'shares_pct', 'zero_total')
            except (ValueError, TypeError, InvalidOperation) as error:
                _skip(result, 'groups', str(error) if str(error) in _REASONS else 'invalid_group')
        if period is not None:
            _period_summary(result, rows, measures, values, date_col, period, start, end, changes, year_over_year)
        elif date_col is not None:
            try:
                if not isinstance(date_col, str) or any(date_col not in row for row in rows):
                    raise ValueError('missing_date')
                days = []
                for row in rows:
                    value = row[date_col]
                    # Datetimes need an explicit upstream timezone/day decision.
                    if type(value) is date:
                        days.append(value)
                    elif isinstance(value, str) and len(value) == 10 and value[4] == '-' and value[7] == '-':
                        days.append(date.fromisoformat(value))
                    else:
                        raise ValueError('invalid_date')
                by_day = defaultdict(list)
                for index, day in enumerate(days):
                    by_day[day].append(index)
                prior = None
                for day, indices in sorted(by_day.items()):
                    total = {m: sum((v[i] for i in indices), Decimal(0)) for m, v in values.items()}
                    day_changes = {}
                    if changes and prior is not None:
                        if (day - prior[0]).days != 1:
                            _skip(result, 'daily_change', 'date_gap')
                        else:
                            for m, value in total.items():
                                baseline = prior[1][m]
                                day_changes[m] = _percent(value - baseline, baseline) if baseline else None
                                if not baseline:
                                    _skip(result, 'daily_change', 'zero_baseline', m)
                    result['daily'].append({'date': day.isoformat(), 'totals': total, 'change_pct': day_changes})
                    prior = day, total
                for label, weekend in ([('weekday', False), ('weekend', True)] if calendar else []):
                    selected = [item for item in result['daily'] if (date.fromisoformat(item['date']).weekday() >= 5) == weekend]
                    total = {m: sum((item['totals'][m] for item in selected), Decimal(0)) for m in values}
                    result['calendar'][label] = {'observed_days': len(selected), 'totals': total,
                        'mean_per_observed_day': {m: v / len(selected) if selected else None for m, v in total.items()}}
            except (ValueError, TypeError) as error:
                _skip(result, 'dates', str(error) if str(error) in _REASONS else 'invalid_date')
    return result


@_trace_function
def compare(current, previous):
    """Exact difference and percent change; zero baseline has no percentage."""
    _event('use', 'compare')
    try:
        current, previous = _number(current), _number(previous)
        with localcontext() as context:
            context.prec = _precision([current, previous])
            difference = current - previous
            return {'difference': difference, 'change_pct': _percent(difference, previous) if previous else None,
                    'status': 'ok' if previous else 'zero_baseline'}
    except (ValueError, DecimalException):
        _event('skip', 'non_numeric')
        return {'difference': None, 'change_pct': None, 'status': 'non_numeric'}


def _timestamp(value):
    if type(value) is date:
        return datetime.combine(value, datetime.min.time())
    if not isinstance(value, (str, datetime)): raise ValueError('invalid_date')
    parsed = value if isinstance(value, datetime) else datetime.fromisoformat(value.replace('Z', '+00:00'))
    # Explicit offsets are normalized to UTC; naive calendar values stay naive.
    return parsed.astimezone(timezone.utc).replace(tzinfo=None) if parsed.tzinfo else parsed


def _bucket(value, period):
    value = value.replace(minute=0, second=0, microsecond=0)
    if period == 'hour': return value
    value = value.replace(hour=0)
    if period == 'week': return value - timedelta(days=value.weekday())
    if period == 'month': return value.replace(day=1)
    return value


def _next_bucket(value, period):
    if period == 'month': return value.replace(year=value.year + (value.month == 12), month=value.month % 12 + 1)
    return value + timedelta(hours=1) if period == 'hour' else value + timedelta(days=7 if period == 'week' else 1)


def _period_summary(result, rows, measures, values, date_col, period, start, end, changes, year_over_year):
    """Aggregate once through summarize; explicit bounds are inclusive buckets.

    Missing buckets inside the requested/observed range are zeros. Year-over-year
    means same calendar date/hour/month; weeks use 52 weeks (same weekday).
    Feb 29 without a prior-year counterpart is explicitly unavailable.
    """
    result['periods'] = []
    try:
        if period not in ('hour', 'day', 'week', 'month') or not isinstance(date_col, str):
            raise ValueError('invalid_date')
        stamps = [_timestamp(row[date_col]) for row in rows]
        buckets = defaultdict(list)
        for index, stamp in enumerate(stamps): buckets[_bucket(stamp, period)].append(index)
        first = _bucket(_timestamp(start), period) if start is not None else min(buckets, default=None)
        last = _bucket(_timestamp(end), period) if end is not None else max(buckets, default=None)
        if first is None or last is None: return
        if first > last: raise ValueError('invalid_date')
        series = {}; cursor = first
        while cursor <= last:
            if len(series) >= 100000: raise ValueError('unsupported_input')
            series[cursor] = {m: sum((numbers[i] for i in buckets[cursor]), Decimal(0)) for m, numbers in values.items()}
            if not rows: series[cursor] = {m: Decimal(0) for m in measures}
            if cursor == last: break
            cursor = _next_bucket(cursor, period)
        # Reuse the same complete-measure selection; do not manufacture values
        # for a malformed column or silently aggregate a partial measure.
        baselines = {stamp: {m: sum((numbers[i] for i in indices), Decimal(0)) for m, numbers in values.items()} for stamp, indices in buckets.items()}
        baselines.update(series)
        previous = None
        for stamp, totals in series.items():
            item = {'date': stamp.isoformat(timespec='hours') if period == 'hour' else stamp.date().isoformat(), 'totals': totals}
            if changes:
                item['comparison'] = {m: compare(v, previous[m]) for m, v in totals.items()} if previous is not None else {}
            if year_over_year:
                try: prior = stamp - timedelta(weeks=52) if period == 'week' else stamp.replace(year=stamp.year - 1)
                except ValueError: prior = None
                item['year_over_year'] = {m: compare(v, baselines[prior][m]) if prior in baselines else
                    {'difference': None, 'change_pct': None, 'status': 'missing_baseline'} for m, v in totals.items()}
            result['periods'].append(item); previous = totals
    except (KeyError, TypeError, ValueError, OverflowError):
        result['periods'] = []
        _skip(result, 'periods', 'invalid_date')


def _json(value, decimal_text=str):
    """JSON with exact Decimal tokens by default, including in native chart data."""
    if isinstance(value, Decimal):
        return decimal_text(value) if value.is_finite() else 'null'
    if isinstance(value, dict):
        parts = (json.dumps(str(key), ensure_ascii=False) + ':' + _json(item, decimal_text)
                 for key, item in value.items())
        return '{' + ','.join(parts) + '}'
    if isinstance(value, (list, tuple)):
        return '[' + ','.join(_json(item, decimal_text) for item in value) + ']'
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def _judgement_values(rows, columns):
    values = {}
    for column in columns:
        parsed = []
        for row in rows:
            try:
                parsed.append(_number(row.get(column)))
            except (ValueError, DecimalException):
                parsed.append(None)
        values[column] = parsed
    return values


def _judgement_total(values, column, indexes):
    if column is None:
        return None
    numbers = [values[column][index] for index in indexes]
    return None if None in numbers else sum(numbers, Decimal(0))


def _judgement_period(values, indexes, metric, numerator, denominator, rate_unit,
                      standard_col, standard_numerator, standard_rate_unit, volume_col):
    amount = _judgement_total(values, numerator or (None if rate_unit else metric), indexes)
    volume = _judgement_total(values, denominator or volume_col, indexes)
    if numerator:
        value = amount / volume if amount is not None and volume else None
    elif rate_unit and len(indexes) != 1:
        value = None  # There is no valid unweighted roll-up of a precomputed rate.
    else:
        value = _judgement_total(values, metric, indexes)
    if rate_unit == 'percent' and value is not None:
        value /= 100

    standard = _judgement_total(values, standard_numerator or standard_col, indexes)
    if standard is not None and standard_numerator:
        standard = standard / volume if volume else None
    elif standard is not None and numerator:
        if volume:
            standards, weights = values[standard_col], values[denominator]
            standard = sum(standards[i] * weights[i] for i in indexes) / volume
        else:
            standard = None
    elif rate_unit and len(indexes) != 1:
        standard = None
    if standard_rate_unit == 'percent' and standard is not None:
        standard /= 100
    return {'value': value, 'amount': amount, 'volume': volume, 'standard': standard}


def _judgement_direction(delta):
    return 'up' if delta > 0 else 'down' if delta < 0 else 'flat'


def _judgement_number_text(value):
    if not value:
        return '0'
    if value.copy_abs() >= 1:
        shown = format(value, '.4f')
    else:
        shown = format(Decimal(format(value, '.8g')), 'f')
    return shown.rstrip('0').rstrip('.') if '.' in shown else shown


def _judgement_display(value, suffix=''):
    if value is None:
        return None
    magnitude = _judgement_number_text(value.copy_abs())
    sign = '-' if value < 0 else '+' if value > 0 else ''
    return {'signed': sign + magnitude + suffix, 'unsigned': magnitude + suffix}


def _judgement_change(previous, current, rate, flat_pct):
    if previous is None or current is None:
        return {'status': 'insufficient_data', 'label': '数据不足', 'difference': None,
                'change_pct': None, 'percentage_points': None, 'flat': None,
                'display': {'difference': None, 'change_pct': None, 'percentage_points': None}}
    difference = current - previous
    change_pct = difference / previous * 100 if previous else None
    points = difference * 100 if rate else None
    flat = abs(difference) * 100 < abs(previous) * flat_pct if previous else None
    return {'status': 'ok' if previous else 'zero_baseline', 'difference': difference,
            'change_pct': change_pct, 'percentage_points': points, 'flat': flat,
            'direction': _judgement_direction(difference),
            'label': '基本持平' if flat else {'up': '上升', 'down': '下降', 'flat': '无变化'}[
                _judgement_direction(difference)],
            'display': {'difference': _judgement_display(difference),
                        'change_pct': _judgement_display(change_pct, '%'),
                        'percentage_points': _judgement_display(points, 'pp')}}


def _judgement_trend(values, minimum):
    if len(values) <= minimum or None in values[-(minimum + 1):]:
        return {'status': 'insufficient_data', 'label': '数据不足', 'consecutive_changes': None}
    direction = _judgement_direction(values[-1] - values[-2])
    count = 0
    if direction != 'flat':
        for previous, current in zip(reversed(values[:-1]), reversed(values[1:])):
            if previous is None or current is None or _judgement_direction(current - previous) != direction:
                break
            count += 1
    sustained = count >= minimum
    return {'status': 'sustained' if sustained else 'not_sustained', 'direction': direction,
            'consecutive_changes': count,
            'label': ('持续上升' if direction == 'up' else '持续下降') if sustained else '未达到持续变化条件'}


def _judgement_volume_price(previous, current, dominance_pct):
    previous_volume, current_volume = previous['volume'], current['volume']
    previous_amount, current_amount = previous['amount'], current['amount']
    if (previous_amount is None or current_amount is None or previous_volume is None or current_volume is None
            or previous_volume <= 0 or current_volume <= 0):
        return {'status': 'insufficient_data', 'label': '数据不足'}
    previous_price = previous_amount / previous_volume
    current_price = current_amount / current_volume
    volume_numerator = (current_volume - previous_volume) * previous_amount
    price_numerator = (current_amount - previous_amount) * previous_volume - volume_numerator
    volume_effect = volume_numerator / previous_volume
    # The residual equals current_volume * (current_price - previous_price).
    # Calculating it this way keeps additive reconciliation for recurring prices.
    price_effect = (current_amount - previous_amount) - volume_effect
    result = {'volume_effect': volume_effect, 'price_effect': price_effect,
              'previous_price': previous_price, 'current_price': current_price,
              'display': {'volume_effect': _judgement_display(volume_effect),
                          'price_effect': _judgement_display(price_effect)}}
    if volume_numerator * price_numerator < 0:
        return {**result, 'status': 'opposite_directions', 'label': '量价方向相反'}
    total = abs(volume_numerator) + abs(price_numerator)
    if not total:
        return {**result, 'status': 'no_change', 'label': '量价无变化'}
    volume_weight = abs(volume_numerator) * 100
    price_weight = abs(price_numerator) * 100
    at_threshold = total * dominance_pct
    if volume_weight > price_weight and volume_weight >= at_threshold:
        dominant, label = 'volume', '以量为主'
    elif price_weight > volume_weight and price_weight >= at_threshold:
        dominant, label = 'price', '以价为主'
    else:
        dominant, label = 'balanced', '各约一半'
    return {**result, 'status': 'ok', 'dominant': dominant, 'label': label,
            'volume_share_pct': volume_weight / total, 'price_share_pct': price_weight / total}


def _judgement_gap_driver(change, actual_effect, standard_effect):
    if not change:
        return 'none'
    actual_drives = _judgement_direction(actual_effect) == _judgement_direction(change)
    standard_drives = _judgement_direction(standard_effect) == _judgement_direction(change)
    if actual_drives and standard_drives:
        return 'both'
    return 'actual' if actual_drives else 'standard'


def _judgement_standard(previous, current, rate):
    old_actual, new_actual = previous['value'], current['value']
    old_standard, new_standard = previous['standard'], current['standard']
    if None in (old_actual, new_actual, old_standard, new_standard):
        return {'status': 'insufficient_data', 'label': '数据不足'}
    old_gap, new_gap = old_actual - old_standard, new_actual - new_standard

    def level(gap):
        return 'above' if gap > 0 else 'below' if gap < 0 else 'at'

    signed_gap_change = new_gap - old_gap
    actual_change, standard_change = new_actual - old_actual, new_standard - old_standard
    changes = {'previous_gap': old_gap, 'current_gap': new_gap, 'signed_gap_change': signed_gap_change,
               'actual_change': actual_change, 'standard_change': standard_change}
    crossed = (old_gap < 0 < new_gap) or (new_gap < 0 < old_gap)
    if crossed:
        label = '由高于标准转为低于标准' if old_gap > 0 else '由低于标准转为高于标准'
        assessment = {'distance': 'crossed', 'label': label,
                      'signed_gap_driver': _judgement_gap_driver(signed_gap_change, actual_change, -standard_change)}
    else:
        distance_change = abs(new_gap) - abs(old_gap)
        # Average both orders of moving actual and standard; the effects sum to the distance change.
        if_actual_moves = abs(new_actual - old_standard)
        if_standard_moves = abs(old_actual - new_standard)
        actual_effect = (if_actual_moves - abs(old_gap) + abs(new_gap) - if_standard_moves) / 2
        standard_effect = distance_change - actual_effect
        changes.update(distance_change=distance_change, actual_distance_effect=actual_effect,
                       standard_distance_effect=standard_effect)
        assessment = {
            'distance': 'wider' if distance_change > 0 else 'narrower' if distance_change < 0 else 'unchanged',
            'distance_driver': _judgement_gap_driver(distance_change, actual_effect, standard_effect),
        }
    display = {key: _judgement_display(value * 100, 'pp') if rate else _judgement_display(value)
               for key, value in changes.items()}
    return {'status': 'ok', 'previous_state': level(old_gap), 'current_state': level(new_gap),
            'state_changed': level(old_gap) != level(new_gap), 'crossed': crossed,
            **assessment, **changes, 'display': display}


def _judgement_day(value):
    if type(value) is date:
        return value
    if not isinstance(value, str) or len(value) != 10:
        raise ValueError('invalid_date')
    day = date.fromisoformat(value)
    if day.isoformat() != value:
        raise ValueError('invalid_date')
    return day


def _judgement_calendar(rows, indexes, values, date_col, amount_col, numerator, denominator):
    try:
        by_row = {index: _judgement_day(rows[index].get(date_col)) for index in indexes}
    except (ValueError, TypeError):
        return {'status': 'insufficient_data', 'label': '数据不足'}
    weekdays = [index for index, day in by_row.items() if day.weekday() < 5]
    weekday_count = len({by_row[index] for index in weekdays})
    weekend_count = len(set(by_row.values())) - weekday_count
    total = _judgement_total(values, amount_col, weekdays)
    volume = _judgement_total(values, denominator, weekdays)
    return {'status': 'ok', 'weekdays': weekday_count, 'weekend_days': weekend_count,
            'weekday_daily_average': total / weekday_count if weekday_count and total is not None else None,
            'weekday_rate': total / volume if numerator and total is not None and volume else None}


def _judgement_group_rank(rows, index_by_period, order, values, columns,
                          amount_col, volume_col, dominance_pct, missing_as_zero):
    if amount_col is None:
        return {'status': 'insufficient_data', 'label': '数据不足'}
    def by_group(indexes):
        groups = defaultdict(list)
        for index in indexes:
            key = tuple(rows[index][column] for column in columns)
            if any(value is not None and type(value) not in (str, int) for value in key):
                raise ValueError('invalid_group')
            groups[key].append(index)
        return groups
    previous_period, current_period = order[-2:]
    try:
        previous = by_group(index_by_period[previous_period])
        current = by_group(index_by_period[current_period])
    except (KeyError, ValueError):
        return {'status': 'insufficient_data', 'label': '数据不足'}
    changes, missing_groups, incomplete = [], [], False
    for key in dict.fromkeys((*previous, *current)):
        group = dict(zip(columns, key))
        if key not in previous or key not in current:
            missing_groups.append({'group': group, 'missing_period': previous_period if key not in previous
                                   else current_period})
            if not missing_as_zero:
                incomplete = True
                continue
        old_indexes, new_indexes = previous.get(key, []), current.get(key, [])
        old = _judgement_total(values, amount_col, old_indexes)
        new = _judgement_total(values, amount_col, new_indexes)
        if old is None or new is None:
            incomplete = True
            continue
        change = new - old
        entry = {'group': group, 'change_amount': change,
                 'display': {'change_amount': _judgement_display(change)}}
        if volume_col:
            entry['volume_price'] = _judgement_volume_price(
                {'amount': old, 'volume': _judgement_total(values, volume_col, old_indexes)},
                {'amount': new, 'volume': _judgement_total(values, volume_col, new_indexes)}, dominance_pct)
        changes.append(entry)
    changes.sort(key=lambda entry: entry['change_amount'])
    result = {'changes': changes, 'missing_groups': missing_groups}
    if missing_groups:
        result['missing_group_note'] = ('缺失分组已按零计算' if missing_as_zero else
                                        '若已确认缺失分组等于零，可设置 missing_group_as_zero=True')
    if incomplete:
        return {**result, 'status': 'insufficient_data', 'label': '数据不足',
                'largest_drag': [], 'largest_contribution': []}
    return {**result, 'status': 'ok',
            'largest_drag': [e for e in changes if e['change_amount'] < 0 and e['change_amount'] == changes[0]['change_amount']],
            'largest_contribution': [e for e in changes if e['change_amount'] > 0 and e['change_amount'] == changes[-1]['change_amount']]}


def _judgement_output(result, emit):
    if emit:
        try:
            print(_json(result, _judgement_number_text))
        except (OSError, ValueError):
            pass
    return result


def _judgement_period_order(keys, explicit):
    if explicit is not None:
        if (not isinstance(explicit, (list, tuple)) or any(type(key) not in (str, int) for key in explicit)
                or set(explicit) != set(keys) or len(explicit) != len(keys)):
            raise ValueError('unsupported_input')
        return explicit, '按指定期间顺序比较'
    if all(type(key) is int or re.fullmatch(r'[+-]?[0-9]+', key) for key in keys):
        numeric_keys = [int(key) for key in keys]
        if len(set(numeric_keys)) == len(keys):
            return sorted(keys, key=int), '按整数期间升序比较'
    if all(isinstance(key, str) for key in keys):
        date_formats = (
            (r'[0-9]{4}-[0-9]{2}-[0-9]{2}', date.fromisoformat),
            (r'[0-9]{4}-[0-9]{2}', lambda key: date.fromisoformat(key + '-01')),
            (r'[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?',
             datetime.fromisoformat),
        )
        for pattern, parse in date_formats:
            if all(re.fullmatch(pattern, key) for key in keys):
                try:
                    return sorted(keys, key=parse), '按日期期间升序比较'
                except ValueError:
                    break
    return list(keys), '按出现顺序比较'


@_trace_function
def judge(rows, metric, *, period_col='period', period_order=None, group_by=None, date_col=None,
          numerator=None, denominator=None, standard_col=None, standard_numerator=None,
          standard_rate_unit=None, volume_col=None, is_rate=False, rate_unit=None, flat_pct='1',
          sustained_changes=3, dominance_pct='55', missing_group_as_zero=False, emit=True):
    """Return and optionally echo advisory arithmetic for adjacent periods.

    ISO dates, ISO months, local timestamps and integer periods sort ascending by default.
    Supply period_order for other labels or to override the order. For
    is_rate=True supply rate_unit='fraction' or 'percent' for a precomputed
    column. Computed rates and rate gaps are returned as fractions. Provide
    numerator and denominator for weighted rates. A standard amount column
    for such a ratio uses standard_numerator (divided by the same denominator).
    An already computed standard rate uses standard_col and standard_rate_unit
    ('fraction' or 'percent'); for a precomputed actual rate it defaults to
    rate_unit. In amount mode, standard_col is additive.
    volume_col is the quantity for an additive amount. Group amount ranking
    and group volume/price effects use the latest pair. Missing groups are
    unknown unless explicitly treated as zero. Calendar counts distinct observed local ISO dates and
    averages weekday amounts. Weekdays mean Monday-Friday; holidays are ignored.
    Printed numbers use fixed-point notation, at most four fractional digits
    for magnitudes of one or more, and eight significant digits below one.
    Crossings use signed-gap attribution; other pairs compare absolute distance.
    """
    _event('use', 'judge')
    failure = {'status': 'insufficient_data', 'label': '数据不足', 'skipped': []}
    try:
        rows = _rows(rows)
        group_columns = _columns(group_by) if group_by is not None else []
        optional_columns = (date_col, numerator, denominator, standard_col, standard_numerator, volume_col)
        _columns([metric, period_col])
        if (not rows
                or any(column is not None and (not isinstance(column, str) or not column) for column in optional_columns)
                or (numerator is None) != (denominator is None) or numerator and volume_col
                or type(sustained_changes) is not int or sustained_changes < 1
                or type(is_rate) is not bool or type(missing_group_as_zero) is not bool):
            raise ValueError('unsupported_input')
        flat_pct, dominance_pct = _number(flat_pct), _number(dominance_pct)
        if flat_pct < 0 or not 50 <= dominance_pct <= 100:
            raise ValueError('unsupported_input')
        index_by_period = defaultdict(list)
        for index, row in enumerate(rows):
            key = row.get(period_col)
            if type(key) not in (str, int) or key == '':
                raise ValueError('unsupported_input')
            index_by_period[key].append(index)
        order, order_basis = _judgement_period_order(list(index_by_period), period_order)
        rate = is_rate or numerator is not None
        units = ('fraction', 'percent')
        if (is_rate and rate_unit not in units) or (not is_rate and rate_unit is not None):
            failure['hint'] = "预计算比率请设置 is_rate=True 和 rate_unit='fraction' 或 'percent'"
            raise ValueError('unsupported_input')
        if numerator and (is_rate or rate_unit is not None):
            failure['hint'] = '提供 numerator 和 denominator 时会计算比率，无需设置 is_rate 或 rate_unit'
            raise ValueError('unsupported_input')
        if (standard_numerator and (not numerator or standard_col or standard_rate_unit is not None)
                or standard_rate_unit is not None and (not rate or not standard_col or standard_rate_unit not in units)
                or numerator and standard_col and standard_rate_unit is None):
            failure['hint'] = '标准金额用 standard_numerator；标准率用 standard_col 和 standard_rate_unit'
            raise ValueError('unsupported_input')
        amount_col = numerator or (None if rate else metric)
        measure_columns = list(dict.fromkeys(c for c in (
            numerator or metric, denominator, standard_col, standard_numerator, volume_col) if c is not None))
        values = _judgement_values(rows, measure_columns)
        samples = [value for vector in values.values() for value in vector if value is not None]
        with localcontext() as context:
            context.prec = 2 * _precision(samples + [flat_pct, dominance_pct])
            summaries = [_judgement_period(values, index_by_period[key], metric, numerator, denominator,
                         rate_unit, standard_col, standard_numerator, standard_rate_unit or rate_unit,
                         volume_col) for key in order]
            comparisons = []
            for index, (previous, current) in enumerate(zip(summaries, summaries[1:])):
                pair = {'previous_period': order[index], 'current_period': order[index + 1],
                        **_judgement_change(previous['value'], current['value'], rate, flat_pct)}
                if denominator or volume_col:
                    pair['volume_price'] = _judgement_volume_price(previous, current, dominance_pct)
                if standard_col or standard_numerator:
                    pair['standard'] = _judgement_standard(previous, current, rate)
                comparisons.append(pair)
            result = {'status': 'ok' if any(pair['status'] != 'insufficient_data' for pair in comparisons)
                      else 'insufficient_data', 'metric': metric, 'period_order_basis': order_basis,
                      'value_unit': 'fraction' if rate else 'amount',
                      'periods': [dict(period=key, **summary) for key, summary in zip(order, summaries)],
                      'comparisons': comparisons,
                      'trend': _judgement_trend([entry['value'] for entry in summaries], sustained_changes)}
            if result['status'] == 'insufficient_data':
                result['label'] = '数据不足'
            if group_columns and comparisons:
                result['group_ranking'] = _judgement_group_rank(rows, index_by_period, order,
                    values, group_columns, amount_col, denominator or volume_col,
                    dominance_pct, missing_group_as_zero)
            if date_col:
                calendar = [_judgement_calendar(rows, index_by_period[key], values, date_col, amount_col,
                            numerator, denominator) for key in order]
                result['calendar'] = {'basis': '按已提供日期统计，周一至周五为工作日，不含节假日调整',
                    'periods': [dict(period=key, **entry) for key, entry in zip(order, calendar)]}
                for index, pair in enumerate(comparisons):
                    previous, current = calendar[index:index + 2]
                    if previous['status'] == current['status'] == 'ok':
                        pair['calendar'] = {
                            'weekday_count_differs': previous['weekdays'] != current['weekdays'],
                            'weekend_count_differs': previous['weekend_days'] != current['weekend_days'],
                            'weekday_average': _judgement_change(previous['weekday_daily_average'],
                                                                 current['weekday_daily_average'], False, flat_pct),
                        }
                        if pair['calendar']['weekday_count_differs'] or pair['calendar']['weekend_count_differs']:
                            pair['calendar']['warning'] = '两期工作日或周末天数不同，请同时比较工作日日均'
            return _judgement_output(result, emit)
    except (ValueError, TypeError, DecimalException):
        _skip(failure, 'judgement', 'unsupported_input')
        return _judgement_output(failure, emit)


def _chart_number(token):
    amount = Decimal(token)
    floating = float(amount)
    if not math.isfinite(floating):
        raise ValueError('non_numeric')
    return int(amount) if amount == amount.to_integral_value() else floating


def _chart_json(result):
    if not isinstance(result, dict) or not isinstance(result.get('spec'), dict):
        return _json(result)
    rendered = _json(result['spec'])
    exact = result.get('spec_json')
    # Compare serialized specs so a change such as 1 to true is visible.
    if isinstance(exact, str):
        try:
            if _json(json.loads(exact, parse_float=_chart_number)) == rendered:
                return exact
        except (ValueError, DecimalException):
            pass
    return rendered


@_trace_function
def chart(rows, x, y, path=None, kind='line', title=None, xlabel=None, ylabel=None, format='image'):
    """Small matplotlib convenience; all other charts remain ordinary Python."""
    _event('use', 'chart')
    result = {'path': None, 'skipped': [], 'warnings': []}
    if kind not in ('line', 'bar'):
        _skip(result, 'chart', 'unsupported_chart')
        return result
    try:
        rows, columns = _rows(rows), _columns(y)
        xs = [row[x] for row in rows]
        # None is a gap: a period may have no value for one metric.
        ys = [[None if row[c] is None else float(_number(row[c])) for row in rows] for c in columns]
        known = [v for series in ys for v in series if v is not None]
        if not known or any(not math.isfinite(v) for v in known):
            raise ValueError('non_numeric')
    except (KeyError, TypeError, ValueError, InvalidOperation):
        _skip(result, 'chart', 'unsupported_input')
        return result
    if format == 'vega-lite':
        # Native data remains long-form; generated dimension/metric/value names
        # avoid collisions with arbitrary input column names.
        # A line needs the null record to break the path at a missing period.
        result['spec'] = {'data': {'values': [{'dimension': str(row[x]), 'metric': name,
                                             'value': None if row[name] is None else _number(row[name])}
                                             for row in rows for name in columns if kind == 'line' or row[name] is not None]},
                          'mark': kind, 'encoding': {'x': {'field': 'dimension', 'type': 'ordinal', 'title': xlabel or x},
                          'y': {'field': 'value', 'type': 'quantitative', 'title': ylabel or ''},
                          'color': {'field': 'metric', 'type': 'nominal', 'title': ''}}}
        if kind == 'bar' and len(columns) >= 2:
            result['spec']['encoding']['xOffset'] = {'field': 'metric'}
        if title: result['spec']['title'] = str(title)
        result['spec_json'] = _json(result['spec'])
        result['spec'] = json.loads(result['spec_json'], parse_float=_chart_number)
        return result
    if format != 'image' or path is None:
        _skip(result, 'chart', 'unsupported_chart'); return result
    try:
        from matplotlib.figure import Figure
        from matplotlib.backends.backend_agg import FigureCanvasAgg
    except ImportError:
        _skip(result, 'chart', 'backend_unavailable')
        return result
    try:
        figure = Figure(figsize=(9, 4.5), layout='constrained')
        FigureCanvasAgg(figure)
        axes = figure.subplots()
        for name, values in zip(columns, ys):
            values = [math.nan if v is None else v for v in values]
            if kind == 'line':
                axes.plot(xs, values, label=name)
            else:
                # Generic grouped bars; no business series or metric count limit.
                width = 0.8 / len(columns)
                offset = (columns.index(name) - (len(columns) - 1) / 2) * width
                axes.bar([i + offset for i in range(len(xs))], values, width=width, label=name)
                axes.set_xticks(range(len(xs)), [str(value) for value in xs])
        axes.set(title=title or '', xlabel=xlabel or x, ylabel=ylabel or '')
        axes.legend()
        figure.savefig(path)
        result['path'] = os.fspath(path)
    except (ValueError, TypeError, OSError):
        _skip(result, 'chart', 'output_error')
    return result


@_trace_function
def render_reply(title='', scope='', rows=(), columns=None, method=(), evidence=None, conclusions='', excel_path=None, chart_spec=None):
    """Return editable Markdown and echo it to stdout as ordinary execution output."""
    _event('use', 'render_reply')
    def cell(value):
        return str(value).replace('\\', '\\\\').replace('|', '\\|').replace('\n', ' ')
    try:
        rows = _rows(rows)
        columns = _columns(columns if columns is not None else (list(rows[0]) if rows else []))
        evidence = evidence if isinstance(evidence, dict) else {}
        labels = [c + ('【' + evidence[c] + '】' if evidence.get(c) in ('实测', '推算') else '') for c in columns]
        table = ['| ' + ' | '.join(map(cell, labels)) + ' |', '| ' + ' | '.join('---' for _ in columns) + ' |'] if columns else []
        table += ['| ' + ' | '.join(cell(row.get(c, '')) for c in columns) + ' |' for row in rows] if columns else []
        methods = [method] if isinstance(method, str) else method if isinstance(method, (list, tuple)) else []
        rendered = '\n\n'.join(part for part in [('# ' + str(title)) if title else '', str(scope), '\n'.join(table),
            str(conclusions), ('我是怎么算的\n' + '\n'.join('- ' + str(v) for v in methods)) if methods else ''] if part)
        if chart_spec is not None:
            failed = isinstance(chart_spec, dict) and chart_spec.get('skipped') and not isinstance(chart_spec.get('spec'), dict)
            rendered += '\n\n图表未能生成，请以文字和表格为准。' if failed else '\n\n```vega-lite\n' + _chart_json(chart_spec) + '\n```'
        if excel_path is not None:
            # openpyxl initializes MIME types at import. Task-local Excel output
            # needs only built-ins, not host web-server configuration files.
            import mimetypes
            knownfiles = mimetypes.knownfiles
            try:
                mimetypes.knownfiles = []
                from openpyxl import Workbook
            finally:
                mimetypes.knownfiles = knownfiles
            workbook = Workbook(); sheet = workbook.active
            sheet.append(columns)
            for row in rows:
                cells = [row.get(c) for c in columns]
                # Excel numeric cells carry at most 15 significant digits.
                # Keep larger exact numbers as text instead of changing them.
                sheet.append([str(v) if (isinstance(v, Decimal) or type(v) is int) and len(_number(v).as_tuple().digits) > 15 else v for v in cells])
            # Source text must remain text, never become an Excel formula.
            for cells in sheet.iter_rows():
                for cell in cells:
                    if isinstance(cell.value, str): cell.data_type = 's'
            workbook.save(excel_path)
        if rendered:
            try: print(rendered)
            except (OSError, ValueError): pass  # Optional echo must not reject a valid report.
        return rendered
    except (ValueError, TypeError, OSError, ImportError):
        _event('skip', 'unsupported_input')
        return ''  # Caller can render any other representation normally.


@_trace_function
def check(rows, totals=None, share_columns=(), expected_rows=None, tolerance='0.01'):
    """Advisory only; choose rules explicitly, never infer grain/count semantics."""
    _event('use', 'check')
    warnings = []
    try:
        rows = _rows(rows)
        tolerance = abs(_number(tolerance))
        if expected_rows is not None and len(rows) != expected_rows:
            warnings.append({'code': 'row_count_mismatch'})
        with localcontext() as context:
            context.prec = 80
            for column, expected in (totals or {}).items():
                try:
                    numbers = [_number(row[column]) for row in rows]
                    expected = _number(expected)
                    context.prec = max(context.prec, _precision(numbers + [expected]))
                    actual = sum(numbers, Decimal(0))
                    if abs(actual - expected) > tolerance:
                        warnings.append({'code': 'total_mismatch', 'column': column})
                except (ValueError, TypeError, KeyError, DecimalException):
                    warnings.append({'code': 'unsupported_input', 'column': column})
                    _event('skip', 'unsupported_input')
            for column in _columns(share_columns):
                try:
                    numbers = [_number(row[column]) for row in rows]
                    context.prec = max(context.prec, _precision(numbers))
                    actual = sum(numbers, Decimal(0))
                    if abs(actual - 100) > tolerance:
                        warnings.append({'code': 'share_sum_mismatch', 'column': column})
                except (ValueError, TypeError, KeyError, DecimalException):
                    warnings.append({'code': 'unsupported_input', 'column': column})
                    _event('skip', 'unsupported_input')
    except (ValueError, TypeError, KeyError, AttributeError, DecimalException):
        warnings.append({'code': 'unsupported_input'})
        _event('skip', 'unsupported_input')
    return {'warnings': warnings}


if _TRACE_ENABLED:
    _trace_finished('import_helper', _IMPORT_EPOCH, _IMPORT_STARTED, 'completed')
