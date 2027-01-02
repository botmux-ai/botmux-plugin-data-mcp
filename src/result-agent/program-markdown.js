import { prepareMessageCharts } from './message-charts.js';
import { deactivateUntrustedUrls, truncateReply } from './reply-tolerance.js';

const CHART = /^ {0,3}(`{3,}|~{3,})[ \t]*(?:vega-lite|vegalite)[ \t]*\r?\n([\s\S]*?)\r?\n {0,3}\1[ \t]*$/gm;
const LINK = /(!?)\[([^\]\n]*)\]\(([^()\r\n]*(?:\([^()\r\n]*\)[^()\r\n]*)*)\)/gu;
// Presentation tags may carry a color, but never a resource or action target.
const TAG = /<\/?[a-z][^<>]*>|<!--[^]*?-->/giu;
const PRESENTATION_TAG = /^<(?:\/?(?:br|b|i|u|s)|\/(?:font|text_tag)|(?:font|text_tag)\s+color=(?:'[a-z0-9#_-]+'|"[a-z0-9#_-]+"))\s*\/?\s*>$/iu;
const EXPLICIT_URL = /[hｈ][tｔ][tｔ][pｐ][sｓ]?[：:][／/][／/][^\s<>\x22\x60\\\])}]+|(?<![\p{L}\p{N}._@])www\.|(?<![:/])\/\/(?=[a-z0-9])|\b(?:ftp|ftps|lark|feishu|mailto|tel|sms|data|javascript|file):(?=\/|[^\s])/giu;
const SOURCE_URL = /https:\/\/[^\s<>\x22'`\\()[\]{}]+/gu;

const chartNotice = '图表未能生成，请以文字和表格为准。';

export const programFilename = name => typeof name === 'string'
  && Buffer.byteLength(name) <= 180 && /^[\p{L}\p{N}][\p{L}\p{N} _-]*\.(?:xlsx|csv|png|pdf)$/u.test(name)
  && name === name.normalize('NFKC');

// A link written out in the program cannot carry query results. Links built at
// run time can, so they are shown but never clickable.
export function programSourceUrls(sources) {
  const urls = new Set();
  for (const source of sources) {
    for (const [url] of source.matchAll(SOURCE_URL)) {
      try { const value = new URL(url); if (!value.username && !value.password) urls.add(value.href); } catch { /* Not a link. */ }
    }
  }
  return [...urls];
}

// Only active content changes. Digits, punctuation and names must arrive
// exactly as computed: Unicode normalization would turn 10² into 102.
function prose(text, trusted, images) {
  if (/^ {0,3}(?:`{3,}|~{3,})[ \t]*(?:vega-lite|vegalite)[ \t]*\r?$/m.test(text)) {
    throw new Error('protected_program_invalid_output');
  }
  const linked = text.replace(LINK, (match, image, label, target) => {
    if (image) return images.has(target) ? match : label;
    try { if (trusted.has(new URL(target).href)) return match; } catch { /* Not a link. */ }
    return label;
  });
  return linked.replace(EXPLICIT_URL, value => {
    if (/^[hｈ][tｔ]/iu.test(value)) return deactivateUntrustedUrls(value, [...trusted]);
    return value.replace('.', '[.]').replace(':', '[:]').replace(/^\/\//u, '／／');
  })
    .replace(TAG, tag => PRESENTATION_TAG.test(tag) ? tag : '‹' + tag.slice(1));
}

function inertChart(value, key) {
  if (typeof value === 'string') return key === '$schema' || !/:\/\/|^\/\//u.test(value.normalize('NFKC'));
  if (!value || typeof value !== 'object') return true;
  return Object.entries(value).every(([name, child]) => !['url', 'href'].includes(name) && inertChart(child, name));
}

function safeChart(source) {
  let spec;
  try { spec = JSON.parse(source); } catch { return false; }
  return !!spec && typeof spec === 'object' && !Array.isArray(spec) && Array.isArray(spec.data?.values)
    && Object.keys(spec.data).every(key => key === 'values') && inertChart(spec);
}

export function prepareProgramMarkdown(text, filenames, trustedUrls = []) {
  const trusted = new Set(trustedUrls);
  const images = new Set(filenames.filter(name => name.endsWith('.png')));
  const parts = [];
  let offset = 0;
  for (const block of text.matchAll(CHART)) {
    parts.push(prose(text.slice(offset, block.index), trusted, images));
    // One unusable chart must not withhold the rest of a finished report.
    parts.push(safeChart(block[2]) ? '```vega-lite\n' + block[2] + '\n```' : chartNotice);
    offset = block.index + block[0].length;
  }
  parts.push(prose(text.slice(offset), trusted, images));
  const markdown = truncateReply(prepareMessageCharts(parts.join('').trim()));
  if (!markdown) throw new Error('protected_program_invalid_output');
  return markdown;
}
