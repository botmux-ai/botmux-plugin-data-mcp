import { standardCases } from './cases.mjs';
import { multiChartCases } from './multi-chart-cases.mjs';
import { judgementCases } from './judgement-cases.mjs';
export function casesForSuite(suite='baseline'){
 if(suite==='baseline')return standardCases();
 if(suite==='multi-chart')return multiChartCases();
 if(suite==='judgement')return judgementCases();
 throw Error('evaluation_suite_invalid');
}
