import json
import random
import sys
import unittest
from decimal import Decimal
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'src/result-agent/verification'))
from numeric_check import verify, POLICY

# Independent integer-index formula; no business records or example outputs.
ROWS = [{'amount': str(Decimal(n * 173 + 41) / 100)} for n in range(1, 7)]
ENVELOPE = {'manifest': {'columns': ['amount']}, 'rows': ROWS}
TOTAL = sum(Decimal(row['amount']) for row in ROWS)


def check(text, outputs=(), envelope=ENVELOPE, **more):
    return verify(dict(envelope=envelope, candidate=text, execution_outputs=outputs, **more))


class NumericExecutionCheck(unittest.TestCase):
    def test_annotation_keeps_chart_fences_separate_from_headings(self):
        missing = Decimal(97 * 101 + 13) / 100
        for newline, position in [(n, p) for n in ['\n', '\r\n'] for p in ['before', 'after', 'both']]:
            with self.subTest(newline=newline, position=position):
                chart = newline.join(['```vega-lite', json.dumps({
                    'mark': 'line', 'data': {'values': [{'x': n, 'y': n * 7 + 3} for n in range(3)]}
                }), '```'])
                boundary = newline * 2
                wrong = f'错值 {missing:.2f} 元。'
                candidate = ((wrong if position != 'after' else '') + '结论保留。' + boundary
                             + '### 合成趋势' + boundary + chart + boundary + '图后说明。'
                             + (wrong if position != 'before' else ''))
                result = check(candidate)
                self.assertEqual(result['unmatched_count'], 2 if position == 'both' else 1)
                self.assertIn(f'{missing:.2f} 元（未核对）', result['markdown'])
                self.assertIn('结论保留。', result['markdown'])
                self.assertIn('### 合成趋势' + boundary + chart + boundary + '图后说明。', result['markdown'])

    def test_long_reply_and_added_notices_are_truncated_without_failing(self):
        for body in ['字' * 50001]:
            result = check(body)
            self.assertLessEqual(len(result['markdown']), 50000)
            self.assertIn('已截断', result['markdown'])
        complete = '字' * 49980 + ' 合计 2.14元。'
        self.assertEqual(check(complete)['markdown'], complete)
        result = check('错误 87654.32元。' + '字' * 49980)
        self.assertIn('有 1 个数字未能核对，已在正文标注', result['markdown'])
        self.assertLessEqual(len(result['markdown']), 50000)

    def test_truncated_registered_url_does_not_become_a_new_link(self):
        url = 'https://synthetic.invalid/path?token=' + 'a' * 100
        result = check('字' * 49950 + ' ' + url, resource_urls=[url])
        self.assertNotIn('https://synthetic.invalid', result['markdown'])
        self.assertIn('已截断', result['markdown'])

    def test_total_typo_is_marked_alongside_the_independent_conclusion(self):
        wrong = TOTAL / 10
        result = check(f'合计 {wrong:.2f} 元。结论仍保留。', [str(TOTAL)])
        self.assertIn(f'合计 {wrong:.2f} 元（未核对）', result['markdown'])
        self.assertIn('结论仍保留', result['markdown'])
        self.assertEqual(result['unmatched_count'], 1)
        self.assertEqual(check(f'合计 {TOTAL:.2f} 元。', [str(TOTAL)])['status'], 'verified')

    def test_scales_and_rounding_use_original_values(self):
        amount = Decimal(sum(n * 130003 + 37 for n in range(1, 9))) / 100
        outputs = [str(amount)]
        right = amount / 10000
        result = check(f'合计 {right:.2f} 万元。', outputs)
        self.assertEqual(result['status'], 'verified')
        wrong = right / 10
        self.assertEqual(check(f'合计 {wrong:.2f} 万元。独立结论。', outputs)['unmatched_count'], 1)
        for suffix, scale in [('K',1000),('M',1000000),('亿',100000000)]:
            with self.subTest(suffix=suffix):
                self.assertEqual(check(f'合计 {amount/scale:.8f}{suffix}。',outputs)['status'],'verified')

    def test_percent_requires_observed_ratio_or_explicit_percent(self):
        ratio = Decimal(3) / 8
        self.assertEqual(check('占比 0.375%。保留结论。',[str(ratio)])['unmatched_count'],1)
        self.assertEqual(check('占比 37.50%。',[str(ratio)])['status'],'verified')
        self.assertEqual(check('占比 37.50%。',['37.5%'])['status'],'verified')
        self.assertEqual(check('比值 0.375。',[str(ratio)])['status'],'verified')
        self.assertEqual(check('占比 37.50%。',['37.5'])['unmatched_count'],1)

    def test_source_cells_are_evidence_without_execution(self):
        self.assertEqual(check('来源 2.14 元。')['status'],'verified')
        percent_source={'manifest':{'columns':['value']},'rows':[{'value':'37.5%'}]}
        self.assertEqual(check('占比 37.5%。',envelope=percent_source)['status'],'verified')
        self.assertEqual(check('占比 2.14%。')['unmatched_count'],1)

    def test_tables_share_the_body_check_and_headers_are_free_text(self):
        result=check('| 中文表头 |\n| --- |\n| 2.14 |\n| 98765.43 |\n\n独立结论。')
        self.assertIn('中文表头',result['markdown']);self.assertIn('2.14',result['markdown'])
        self.assertIn('| 98765.43（未核对） |',result['markdown']);self.assertIn('独立结论',result['markdown'])
        self.assertEqual(result['unmatched_count'],1)

    def test_dates_years_row_numbers_and_resource_names_are_metadata(self):
        text='1997年4月。1997-04-03。04-03。最近7天。1月。年份：1997。第9行。\n1. 独立结论。\n![图](chart-987.png)'
        result=check(text, resource_urls=['chart-987.png'])
        self.assertEqual(result['unmatched_count'],0)
        self.assertIn('1997-04-03',result['markdown'])
        self.assertIn('第9行',result['markdown'])

    def test_checked_count_includes_duplicates_and_excludes_links(self):
        result = check('已算 2.14 元，另有 2.14元。错误 98.01元。https://synthetic.invalid/98.01')
        self.assertEqual(result['checked_count'], 2)
        self.assertEqual(result['unmatched_count'], 1)

    def test_unsigned_magnitude_respects_adjacent_direction_and_explicit_signs(self):
        for source, accepted, marked in [
            ('-280', ['差额 280元。','减少 280元。','差额 −280元。'], ['增加 280元。','差额 +280元。']),
            ('280', ['差额 280元。','增加 280元。','差额 ＋280元。'], ['下降 280元。','差额 -280元。']),
        ]:
            for body in accepted:
                self.assertEqual(check(body, [source])['markdown'], body)
            for body in marked:
                result = check(body, [source])
                self.assertIn('元（未核对）', result['markdown'])
                self.assertEqual(result['unmatched_count'], 1)
        self.assertEqual(check('降低 40.0%。', ['-40.00%'])['unmatched_count'], 0)

    def test_execution_decrease_without_a_minus_sign(self):
        count = 17 * 11
        percent = Decimal(7) / 2
        output = [f'减少 {count} 笔，下降 {percent}%']
        body = f'减少 {count} 笔，下降 {percent}%'
        self.assertEqual(check(body, output)['markdown'], body)
        for opposite in [output, [f'delta=-{count}', f'-{percent}%']]:
            self.assertEqual(check(f'增加 {count} 笔，上升 {percent}%', opposite)['unmatched_count'], 2)
        self.assertEqual(check(f'减少 {count} 笔。', [f'并未减少 {count} 笔'])['unmatched_count'], 1)

    def test_percentage_point_accepts_ratio_or_magnitude_without_accepting_inverse_scale(self):
        points = Decimal(11) / 100
        for unit in [' 个百分点', '百分点', ' pp', 'PP']:
            body = f'上升 {points}{unit}。'
            for observed in [str(points), str(points / 100), f'{points}%']:
                self.assertEqual(check(body, [observed])['markdown'], body)
            self.assertEqual(check(body, [str(points * 100)])['unmatched_count'], 1)
            self.assertEqual(check(body, [str(-points / 100)])['unmatched_count'], 1)
            self.assertEqual(check(f'占比 {points}%。', [str(points)])['unmatched_count'], 1)

    def test_hourly_recheck_does_not_replace_correct_count_with_total(self):
        # Same synthetic hourly fixture as the standard evaluation, derived independently.
        hours = [0, 1, 3, 4, 6, 7]
        counts = [110 + 23 * i for i in range(len(hours))]
        envelope = {'manifest': {'columns': ['count']}, 'rows': [{'count': n} for n in counts]}
        period_count, total = max(hours) + 1, sum(counts)
        body = f'总计来自 {period_count} 个补零后小时的数量之和。'
        result = check(body, envelope=envelope, repair_outputs=[f'1: {total}\n{period_count}'])
        self.assertEqual(result['unmatched_count'], 1)
        self.assertIn(f'{period_count}（未核对） 个', result['markdown'])
        self.assertNotIn(f'{total} 个', result['markdown'])

    def test_recheck_uses_only_the_matching_issue_id(self):
        groups, amount = 3 ** 3, 31 * 7
        body = f'共 {groups} 组，合计 {amount} 元。'
        swapped = check(body, repair_outputs=[f'1: {amount}\n2: {groups}'])
        self.assertEqual(swapped['unmatched_count'], 2)
        self.assertEqual(swapped['markdown'], check(body)['markdown'])
        one = check(body, repair_outputs=[f'2: {amount}\n{groups}'])
        self.assertEqual(one['unmatched_count'], 1)
        self.assertIn(f'共 {groups}（未核对） 组，合计 {amount} 元。', one['markdown'])
        self.assertEqual(check(body, repair_outputs=[f'2: {amount}\n1: {groups}'])['markdown'], body)

    def test_recheck_keeps_display_precision_unit_and_sign(self):
        body = '下降 3.00 个百分点，差额 −4.00 元。'
        verified = check(body, repair_outputs=['1: 3.004\n2: -4.001'])
        self.assertEqual(verified['markdown'], body)
        for output in ['1: 0.03004\n2: 4.001', '1: 3.005\n2: -4.005', '1: 3.004 pp\n2: -4.001 元']:
            self.assertEqual(check(body, repair_outputs=[output])['markdown'], check(body)['markdown'])

    def test_recheck_conflicting_and_missing_ids_leave_original_marks(self):
        body = '合计 87654.32 元。'
        missing = check(body)
        for outputs in [['87654.32'], ['1: 87654.32', '1: 87654.32'], ['1: text\n1: 87654.32'], ['33: 87654.32']]:
            self.assertEqual(check(body, repair_outputs=outputs)['markdown'], missing['markdown'])

    def test_recheck_prose_does_not_remove_chart_notice(self):
        body = '合计 87654.32 元。'
        result = check(body, repair_outputs=['1: 87654.32'], raster_chart=True)
        self.assertEqual(result['unmatched_count'], 0)
        self.assertEqual(result['markdown'], body + '\n\n图片数据未经程序核对。')

    def test_arithmetic_confirms_only_supported_local_calculations(self):
        cases = [
            ('上期金额 1240 元，本期金额 1550 元，增加 310 元，增长 25.0%。', ['1240','1550']),
            ('样本 291 件、总数 970 件，占比 30.0%。', ['291','970']),
            ('上期 0.32%，本期 0.35%，上升 0.03 个百分点。', ['0.32%','0.35%']),
            ('两个量为 750 笔与 300 笔，前者是后者的 2.5 倍。', ['750','300']),
            ('由 81.27 元降至 66.12 元，下降 15.15 元。', ['81.27','66.12']),
        ]
        for body, observed in cases:
            with self.subTest(body=body):
                self.assertEqual(check(body, observed)['markdown'], body)

    def test_arithmetic_keeps_wrong_digits_directions_unverified_and_cross_sentence_values_marked(self):
        cases = [
            ('上期 1240 元，本期 1550 元，增量 311 元。', ['1240','1550'], '311 元'),
            ('上期 1240 元，本期 1550 元，下降 310 元，下降 25.0%。', ['1240','1550'], '310 元'),
            ('上期 1240 元，本期 1550 元，差额 -310 元。', ['1240','1550'], '-310 元'),
            ('上期 -1240 元，本期 -930 元，下降 25.0%。', ['-1240','-930'], '25.0%'),
            ('上期 1240 元，本期 1550 元，增加 310 元。', ['1240'], '310 元'),
            ('上期 1240 元。本期 1550 元，增加 310 元。', ['1240','1550'], '310 元'),
            ('上期 1240 元，本期 1550 笔，差额 310 元。', ['1240','1550'], '310 元'),
            ('12:30 的结果为 780，差额为 768。', ['12','30','780'], '768'),
        ]
        for body, observed, marked in cases:
            with self.subTest(body=body):
                self.assertIn(marked+'（未核对）', check(body, observed)['markdown'])
        bad_direction = check(cases[1][0], cases[1][1])
        self.assertIn('25.0%（未核对）', bad_direction['markdown'])

    def test_arithmetic_accepts_previous_row_but_not_earlier_rows_or_index_fields(self):
        body = ('序号 | 金额 | 差额 | 环比\n--- | --- | --- | ---\n'
                '201 | 1440 元 | — | —\n202 | 1800 元 | 增加 360 元 | 增长 25.0%\n'
                '203 | 1900 元 | 增加 460 元 | 50.0%')
        result = check(body, ['201','202','203','1440','1800','1900'])
        self.assertIn('增加 360 元 | 增长 25.0%', result['markdown'])
        self.assertIn('增加 460 元（未核对）', result['markdown'])
        self.assertIn('50.0%（未核对）', result['markdown'])
        index = '序号 | 金额 | 差额\n--- | --- | ---\n201 | 1440 | 1239'
        self.assertIn('1239（未核对）', check(index, ['201','1440'])['markdown'])

    def test_arithmetic_does_not_chain_and_propagates_only_equal_displays(self):
        body = ('上期 1240 元，本期 1550 元，增加 310 元，另一个差额 930 元。'
                '再次说明差额为 310 元。其他金额 310 笔。另称减少 310 元。')
        result = check(body, ['1240','1550'])
        self.assertIn('增加 310 元，另一个差额 930 元（未核对）', result['markdown'])
        self.assertIn('再次说明差额为 310 元。', result['markdown'])
        self.assertIn('310（未核对） 笔', result['markdown'])
        self.assertIn('减少 310 元（未核对）', result['markdown'])
        precision = '上期 44.127 元，本期 56.468 元，差额 12.3 元。再次说明差额为 12.30 元。'
        result = check(precision, ['44.127','56.468'])
        self.assertIn('差额 12.3 元。', result['markdown'])
        self.assertIn('差额为 12.30 元（未核对）', result['markdown'])

    def test_arithmetic_caps_inputs_and_preserves_numbered_recheck(self):
        values = [1590 + 17 * i for i in range(15)]
        for limit, expected in [(14, 0), (15, 1)]:
            seen = values[:limit]
            body = '、'.join(f'{value} 元' for value in seen) + '，首两项相差 17 元。'
            self.assertEqual(check(body, list(map(str, seen)))['unmatched_count'], expected)
        body = '上期 1240 元，本期 1550 元，增加 310 元。另有 9999 元。'
        first = check(body, ['1240','1550'])
        self.assertEqual(first['unmatched_details'][0]['number'], '9999 元')
        self.assertEqual(check(body, ['1240','1550'], repair_outputs=['1: 9999'])['markdown'], body)

    def test_arithmetic_synthetic_digit_mutations_stay_below_one_percent(self):
        randomizer = random.Random(2 ** 11 + 31)
        leaks = attempts = 0
        for _ in range(425):
            older = randomizer.randrange(1800, 8500)
            delta = randomizer.randrange(130, 977)
            newer = older + delta
            other = randomizer.randrange(500, 1700)
            rate_before = Decimal(randomizer.randrange(110, 340)) / 100
            rate_after = rate_before + Decimal(randomizer.randrange(30, 82)) / 100
            cases = [
                (f'上期 {older} 元，本期 {newer} 元，另有 {other} 元，增加 ', str(delta), ' 元。',
                 [str(older), str(newer), str(other)]),
                (f'样本 {older} 笔，总数 {newer} 笔，另列 {other} 笔，占比 ',
                 f'{Decimal(older) / newer * 100:.2f}', '%。', [str(older), str(newer), str(other)]),
                (f'上期 {older} 元，本期 {newer} 元，另有 {other} 元，增长 ',
                 f'{Decimal(delta) / older * 100:.2f}', '%。', [str(older), str(newer), str(other)]),
                (f'上期 {rate_before}%，本期 {rate_after}%，上升 ', f'{rate_after-rate_before:.2f}',
                 ' 个百分点。', [f'{rate_before}%', f'{rate_after}%']),
                (f'两个量分别为 {newer} 笔和 {older} 笔，前者是后者的 ',
                 f'{Decimal(newer) / older:.3f}', ' 倍。', [str(newer), str(older)]),
            ]
            for before, value, after, observed in cases:
                position = randomizer.choice([i for i, char in enumerate(value) if char.isdigit()])
                replacement = str((int(value[position]) + randomizer.randrange(1, 10)) % 10)
                changed = value[:position] + replacement + value[position + 1:]
                attempts += 1
                leaks += check(before + changed + after, observed)['unmatched_count'] == 0
        self.assertLessEqual(leaks * 100, attempts, f'{leaks}/{attempts} synthetic mutations cleared')

    def test_number_marking_never_rewrites_urls_or_attachment_names(self):
        link = '[参考 87654.32](https://synthetic.invalid/report/76543.21?count=12345)'
        image = '![图 98765.43](chart 12345.67.png)'
        name = '附件名称 87654.32.xlsx'
        result = check(f'{link}\n{image}\n{name}\n正文 87654.32。',
                       resource_urls=['chart 12345.67.png', name])
        for protected in [link, image, name]:
            self.assertIn(protected, result['markdown'])
        self.assertEqual(result['unmatched_count'], 1)
        self.assertIn('正文 87654.32（未核对）。', result['markdown'])

    def test_integers_and_scientific_execution_output(self):
        result=check('合计 7000 笔。',['7e3'])
        self.assertEqual(result['status'],'verified')
        self.assertEqual(check('合计 7001 笔。',['7e3'])['unmatched_count'],1)

    def test_plain_counts_need_sources_but_display_ranks_do_not(self):
        groups, top, rank = 2 * 7, 2 ** 3, 2 * 3
        text = f'共 {groups} 组。Top {top} 如下。前 {rank} 项占比高。'
        result = check(text)
        self.assertEqual(result['unmatched_count'], 1)
        self.assertIn(f'共 {groups}（未核对） 组。', result['markdown'])
        self.assertIn(f'Top {top} 如下。前 {rank} 项占比高。', result['markdown'])
        for value in ['0', '99', '+99', '-99', '0008']:
            with self.subTest(value=value):
                self.assertEqual(check(f'项目 {value} 个。')['unmatched_count'], 1)
                self.assertEqual(check(f'项目 {value} 个。', [value])['unmatched_count'], 0)
                self.assertEqual(check(f'普通编号 {value}。')['unmatched_count'], 0)

    def test_counts_and_comparisons_use_rows_or_execution_output(self):
        values = [2, 5, 7, 4]
        rows = [{'value': value} for value in values]
        envelope = {'manifest': {'columns': ['value']}, 'rows': rows}
        # Counts/comparison values may directly quote a query aggregate column.
        working_days = len(values)
        exceeding_days = sum(value > 4 for value in values)
        maximum, minimum = max(values), min(values)
        for text, value in [(f'共 {working_days} 个工作日。', working_days),
                            (f'工作日数：{working_days}。', working_days),
                            (f'共 **{working_days}** 个工作日。', working_days),
                            (f'最高为 **{maximum}**。', maximum),
                            (f'{exceeding_days} 天反超。', exceeding_days),
                            (f'最高为 {maximum}。', maximum),
                            (f'最低：{minimum}。', minimum),
                            (f'超过 {exceeding_days} 次。', exceeding_days)]:
            with self.subTest(text=text):
                quoted = check(text, envelope=envelope)
                self.assertEqual(quoted['unmatched_count'], 0)
                self.assertEqual(quoted['checked_count'], 1)
                self.assertIn(text, quoted['markdown'])
                empty = {'manifest': {'columns': []}, 'rows': []}
                failed = check(text + '独立结论。', envelope=empty)
                self.assertEqual(failed['unmatched_count'], 1)
                self.assertIn('独立结论。', failed['markdown'])
                passed = check(text, [str(value)], envelope=empty)
                self.assertEqual(passed['unmatched_count'], 0)
                self.assertEqual(passed['checked_count'], 1)
                self.assertIn(text, passed['markdown'])
        self.assertEqual(check('源值 7.00。', envelope=envelope)['unmatched_count'], 0)

    def test_query_count_columns_do_not_need_a_second_print(self):
        count, total = 23 * 19, 3 * 7
        envelope = {'manifest': {'columns': ['count', 'total']},
                    'rows': [{'count': count, 'total': total}]}
        text = f'近6天主体数：{count} 家。共 {total} 行。'
        result = check(text, envelope=envelope)
        self.assertEqual(result['unmatched_count'], 0)
        self.assertEqual(result['checked_count'], 2)
        self.assertIn(text, result['markdown'])
        empty = {'manifest': {'columns': []}, 'rows': []}
        for count in [0, 3 * 3]:
            single = {'manifest': {'columns': ['count']}, 'rows': [{'count': count}]}
            self.assertEqual(check(f'共 {count} 行。', envelope=single)['unmatched_count'], 0)
            self.assertEqual(check(f'共 {count} 行。', envelope=empty)['unmatched_count'], int(count != 0))

    def test_returned_rows_and_text_groups_are_count_only_evidence(self):
        # Independent grid: six groups, each with six rows. Metrics stay disjoint from all counts.
        width = 2 * 3
        rows = [{'category': chr(65 + i // width), 'amount': 1000 + 11 * i} for i in range(width ** 2)]
        envelope = {'manifest': {'columns': [{'name': 'category', 'type': 'String'},
                                            {'name': 'amount', 'type': 'UInt64'}]}, 'rows': rows}
        for body in [f'共 {len(rows)} 条记录，分为 {width} 个分组。', f'共 {width} 个组。']:
            with self.subTest(body=body):
                self.assertEqual(check(body, envelope=envelope)['markdown'], body)
        small = {**envelope, 'rows': rows[:2]}
        self.assertEqual(check('展示 2 行结果。', envelope=small)['markdown'], '展示 2 行结果。')
        bad = f'共 {width} 行，分为 {len(rows)} 个分组，金额 {width}.00 元，占比 {len(rows)}%。'
        self.assertEqual(check(bad, envelope=envelope)['unmatched_count'], 4)
        self.assertEqual(check(f'删除 {len(rows)} 行。', envelope=envelope)['unmatched_count'], 1)
        partial = {**small, 'manifest': {**envelope['manifest'], 'truncated': True}}
        self.assertEqual(check('返回 2 行结果。', envelope=partial)['unmatched_count'], 0)
        self.assertEqual(check('共 2 条记录。', envelope=partial)['unmatched_count'], 1)

    def test_group_count_matches_the_named_dimension(self):
        rows = [{'area': chr(65 + i // 2), 'category': chr(65 + i % 2)} for i in range(6)]
        columns = [{'name': name, 'type': 'String'} for name in rows[0]]
        manifest = {'columns': columns, 'context': {'grouping_columns': ['sample.area', '`category`']}}
        envelope = {'manifest': manifest, 'rows': rows}
        self.assertEqual(check('按 area 看有 3 个分组。', envelope=envelope)['unmatched_count'], 0)
        self.assertEqual(check('按 category 看有 3 个分组。', envelope=envelope)['unmatched_count'], 1)
        self.assertEqual(check('共 3 个分组。', envelope=envelope)['unmatched_count'], 1)
        missing = {**envelope, 'rows': [*rows[:-1], {**rows[-1], 'category': None}]}
        self.assertEqual(check('按 category 看有 3 个分组。', envelope=missing)['unmatched_count'], 1)
        numeric_rows = [{'bucket': 97 + 6 * (i // 2)} for i in range(6)]
        numeric_manifest = {'columns': [{'name': 'bucket', 'type': 'UInt64'}],
                            'context': {'grouping_columns': ['sample.bucket']}}
        self.assertEqual(check('共 3 个分组。', envelope={'manifest': numeric_manifest, 'rows': numeric_rows})
                         ['unmatched_count'], 0)

    def test_row_count_keeps_numbered_recheck_indices_stable(self):
        body = f'返回 {len(ROWS)} 条记录，合计 87654.32 元。'
        first = check(body)
        self.assertEqual(first['unmatched_details'][0]['number'], '87654.32 元')
        self.assertEqual(len(first['unmatched_details']), 1)
        self.assertEqual(check(body, repair_outputs=['1: 87654.32'])['markdown'], body)

    def test_notice_only_reports_unmatched_values_and_unchecked_charts(self):
        result = check('已算值 4.00。错值 76543.21。', ['4'], raster_chart=True)
        self.assertEqual(result['checked_count'], 1)
        self.assertEqual(result['unmatched_count'], 1)
        self.assertEqual(result['markdown'].split('\n\n')[-1],
                         '有 1 个数字未能核对，已在正文标注。')
        self.assertNotIn('已核对', result['markdown'])
        self.assertNotIn('数字轻检查', result['markdown'])
        self.assertNotIn('部分数字未能核验', result['markdown'])
        good = check('已算值 4.00。', ['4'])
        self.assertEqual(good['markdown'], '已算值 4.00。')
        self.assertEqual(good['checked_count'], 1)
        self.assertNotIn('无法核对', good['markdown'])
        self.assertNotIn('除外', good['markdown'])
        chart = '```vega-lite\n{"data":{"values":[{"x":1,"y":2}]}}\n```'
        native = check('已算值 4.00。\n' + chart, ['4'])
        self.assertEqual(native['markdown'], '已算值 4.00。\n' + chart)
        self.assertIn(chart, native['markdown'])
        self.assertNotIn('已核对', check('独立结论。')['markdown'])

    def test_incomplete_result_notice_survives_without_positive_footer(self):
        for detail in [{'truncated': True}, {'truncation_uncertain': True},
                       {'user_limit_reached': True}, {'row_count': len(ROWS) + 1},
                       {'rows_before_limit_at_least': len(ROWS) + 1}]:
            with self.subTest(detail=detail):
                envelope = {**ENVELOPE, 'manifest': {**ENVELOPE['manifest'], **detail}}
                result = check('来源 2.14 元。', envelope=envelope)
                self.assertEqual(result['unmatched_count'], 0)
                self.assertEqual(result['status'], 'partial')
                self.assertEqual(result['markdown'], '来源 2.14 元。\n\n结果不完整或完整性未确认，仅基于已返回行。')
                self.assertNotIn('已核对', result['markdown'])

    def test_integer_boundary_and_explicit_formats_stay_checked(self):
        for text in ['100', '-100', '1001', '99.0', '0,008', '8元', '8万', '8亿', '8K', '8M', '8%', '8％', '8e0', '$8', '¥8', '￥ 8', '€8', '£8', '8 $']:
            with self.subTest(text=text):
                result = check(f'值 {text}。独立结论。')
                self.assertEqual(result['unmatched_count'], 1)
                self.assertIn('独立结论', result['markdown'])

    def test_not_a_self_declared_ledger_or_formula_language(self):
        result=check('未经执行的计算 53.21。独立结论。')
        self.assertEqual(result['unmatched_count'],1)
        self.assertIn('53.21（未核对）',result['markdown'])
        self.assertEqual(result['policy'],POLICY)

    def test_incomplete_capture_disclosed_no_source_values_in_audit(self):
        result=check('来源 2.14 元。',execution_incomplete=True)
        self.assertEqual(result['status'],'partial')
        self.assertNotIn('未能采集',result['markdown'])
        self.assertTrue(any(e['code']=='execution_evidence_incomplete' for e in result['errors']))
        self.assertEqual(set(result['source_audit']),{'kinds','count','hash'})
        self.assertNotIn('2.14',json.dumps(result['source_audit']))

    def test_whole_sentences_and_list_items_remain_after_marking(self):
        # Unsupported sentinel values come from independent digit patterns.
        wrong = '87654.32'
        for stop in '。！？；':
            with self.subTest(stop=stop):
                result = check(f'前半正常，错误 {wrong}、后半正常{stop}独立结论。')
                self.assertIn('前半正常', result['markdown'])
                self.assertIn('后半正常', result['markdown'])
                self.assertIn('独立结论。', result['markdown'])
        result = check(f'- 项目前句。错误 {wrong}。后句。\n  换行续句。\n- 独立项目。\n\n独立段落。')
        self.assertIn('项目前句', result['markdown'])
        self.assertIn('后句', result['markdown'])
        self.assertIn('换行续句', result['markdown'])
        self.assertIn('- 独立项目。', result['markdown'])
        self.assertIn('独立段落。', result['markdown'])
        for text in [f'**错误 {wrong}。保留结论**。', f'**保留结论。错误 {wrong}**。',
                     f'错误 {wrong}。保留结论，', f'错误 {wrong}。保留结论、']:
            with self.subTest(text=text):
                body = check(text)['markdown'].split('\n\n已核对')[0]
                self.assertEqual(body.count('**') % 2, 0)
                self.assertIn(f'{wrong}（未核对）', body)
                self.assertIn('保留结论', body)

    def test_bold_pairs_and_plain_vertical_bar_keep_independent_sentences(self):
        lazy = check('- 错误 87654.32元。\n无缩进同项续句。\n- 独立乙。')
        self.assertIn('同项续句', lazy['markdown'])
        self.assertIn('- 独立乙。', lazy['markdown'])
        result = check('**错误 87654.32元。保留甲**。\n\n**独立乙**。')
        self.assertIn('保留甲**。', result['markdown'])
        self.assertIn('**独立乙**。', result['markdown'])
        self.assertIn('87654.32元（未核对）', result['markdown'])
        result = check('保留甲 | 保留乙。错误 87654.32元。独立结论。')
        self.assertIn('保留甲 | 保留乙。', result['markdown'])
        self.assertIn('独立结论。', result['markdown'])
        self.assertIn('错误 87654.32元（未核对）', result['markdown'])

    def test_code_literal_stars_do_not_pair_with_bold_and_bold_comma_tail_is_cleaned(self):
        for code in ['`**`', '``**``', '```text\n**\n```', '~~~text\n**\n~~~']:
            with self.subTest(code=code):
                body = check(f'{code}\n\n**错误 87654.32元。保留甲**。\n\n**独立乙**。')['markdown']
                self.assertIn(code, body)
                self.assertIn('保留甲**。', body)
                self.assertIn('**独立乙**。', body)
        body = check('错误 87654.32元。**保留甲，**')['markdown']
        self.assertIn('**保留甲，**', body)

    def test_unmatched_types_count_occurrences_not_sentences_or_values(self):
        text = ('金额 87654.32元，费项 $76543.21。占比 64.32%。'
                '合计 5432笔；订单 6543单。比值 43.21。来源 2.14元。')
        result = check(text)
        self.assertEqual(result['unmatched_types'], dict(amount=2, percentage=1, count=2, other=1))
        self.assertEqual(sum(result['unmatched_types'].values()), result['unmatched_count'])
        self.assertEqual(check('独立结论。')['unmatched_types'], dict(amount=0, percentage=0, count=0, other=0))
        self.assertEqual(check('金额 123.45万。')['unmatched_types']['amount'], 1)
        self.assertEqual(check('金额 123.45万元。')['unmatched_types']['amount'], 1)

    def test_unchanged_fenced_code_and_prose_keep_trailing_commas(self):
        for fence in ['```', '~~~', '````', '~~~~']:
            for newline in ['\n', '\r\n']:
                with self.subTest(fence=fence, newline=newline):
                    code = newline.join([fence + 'python', 'x = [2,', '    4,', ']', '', '', '**', fence])
                    text = f'原样保留行，\n\n{code}\n\n错误 87654.32元。保留结论，'
                    result = check(text)
                    self.assertIn(code, result['markdown'])
                    self.assertIn('原样保留行，', result['markdown'])
                    self.assertIn('保留结论', result['markdown'])
                    self.assertIn('保留结论，', result['markdown'])
                    self.assertEqual(result['unmatched_count'], 1)
        for fence in ['```', '~~~']:
            code = f'{fence}text\n**\nx = [2,\n{fence + fence[0]}'
            self.assertIn(code, check(f'错误 87654.32元。\n\n{code}')['markdown'])
            unclosed = f'{fence}text\n**\nx = [2,'
            self.assertIn(unclosed, check(f'错误 87654.32元。\n\n{unclosed}')['markdown'])
        # Code formatting protection must not turn code into unchecked evidence.
        result = check('```text\n87654.32\n```')
        self.assertEqual(result['unmatched_count'], 1)
        self.assertIn('87654.32（未核对）', result['markdown'])

    def test_bare_money_scales_are_amount_unless_a_nonmoney_unit_follows(self):
        for scale in ['万', '亿']:
            for space in ['', ' ']:
                with self.subTest(scale=scale, space=space):
                    self.assertEqual(check(f'金额 123.45{scale}。')['unmatched_types']['amount'], 1)
                    for unit in ['笔', '单', '人', '户']:
                        result = check(f'数量 123.45{scale}{space}{unit}。')
                        self.assertEqual(result['unmatched_types']['amount'], 0)
                        self.assertEqual(result['unmatched_types']['count' if unit in ['笔', '单'] else 'other'], 1)
        self.assertEqual(check('数量 123.45K。')['unmatched_types']['other'], 1)

    def test_tables_keep_all_rows_even_when_most_values_do_not_match(self):
        def table(values, total='合计'):
            return '| 分组 | 数值 |\n| --- | --- |\n' + '\n'.join(f'| Synthetic {i} | {value} |' for i, value in enumerate(values)) + f'\n| **{total}** | 2.14 |'
        text = '表前结论。\n\n' + table(['2.14', '87654.32', '76543.21']) + '\n\n表后结论。'
        checked = check(text)
        self.assertIn('| 分组 |', checked['markdown'])
        self.assertIn('| Synthetic 1 | 87654.32（未核对） |', checked['markdown'])
        self.assertIn('| Synthetic 2 | 76543.21（未核对） |', checked['markdown'])
        self.assertIn('表前结论', checked['markdown'])
        self.assertIn('表后结论', checked['markdown'])
        self.assertEqual(checked['unmatched_count'], 2)
        # Exactly half is still a partial table; totals never dilute the ratio.
        for total in ['合计', '总计', 'Total', 'Grand Total']:
            kept = check(table(['2.14', '87654.32'], total))['markdown']
            self.assertIn('| 分组 |', kept)
            self.assertIn('| Synthetic 0 |', kept)
            self.assertIn('| Synthetic 1 | 87654.32（未核对） |', kept)
            self.assertNotIn('此表数字', kept)
        good = table(['2.14'])
        both = check(table(['87654.32']) + '\n\n' + good)['markdown']
        self.assertEqual(both.count('（未核对）'), 1)
        self.assertIn(good, both)

    def test_free_chart_protocol_preserved_without_parsing_configuration(self):
        chart='```vega-lite\n{"width":765,"data":{"values":[{"x":1,"y":2}]}}\n```'
        result=check('结论。\n'+chart)
        self.assertIn(chart,result['markdown'])
        self.assertEqual(result['markdown'].split('\n\n')[-1], '图表数据未经程序核对。')
        self.assertNotIn('已核对', result['markdown'])
        raster = check('结论。', raster_chart=True)
        self.assertEqual(raster['markdown'].split('\n\n')[-1], '图片数据未经程序核对。')
        self.assertNotIn('已核对', raster['markdown'])
        self.assertNotIn('同源', result['markdown'])
        self.assertNotIn('已验证', result['markdown'])


if __name__ == '__main__': unittest.main()
