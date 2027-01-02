"""Independent arithmetic/date fixtures only; no model, database or delivery."""
import sys, os, json, tempfile, unittest, subprocess
from pathlib import Path
from decimal import Decimal
from datetime import datetime, timedelta
from contextlib import redirect_stdout
from io import StringIO
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src/result-agent/python'))
import dm_analysis as dm

class Toolkit(unittest.TestCase):
    def test_judge_rate_change_and_threshold(self):
        rows = [{'p':'A','group':'x','income':'0.396','volume':100},
                {'p':'A','group':'y','income':'0.792','volume':200},
                {'p':'B','group':'x','income':'0.397','volume':100},
                {'p':'B','group':'y','income':'0.794','volume':200}]
        with redirect_stdout(StringIO()) as stdout:
            result = dm.judge(rows, 'rate', period_col='p', group_by='group',
                              numerator='income', denominator='volume')
        pair = result['comparisons'][0]
        self.assertTrue(pair['flat'])
        self.assertEqual(pair['percentage_points'], Decimal('0.001'))
        self.assertEqual(pair['display']['percentage_points'], {'signed':'+0.001pp','unsigned':'0.001pp'})
        self.assertEqual(pair['display']['change_pct'], {'signed':'+0.25252525%','unsigned':'0.25252525%'})
        self.assertEqual(json.loads(stdout.getvalue())['comparisons'][0]['flat'], True)
        boundary = dm.judge([{'period':'A','amount':100},{'period':'B','amount':99}], 'amount', emit=False)
        pair = boundary['comparisons'][0]
        self.assertFalse(pair['flat'])
        self.assertIsNone(pair['percentage_points'])
        self.assertEqual(pair['display']['difference'], {'signed':'-1','unsigned':'1'})
        self.assertEqual(pair['display']['change_pct'], {'signed':'-1%','unsigned':'1%'})
        self.assertTrue(dm.judge([{'period':'A','a':100},{'period':'B','a':99}], 'a',
                                 flat_pct=2, emit=False)['comparisons'][0]['flat'])

    def test_judge_trailing_trend_and_missing_baseline(self):
        def series(values, **options):
            return dm.judge([{'period':p,'a':value} for p,value in enumerate(values)], 'a', emit=False, **options)
        self.assertEqual(series([100,90,70])['trend']['label'], '数据不足')
        self.assertEqual(series([100,90,70,60])['trend']['label'], '持续下降')
        self.assertEqual(series([100,90,70,60,60])['trend']['status'], 'not_sustained')
        self.assertEqual(series([100,90,None,60,55])['trend']['status'], 'insufficient_data')
        self.assertEqual(series([0,10])['comparisons'][0]['status'], 'zero_baseline')
        self.assertIsNone(series([0,10])['comparisons'][0]['change_pct'])
        self.assertEqual(series([1,2,3], sustained_changes=2)['trend']['label'], '持续上升')
        self.assertEqual(series([1,2,3], period_order=[2,1,0], sustained_changes=2)['trend']['label'], '持续下降')
        self.assertEqual(series([1,2,3], period_order=[0,2,2])['status'], 'insufficient_data')

    def test_judge_amount_decomposition_and_groups(self):
        def compare(old_q, old_a, new_q, new_a, **options):
            rows = [{'period':'A','amount':old_a,'units':old_q}, {'period':'B','amount':new_a,'units':new_q}]
            return dm.judge(rows, 'amount', volume_col='units', emit=False,
                            **options)['comparisons'][0]['volume_price']
        exact = compare(200, 1000, 189, 900)
        self.assertEqual((exact['volume_effect'], exact['price_effect']), (-55,-45))
        self.assertEqual(exact['display'], {'volume_effect':{'signed':'-55','unsigned':'55'},
                                            'price_effect':{'signed':'-45','unsigned':'45'}})
        self.assertEqual(exact['dominant'], 'volume')
        self.assertEqual(compare(200,1000,189,900,dominance_pct=56)['dominant'], 'balanced')
        self.assertEqual(compare(200,1000,195,900)['dominant'], 'price')
        reversed_effect = compare(200,1000,160,960)
        self.assertEqual((reversed_effect['volume_effect'], reversed_effect['price_effect']), (-200,160))
        self.assertEqual(reversed_effect['status'], 'opposite_directions')
        self.assertNotIn('volume_share_pct', reversed_effect)
        self.assertEqual(compare(0,0,10,30)['status'], 'insufficient_data')
        rows = [{'period':p,'group':g,'amount':a} for p,data in
                [('A', {'x':10,'y':8,'z':20}), ('B', {'x':5,'y':12,'z':15})]
                for g,a in data.items()]
        ranking = dm.judge(rows, 'amount', group_by='group', emit=False)['group_ranking']
        self.assertEqual([r['change_amount'] for r in ranking['changes']], [-5,-5,4])
        self.assertEqual([r['group']['group'] for r in ranking['largest_drag']], ['x','z'])
        self.assertEqual(ranking['largest_contribution'][0]['group'], {'group':'y'})
        partial = dm.judge(rows[:-1], 'amount', group_by='group', emit=False)['group_ranking']
        self.assertEqual(partial['status'], 'insufficient_data')
        self.assertEqual(partial['largest_drag'], [])
        self.assertEqual(partial['missing_groups'], [{'group':{'group':'z'},'missing_period':'B'}])
        self.assertIn('missing_group_as_zero=True', partial['missing_group_note'])
        zero = dm.judge(rows[:-1], 'amount', group_by='group', missing_group_as_zero=True,
                        emit=False)['group_ranking']
        self.assertEqual(zero['largest_drag'][0]['change_amount'], -20)
        self.assertEqual(zero['largest_drag'][0]['display']['change_amount'], {'signed':'-20','unsigned':'20'})
        self.assertEqual(zero['missing_groups'], partial['missing_groups'])
        appearing_rows = [*rows, {'period':'B','group':'new','amount':30}]
        appearing = dm.judge(appearing_rows, 'amount', group_by='group', emit=False)['group_ranking']
        self.assertEqual(appearing['missing_groups'], [{'group':{'group':'new'},'missing_period':'A'}])
        appearing = dm.judge(appearing_rows, 'amount', group_by='group', missing_group_as_zero=True,
                             emit=False)['group_ranking']
        self.assertEqual(appearing['largest_contribution'][0]['display']['change_amount'],
                         {'signed':'+30','unsigned':'30'})
        for row in rows:
            row['units'] = row['amount']
        group_price = dm.judge(rows, 'amount', group_by='group', volume_col='units',
                               emit=False)['group_ranking']['largest_drag'][0]['volume_price']
        self.assertEqual((group_price['volume_effect'],group_price['price_effect']), (-5,0))

    def test_judge_calendar_standard_and_optional_features(self):
        dates = [('A','2034-01-06',10,8),('A','2034-01-06',5,4),
                 ('A','2034-01-07',6,4),('A','2034-01-08',4,4),
                 ('B','2034-01-12',8,19),('B','2034-01-13',7,12)]
        rows = [{'period':p,'d':d,'amount':amount,'std':std} for p,d,amount,std in dates]
        result = dm.judge(rows, 'amount', date_col='d', standard_col='std', emit=False)
        basis = result['calendar']
        self.assertIn('不含节假日', basis['basis'])
        self.assertEqual([(r['weekdays'],r['weekend_days']) for r in basis['periods']], [(1,2),(2,0)])
        self.assertEqual([r['weekday_daily_average'] for r in basis['periods']], [15,Decimal('7.5')])
        pair = result['comparisons'][0]
        self.assertIn('warning', pair['calendar'])
        standard = pair['standard']
        self.assertEqual((standard['previous_state'],standard['current_state']), ('above','below'))
        self.assertTrue(standard['crossed'])
        self.assertEqual(standard['distance'], 'crossed')
        self.assertEqual(standard['label'], '由高于标准转为低于标准')
        self.assertEqual(standard['signed_gap_driver'], 'both')
        self.assertEqual(standard['display']['previous_gap'], {'signed':'+5','unsigned':'5'})
        self.assertEqual(standard['display']['current_gap'], {'signed':'-16','unsigned':'16'})
        self.assertEqual(standard['display']['signed_gap_change'], {'signed':'-21','unsigned':'21'})
        crossing = dm.judge([{'period':'A','actual':'.32','std':'.30'},
                             {'period':'B','actual':'.35','std':'.36'}], 'actual',
                            is_rate=True, rate_unit='percent', standard_col='std', emit=False)
        self.assertEqual(crossing['comparisons'][0]['standard']['distance'], 'crossed')
        self.assertEqual(crossing['comparisons'][0]['standard']['actual_change'], Decimal('.0003'))
        self.assertEqual(crossing['comparisons'][0]['percentage_points'], Decimal('.03'))
        self.assertEqual(crossing['comparisons'][0]['standard']['display']['current_gap'],
                         {'signed':'-0.01pp','unsigned':'0.01pp'})
        standard_only = dm.judge([{'period':'A','actual':12,'std':10},
                                  {'period':'B','actual':12,'std':11}], 'actual',
                                 standard_col='std', emit=False)['comparisons'][0]['standard']
        self.assertEqual(standard_only['distance_driver'], 'standard')
        self.assertFalse(standard_only['state_changed'])
        self.assertEqual(standard_only['distance'], 'narrower')
        self.assertEqual(standard_only['actual_distance_effect'] + standard_only['standard_distance_effect'],
                         standard_only['distance_change'])
        invalid = dm.judge(rows+[{'period':'B','d':'unknown','amount':7}], 'amount',
                           date_col='d', standard_col='std', emit=False)
        self.assertEqual(invalid['comparisons'][0]['status'], 'ok')
        self.assertEqual(invalid['calendar']['periods'][-1]['status'], 'insufficient_data')
        self.assertEqual(invalid['comparisons'][0]['standard']['status'], 'insufficient_data')

    def test_judge_explicit_rate_units_and_standard_amount(self):
        precomputed = [{'period':1,'rate':'.0032'},{'period':2,'rate':'.0035'}]
        for unit in (None, 'unknown'):
            result = dm.judge(precomputed, 'rate', is_rate=True, rate_unit=unit, emit=False)
            self.assertEqual(result['status'], 'insufficient_data')
            self.assertIn('rate_unit', result['hint'])
        fraction = dm.judge(precomputed, 'rate', is_rate=True, rate_unit='fraction', emit=False)
        self.assertEqual(fraction['comparisons'][0]['display']['percentage_points'],
                         {'signed':'+0.03pp','unsigned':'0.03pp'})

        # Distinct quantities expose an incorrect simple average or treating an amount as a rate.
        rows = [{'period':1,'actual':35,'standard':32,'volume':10000,'standard_rate':'.32'},
                {'period':1,'actual':73,'standard':72,'volume':20000,'standard_rate':'.36'},
                {'period':2,'actual':38,'standard':36,'volume':10000,'standard_rate':'.36'},
                {'period':2,'actual':82,'standard':88,'volume':20000,'standard_rate':'.44'}]
        params = {'numerator':'actual','denominator':'volume','emit':False}
        amount = dm.judge(rows, 'rate', standard_numerator='standard', **params)
        rate = dm.judge(rows, 'rate', standard_col='standard_rate', standard_rate_unit='percent', **params)
        invalid = dm.judge(rows, 'rate', standard_col='standard', **params)
        self.assertEqual(invalid['status'], 'insufficient_data')
        self.assertIn('standard_numerator', invalid['hint'])
        self.assertEqual(amount, rate)
        standard = amount['comparisons'][0]['standard']
        self.assertEqual((standard['previous_state'],standard['current_state']), ('above','below'))
        self.assertTrue(standard['crossed'])
        self.assertEqual(standard['display']['standard_change'], {'signed':'+0.066666667pp','unsigned':'0.066666667pp'})
        self.assertEqual(standard['display']['current_gap'], {'signed':'-0.013333333pp','unsigned':'0.013333333pp'})

    def test_judge_crossing_uses_the_signed_gap_even_if_absolute_distance_shrinks_or_stays_equal(self):
        for actual, new_gap, change in (('.34','-.02','-.04'), ('.35','-.01','-.03')):
            with self.subTest(actual=actual):
                rows = [{'period':1,'actual':'.32','std':'.30'}, {'period':2,'actual':actual,'std':'.36'}]
                standard = dm.judge(rows, 'actual', is_rate=True, rate_unit='percent', standard_col='std',
                                    emit=False)['comparisons'][0]['standard']
                self.assertEqual(standard['distance'], 'crossed')
                self.assertEqual(standard['label'], '由高于标准转为低于标准')
                self.assertEqual(standard['signed_gap_driver'], 'standard')
                self.assertEqual(standard['previous_gap'] * 100, Decimal('.02'))
                self.assertEqual(standard['current_gap'] * 100, Decimal(new_gap))
                self.assertEqual(standard['signed_gap_change'] * 100, Decimal(change))
                self.assertNotIn('distance_driver', standard)
                self.assertNotIn('distance_change', standard['display'])

        rows = [{'period':1,'actual':8,'std':10}, {'period':2,'actual':12,'std':11}]
        standard = dm.judge(rows, 'actual', standard_col='std', emit=False)['comparisons'][0]['standard']
        self.assertEqual(standard['label'], '由低于标准转为高于标准')
        self.assertEqual(standard['signed_gap_driver'], 'actual')
        self.assertEqual(standard['signed_gap_change'], 3)

    def test_judge_sorts_recognized_periods_and_discloses_fallback(self):
        for periods in [('2034-10-01','2034-10-02','2034-10-03','2034-10-04'),
                        ('2034-09','2034-10','2034-11','2034-12'), (2,9,10,11), ('2','9','10','11'),
                        ('2034-10-01T23:30:00','2034-10-02 00:00:00',
                         '2034-10-02T01:00:00','2034-10-03 00:00:00')]:
            with self.subTest(periods=periods):
                rows = [{'period':p,'a':index+1} for index,p in reversed(list(enumerate(periods)))]
                result = dm.judge(rows, 'a', emit=False)
                self.assertEqual([p['period'] for p in result['periods']], list(periods))
                self.assertEqual(result['trend']['label'], '持续上升')
                self.assertIn('升序', result['period_order_basis'])
        for left,right in [('B','A'), ('2034-02-30','2034-02-28'), ('02',2), (9,'A')]:
            result = dm.judge([{'period':left,'a':8},{'period':right,'a':4}], 'a', emit=False)
            self.assertEqual(result['period_order_basis'], '按出现顺序比较')
            self.assertEqual(result['comparisons'][0]['direction'], 'down')

    def test_judge_print_limits_precision_without_rounding_return_values(self):
        rows = [{'period':1,'income':2,'volume':7},{'period':2,'income':3,'volume':11}]
        with redirect_stdout(StringIO()) as stdout:
            result = dm.judge(rows, 'rate', numerator='income', denominator='volume')
        printed = json.loads(stdout.getvalue(), parse_float=Decimal)
        value = result['periods'][0]['value']
        self.assertGreater(len(value.as_tuple().digits), 8)
        self.assertEqual(printed['periods'][0]['value'], Decimal('.28571429'))
        self.assertEqual(result['comparisons'][0]['volume_price']['display']['volume_effect'],
                         {'signed':'+1.1429','unsigned':'1.1429'})
        with redirect_stdout(StringIO()) as stdout:
            tiny = dm.judge([{'period':1,'a':'1e-40'},{'period':2,'a':'2e-40'}], 'a')
        tiny_text = '0.' + '0' * 39 + '1'
        self.assertEqual(tiny['comparisons'][0]['display']['difference'],
                         {'signed':'+'+tiny_text,'unsigned':tiny_text})
        self.assertIn('"difference":'+tiny_text, stdout.getvalue())
        self.assertEqual(json.loads(stdout.getvalue(), parse_float=Decimal)['comparisons'][0]['difference'],
                         Decimal('1e-40'))

    def test_judge_large_amount_printing_preserves_integer_digits_and_cents(self):
        rows = [{'period':period,'amount':amount,'group':'a'} for period,amount in enumerate(
                ('123456789.01','1234567890.12','1236913568.96','1234567890.1199432'))]
        with redirect_stdout(StringIO()) as stdout:
            result = dm.judge(rows, 'amount', group_by='group')
        raw = stdout.getvalue()
        printed = json.loads(raw, parse_float=Decimal)
        self.assertIn('"value":1234567890.12', raw)
        self.assertIn('"difference":1111111101.11', raw)
        self.assertIn('"difference":2345678.84', raw)
        self.assertIn('"difference":-2345678.8401', raw)
        self.assertEqual([pair['display']['difference'] for pair in printed['comparisons']],
                         [{'signed':'+1111111101.11','unsigned':'1111111101.11'},
                          {'signed':'+2345678.84','unsigned':'2345678.84'},
                          {'signed':'-2345678.8401','unsigned':'2345678.8401'}])
        self.assertEqual(printed['group_ranking']['largest_drag'][0]['change_amount'], Decimal('-2345678.8401'))
        self.assertEqual(result['comparisons'][-1]['difference'], Decimal('-2345678.8400568'))
        self.assertNotRegex(raw, r'\d[eE][+-]?[0-9]')

    def test_hours_zero_fill_and_bounds(self):
        rows=[{'d':'2034-02-03T02:12:00+02:00','n':'1.25'}, {'d':'2034-02-03T02:38:00+02:00','n':'2.75'}, {'d':'2034-02-03T02:00:00Z','n':9}]
        out=dm.summarize(rows,['n'],date_col='d',period='hour',start='2034-02-03T00:00:00Z',end='2034-02-03T03:00:00Z',changes=True)['periods']
        self.assertEqual([r['totals']['n'] for r in out],[4,0,9,0])
        self.assertEqual(out[2]['comparison']['n'], {'difference':9,'change_pct':None,'status':'zero_baseline'})
        self.assertEqual(rows[0]['n'],'1.25')
        self.assertEqual(out[-1]['comparison']['n']['change_pct'], -100)
    def test_day_week_month_and_empty(self):
        rows=[{'d':'2034-01-01','n':2},{'d':'2034-01-03','n':6}]
        self.assertEqual([r['totals']['n'] for r in dm.summarize(rows,['n'],date_col='d',period='day')['periods']],[2,0,6])
        weeks=dm.summarize([{'d':'2034-01-02','n':5},{'d':'2034-01-17','n':8}],['n'],date_col='d',period='week')['periods']
        self.assertEqual([r['date'] for r in weeks],['2034-01-02','2034-01-09','2034-01-16'])
        self.assertEqual([r['totals']['n'] for r in weeks],[5,0,8])
        months=dm.summarize([{'d':'2033-12-31','n':7},{'d':'2034-02-02','n':11}],['n'],date_col='d',period='month')['periods']
        self.assertEqual([r['date'] for r in months],['2033-12-01','2034-01-01','2034-02-01'])
        self.assertEqual([r['totals']['n'] for r in months],[7,0,11])
        empty=dm.summarize([],['n'],date_col='d',period='day',start='2034-01-01',end='2034-01-02')['periods']
        self.assertEqual([r['totals']['n'] for r in empty],[0,0])
    def test_comparison_yoy_and_zero_baseline(self):
        self.assertEqual(dm.compare('18.75','12.50'),{'difference':Decimal('6.25'),'change_pct':Decimal('50'),'status':'ok'})
        self.assertEqual(dm.compare(0,12)['change_pct'],-100)
        self.assertEqual(dm.compare(3,0)['status'],'zero_baseline')
        self.assertIsNone(dm.compare(3,0)['change_pct'])
        out=dm.summarize([{'d':'2033-02-01','n':8},{'d':'2034-02-01','n':12}],['n'],date_col='d',period='month',year_over_year=True)['periods']
        self.assertEqual(out[-1]['year_over_year']['n'],{'difference':4,'change_pct':50,'status':'ok'})
        bounded=dm.summarize([{'d':'2033-02-01','n':8},{'d':'2034-02-01','n':12}],['n'],date_col='d',period='month',start='2034-02-01',end='2034-02-01',year_over_year=True)['periods']
        self.assertEqual(bounded[0]['year_over_year']['n']['change_pct'],50)
        leap=dm.summarize([{'d':'2036-02-29','n':3}],['n'],date_col='d',period='day',year_over_year=True)['periods']
        self.assertEqual(leap[0]['year_over_year']['n']['status'],'missing_baseline')
    def test_group_shares_and_stable_top_n(self):
        rows=[{'g':'C','n':4},{'g':'B','n':4},{'g':'A','n':4}]
        out=dm.summarize(rows,['n'],group_by='g',top_n=2,rank_by='n',shares=True)
        self.assertEqual([r['group'].get('g') for r in out['groups']],['A','B',None])
        self.assertEqual(out['totals']['n'],12)
        self.assertTrue(all(abs(r['shares_pct']['n']-Decimal('33.3333'))<Decimal('.00001') for r in out['groups']))
    def test_bad_measure_never_partial_and_bad_time_advisory(self):
        out=dm.summarize([{'d':'2034-01-01','n':3},{'d':'2034-01-02','n':'bad'}],['n'],date_col='d',period='day')
        self.assertEqual(out['totals'],{})
        self.assertTrue(all(r['totals']=={} for r in out['periods']))
        out=dm.summarize([{'d':'bad','n':3}],['n'],date_col='d',period='day')
        self.assertEqual(out['totals']['n'],3); self.assertEqual(out['periods'],[])
    def test_table_excel_and_native_share_the_same_rows(self):
        from openpyxl import load_workbook
        raw=[{'d':'2034-03-01','a':'2.15','b':5},{'d':'2034-03-03','a':'3.25','b':7}]
        summary=dm.summarize(raw,['a','b'],date_col='d',period='day')
        rows=[{'date':p['date'],**p['totals']} for p in summary['periods']]
        for mark in ['line','bar']:
            spec=dm.chart(rows,'date',['a','b'],kind=mark,format='vega-lite')['spec']
            self.assertEqual(len(spec['data']['values']),6)
            self.assertEqual([p['metric'] for p in spec['data']['values']],['a','b']*3)
            self.assertEqual([p['value'] for p in spec['data']['values']],[2.15,5,0,0,3.25,7])
            self.assertEqual(set(spec['encoding']['color']),{'field','type','title'})
            if mark == 'bar':
                self.assertEqual(spec['encoding']['xOffset'], {'field': 'metric'})
            else:
                self.assertNotIn('xOffset', spec['encoding'])
            single = dm.chart(rows, 'date', 'a', kind=mark, format='vega-lite')['spec']
            self.assertNotIn('xOffset', single['encoding'])
            with tempfile.TemporaryDirectory() as directory:
                file=Path(directory)/'synthetic.xlsx'; output=StringIO()
                with redirect_stdout(output): text=dm.render_reply(rows=rows,excel_path=file,chart_spec=spec)
                self.assertIn('| 2034-03-02 | 0 | 0 |',text)
                book=load_workbook(file,data_only=True); actual=list(book.active.values);book.close()
                self.assertEqual(len(actual),len(rows)+1)
                self.assertEqual(actual[0],('date','a','b'));self.assertEqual(actual[2],('2034-03-02',0,0))
                self.assertEqual(actual[3],('2034-03-03',3.25,7))
                decoded=json.loads(text.split('```vega-lite\n')[1].split('\n```')[0])
                self.assertEqual(decoded,spec)
                figure=dm.chart(rows,'date',['a','b'],kind=mark,format='vega-lite')
                with redirect_stdout(StringIO()): wrapped=dm.render_reply(rows=rows,chart_spec=figure)
                self.assertEqual(wrapped,text)
                self.assertIn('spec',figure)  # Rendering does not mutate the caller's chart result.
                self.assertEqual(output.getvalue(),text+'\n')
                self.assertEqual(dm.check(rows,totals=summary['totals'])['warnings'],[])
    def test_excel_import_uses_builtin_mime_types_and_restores_configuration(self):
        with tempfile.TemporaryDirectory() as directory:
            forbidden=Path(directory)/'synthetic-mime.types';forbidden.write_text('application/synthetic synthetic')
            output=Path(directory)/'synthetic.xlsx'
            # A fresh interpreter must hit the import inside render_reply first.
            code="""import sys,builtins,mimetypes
import dm_analysis as dm
forbidden,output=sys.argv[1:];mimetypes.knownfiles=[forbidden];calls=[]
original=builtins.open
def controlled(file,*args,**kwargs):
    if str(file)==forbidden:
        calls.append(str(file));raise PermissionError('synthetic MIME file is outside task')
    return original(file,*args,**kwargs)
builtins.open=controlled
text=dm.render_reply(rows=[{'n':7}],excel_path=output)
assert '| 7 |' in text and not calls
assert mimetypes.knownfiles==[forbidden]
from openpyxl import load_workbook
book=load_workbook(output,data_only=True);assert book.active['A2'].value==7;book.close()
"""
            run=subprocess.run([sys.executable,'-B','-c',code,str(forbidden),str(output)],env={**os.environ,'PYTHONPATH':str(Path(dm.__file__).parent)},capture_output=True,text=True,timeout=10)
            self.assertEqual(run.returncode,0,run.stderr)

    def test_extreme_last_bucket_and_excel_literal_text(self):
        out=dm.summarize([{'d':'9999-12-31','n':7}],['n'],date_col='d',period='day',start='9999-12-31',end='9999-12-31')['periods']
        self.assertEqual([r['totals']['n'] for r in out],[7])
        from openpyxl import load_workbook
        with tempfile.TemporaryDirectory() as directory:
            file=Path(directory)/'literal.xlsx'
            with redirect_stdout(StringIO()):dm.render_reply(rows=[{'=header':'=2+3','n':5}],excel_path=file)
            book=load_workbook(file,data_only=False)
            self.assertEqual(book.active['A1'].value,'=header');self.assertEqual(book.active['A1'].data_type,'s')
            self.assertEqual(book.active['A2'].value,'=2+3');self.assertEqual(book.active['A2'].data_type,'s');book.close()
            book=load_workbook(file,data_only=True);self.assertEqual(book.active['A2'].value,'=2+3');book.close()

    def test_exact_native_json_and_telemetry(self):
        value=Decimal('9007199254740993.123456789')
        scaled = Decimal('7.2500')
        whole = Decimal('11.000')
        figure = dm.chart([{'x': 'A', 'n': value}, {'x': 'B', 'n': scaled}, {'x': 'C', 'n': whole}],
                          'x', ['n'], format='vega-lite')
        plain = json.loads(json.dumps(figure['spec'], allow_nan=False))
        values = [p['value'] for p in plain['data']['values']]
        self.assertEqual([type(value) for value in values], [float, float, int])
        self.assertEqual(values, [float(value), float(scaled), int(whole)])
        native_json = figure['spec_json']
        decoded = json.loads(native_json, parse_float=Decimal)
        self.assertEqual([p['value'].as_tuple() for p in decoded['data']['values']],
                         [value.as_tuple(), scaled.as_tuple(), whole.as_tuple()])
        with redirect_stdout(StringIO()): text=dm.render_reply(chart_spec=figure)
        self.assertEqual(text.split('```vega-lite\n')[1].split('\n```')[0], native_json)
        self.assertIn(str(value),text)
        figure['spec']['title'] = 'Edited synthetic chart'
        figure['spec']['data']['values'][0]['value'] = 5
        with redirect_stdout(StringIO()): edited=dm.render_reply(chart_spec=figure)
        self.assertEqual(json.loads(edited.split('```vega-lite\n')[1].split('\n```')[0]), figure['spec'])
        from openpyxl import load_workbook
        with tempfile.TemporaryDirectory() as directory:
            file=Path(directory)/'exact.xlsx'
            with redirect_stdout(StringIO()): dm.render_reply(rows=[{'n':value}],excel_path=file)
            book=load_workbook(file,data_only=True); self.assertEqual(book.active['A2'].value,str(value)); book.close()
        with tempfile.TemporaryDirectory() as folder:
            file=Path(folder)/'events';file.touch();old=os.environ.get('DM_ANALYSIS_AUDIT_FILE');os.environ['DM_ANALYSIS_AUDIT_FILE']=str(file)
            try: dm.compare(6,4)
            finally:
                if old is None:os.environ.pop('DM_ANALYSIS_AUDIT_FILE')
                else:os.environ['DM_ANALYSIS_AUDIT_FILE']=old
            self.assertEqual(json.loads(file.read_text()),{'use':'compare'})

    def test_task_startup_preserves_runtime_sitecustomize(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            untrusted, runtime, packages = (root / name for name in ('untrusted', 'runtime', 'packages'))
            for entry in (untrusted, runtime, packages):
                entry.mkdir()
            (untrusted / 'sitecustomize.py').write_text('raise AssertionError("must not load task hook")\n')
            (runtime / 'sitecustomize.py').write_text(
                'import mimetypes, sys, site\nfrom pathlib import Path\n'
                'assert not mimetypes.knownfiles\n'
                'assert sys.modules[__name__].__file__ == __file__\n'
                'site.addsitedir(str(Path(__file__).resolve().parent.parent / "packages"))\n'
            )
            (packages / 'synthetic_runtime_package.py').write_text('value = 29\n')
            helper = str(Path(dm.__file__).parent)
            code = """import mimetypes, site, sys, sysconfig
helper, untrusted, runtime = sys.argv[1:]
sys.path[:0] = [helper, untrusted, runtime]
sysconfig.get_path = lambda name: runtime
site.getsitepackages = lambda: []
import sitecustomize
import synthetic_runtime_package
assert synthetic_runtime_package.value == 29
assert not mimetypes.knownfiles
assert mimetypes.guess_type('sample.png')[0] == 'image/png'
"""
            run = subprocess.run([sys.executable, '-B', '-I', '-S', '-c', code, helper, str(untrusted), str(runtime)],
                                 capture_output=True, text=True, timeout=10)
            self.assertEqual(run.returncode, 0, run.stderr)

if __name__=='__main__':unittest.main()
