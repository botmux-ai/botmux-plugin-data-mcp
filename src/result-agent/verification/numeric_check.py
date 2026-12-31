"""Value-source checking over task rows and host-collected execution output.

No model-authored expression language, arbitrary imports or data declarations.
"""
import hashlib
import json
import re
import sys
from light_numbers import CHART, NUMBER, UNMATCHED_MARK, NumericSources, ResultCounts, mark_unmatched, numeric

POLICY = 'numeric-source-v3'


TRUNCATED = '\n\n正文过长，已截断。'


def truncate(text, limit=50000):
    # Use the same UTF-16 budget as the host, including astral characters.
    encoded = text.encode('utf-16-le', errors='surrogatepass')
    if len(encoded) <= 2 * limit:
        return text, False
    prefix = encoded[:2 * (limit-len(TRUNCATED))].decode('utf-16-le', errors='ignore')
    for block in CHART.finditer(text):
        if block.start() < len(prefix) < block.end():
            prefix = prefix[:block.start()]
            break
    prefix = re.sub(r'https?://[^\s<>\x22\x60\\\])}]*$', '', prefix, flags=re.I)
    prefix = re.sub(r'[+-]?[0-9][0-9,.]*(?:[%元万亿KM]|万元|亿元)?$', '', prefix)
    for length in range(len(UNMATCHED_MARK) - 1, 0, -1):
        if prefix.endswith(UNMATCHED_MARK[:length]) and re.search(r'[0-9%％元万亿KM]$', prefix[:-length]):
            # Keep the original token and its annotation together at the boundary.
            prefix = re.sub(r'[+−-]?[0-9][0-9,.]*(?:[ \t]*[%％元万亿KM]+)?$', '', prefix[:-length])
            break
    return prefix, True


def source_table(envelope):
    # Program-only transport recovery, never triggered by unmatched numbers.
    columns = [c if isinstance(c, str) else c['name'] for c in envelope['manifest']['columns']]
    escape = lambda v: str(v).replace('|', ' ').replace('\r', ' ').replace('\n', ' ')
    lines = ['| ' + ' | '.join(escape(c) for c in columns) + ' |', '| ' + ' | '.join('---' for _ in columns) + ' |']
    for row in envelope['rows']:
        line = '| ' + ' | '.join(escape(row.get(c, '')) for c in columns) + ' |'
        if sum(len(v) + 1 for v in lines) + len(line) > 45000:
            lines.append('正文容量有限，仅展示部分已返回行。')
            break
        lines.append(line)
    return '分析未能完成；以下仅展示本次查询已返回的数据。\n\n' + '\n'.join(lines)


def numbered_recheck_values(outputs):
    values, seen = {}, set()
    for output in outputs:
        if not isinstance(output, str): continue
        for line in output.splitlines():
            match = re.fullmatch(r'[ \t]*([1-9]|[12][0-9]|3[0-2])[ \t]*:[ \t]*(.*)', line)
            if not match: continue
            issue_id = int(match[1])
            if issue_id in seen:
                values.pop(issue_id, None)
                continue
            seen.add(issue_id)
            text = match[2].strip()
            value = NUMBER.fullmatch(text) if len(text) <= 128 else None
            if value and not value['suffix'] and (number := numeric(text.replace(',', ''))) is not None:
                values[issue_id] = number
    return values


def verify(request):
    envelope, text = request['envelope'], request['candidate']
    if not isinstance(text, str):
        raise ValueError('candidate')
    text, input_cut = truncate(text)
    sources = NumericSources(envelope['rows'])
    source_count = len(sources.values)
    for output in request.get('execution_outputs', []):
        sources.add_output(output)
    repair_outputs = request.get('repair_outputs', [])
    repair = numbered_recheck_values(repair_outputs)
    fallback = not text.strip()
    if fallback:
        text = source_table(envelope)
    has_chart = CHART.search(text) is not None
    counts = ResultCounts(envelope)
    text, marker_ends, details, initially_unmatched = mark_unmatched(
        text, sources, request.get('resource_urls', []), repair, counts)
    unmatched = len(marker_ends)
    errors = [{'kind': 'narrative', 'code': 'unbound_quantitative_text'}] if unmatched else []
    if fallback: errors.append({'kind': 'candidate', 'code': 'no_deliverable_content'})
    incomplete = request.get('execution_incomplete') is True
    if incomplete:
        errors.append({'kind': 'candidate', 'code': 'execution_evidence_incomplete'})
    manifest = envelope['manifest']
    incomplete_source = any(manifest.get(k) is True for k in ('truncated', 'truncation_uncertain', 'user_limit_reached'))
    incomplete_source |= type(manifest.get('row_count')) is int and manifest['row_count'] != len(envelope['rows'])
    incomplete_source |= type(manifest.get('rows_before_limit_at_least')) is int and manifest['rows_before_limit_at_least'] > len(envelope['rows'])
    notices = []
    if incomplete_source:
        notices.append('结果不完整或完整性未确认，仅基于已返回行。')
    # Rechecking prose cannot validate a chart that was unchecked in the first draft.
    checked = sources.checked - initially_unmatched
    if not checked and (has_chart or request.get('raster_chart') is True):
        notices.append('图片数据未经程序核对。' if request.get('raster_chart') is True else '图表数据未经程序核对。')

    def footer(count):
        report = [f'有 {count} 个数字未能核对，已在正文标注。'] if count else []
        return ''.join('\n\n' + notice for notice in [*notices, *report])

    # Reserve space for the larger count and report only annotations visible after the cut.
    final_body, output_cut = truncate(text, 50000 - len(footer(unmatched)) - (len(TRUNCATED) if input_cut else 0))
    if input_cut and output_cut:
        final_body, _ = truncate(text, 50000 - len(footer(unmatched)))
    visible = sum(end <= len(final_body) for end in marker_ends)
    details = [detail for detail, end in zip(details, marker_ends) if end <= len(final_body)] if not repair_outputs else []
    text = final_body + (TRUNCATED if input_cut or output_cut else '') + footer(visible)
    kinds = (['source'] if source_count or counts.used else []) + (['execution'] if request.get('execution_outputs') or repair else [])
    # Record the numbered evidence separately from the pool used for first-pass matching.
    audited_values = sources.values.union(repair.values()) if repair else sources.values
    digest = hashlib.sha256('\n'.join(str(v) for v in sorted(audited_values)).encode()).hexdigest()
    return {'policy': POLICY, 'status': 'partial' if errors or incomplete_source else 'verified' if sources.checked else 'not_applicable',
            'markdown': text, 'checked_count': sources.checked - unmatched, 'unmatched_count': unmatched, 'unmatched_types': sources.unmatched_types, 'unmatched_details': details, 'errors': errors,
            'truncated': input_cut or output_cut,
            'source_audit': {'kinds': kinds, 'count': len(audited_values), 'hash': digest}}


if __name__ == '__main__':
    try:
        print(json.dumps(verify(json.load(sys.stdin)), ensure_ascii=False))
    except (ValueError, TypeError, KeyError, OverflowError, RecursionError):
        sys.exit(1)
