"""Value-source checking over task rows and host-collected execution output.

No model-authored expression language, arbitrary imports or data declarations.
"""
import hashlib
import json
import re
import sys
from light_numbers import CHART, NumericSources, count_unmatched

POLICY = 'numeric-source-v3'


TRUNCATED = '\n\n正文过长，已截断。'


def truncate(text, limit):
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


def verify(request):
    envelope, text = request['envelope'], request['candidate']
    if not isinstance(text, str):
        raise ValueError('candidate')
    manifest = envelope['manifest']
    incomplete_source = any(manifest.get(k) is True for k in ('truncated', 'truncation_uncertain'))
    incomplete_source |= type(manifest.get('row_count')) is int and manifest['row_count'] != len(envelope['rows'])
    incomplete_source |= type(manifest.get('rows_before_limit_at_least')) is int and manifest['rows_before_limit_at_least'] > len(envelope['rows'])
    notices = []
    if (not incomplete_source and manifest.get('user_limit_reached') is True
            and not (manifest.get('limit_injected') or manifest.get('limit_capped'))):
        notices.append('本次查询达到 SQL 设定的行数上限，分析基于已返回记录。')
    if incomplete_source:
        notices.append('结果不完整或完整性未确认，仅基于已返回行。')
    footer = ''.join('\n\n' + notice for notice in notices)
    limit = 50000 - len(footer)
    text, truncated = truncate(text, limit)
    fallback = not text.strip()
    if fallback:
        text, fallback_cut = truncate(source_table(envelope), limit)
        truncated |= fallback_cut

    sources = NumericSources(envelope['rows'])
    source_count = len(sources.values)
    for output in request.get('execution_outputs', []):
        sources.add_output(output)
    unmatched = count_unmatched(text, sources, request.get('resource_urls', []))
    errors = [{'kind': 'narrative', 'code': 'unbound_quantitative_text'}] if unmatched else []
    if fallback: errors.append({'kind': 'candidate', 'code': 'no_deliverable_content'})
    if request.get('execution_incomplete') is True:
        errors.append({'kind': 'candidate', 'code': 'execution_evidence_incomplete'})
    text += (TRUNCATED if truncated else '') + footer
    kinds = (['source'] if source_count else []) + (['execution'] if request.get('execution_outputs') else [])
    digest = hashlib.sha256('\n'.join(str(v) for v in sorted(sources.values)).encode()).hexdigest()
    return {'policy': POLICY, 'status': 'partial' if errors or incomplete_source else 'verified' if sources.checked else 'not_applicable',
            'markdown': text, 'checked_count': sources.checked - unmatched, 'unmatched_count': unmatched, 'unmatched_types': sources.unmatched_types, 'errors': errors,
            'source_audit': {'kinds': kinds, 'count': len(sources.values), 'hash': digest}}


if __name__ == '__main__':
    try:
        print(json.dumps(verify(json.load(sys.stdin)), ensure_ascii=False))
    except (ValueError, TypeError, KeyError, OverflowError, RecursionError):
        sys.exit(1)
