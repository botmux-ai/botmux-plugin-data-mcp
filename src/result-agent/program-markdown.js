import { prepareMessageCharts } from './message-charts.js';

const CHART = /^ {0,3}(`{3,}|~{3,})[ \t]*(?:vega-lite|vegalite)[ \t]*\r?\n([\s\S]*?)\r?\n {0,3}\1[ \t]*$/gm;
const PROTOCOL = /\b(?:https?|s?ftp|ftps|wss?|ssh|webcal|magnet|intent|lark|feishu|mailto|tel|sms|data|javascript|file)[:：]|\b[a-z][a-z\d+.-]*[:：](?=\/)|\/\//giu;
const HOST = /(?:[\p{L}\p{N}-]+\.)+\p{L}{2,63}(?=\b|\s|\/|[:：？?#，。]|$)|\b(?:\d{1,3}\.){3}\d{1,3}\b/giu;
const NUMBERED_HEADING = /^\d+\.\p{Script=Han}+$/u;

export const programFilename = name => typeof name === 'string'
  && Buffer.byteLength(name) <= 180 && /^[\p{L}\p{N}][\p{L}\p{N} _-]*\.(?:xlsx|csv|png|pdf)$/u.test(name)
  && name === name.normalize('NFKC');

function inert(text) {
  return text.split('：').map(part => part.normalize('NFKC')).join('：').replace(/\p{Cf}/gu, '')
    .replace(/&(?:#[xX]?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, token => '〔和〕' + token.slice(1))
    .replace(/@/g, '〔at〕').replace(/</g, '‹').replace(/>/g, '›')
    .replace(/\[/g, '〔').replace(/\]/g, '〕')
    .replace(PROTOCOL, token => token.replace(/[:：]/g, '〔冒号〕').replace(/\//g, '／ '))
    .replace(HOST, (hostname, at, normalized) => NUMBERED_HEADING.test(hostname)
      && !/^(?:[/?#]|[:：]\d)/u.test(normalized.slice(at + hostname.length)) ? hostname : hostname.replace(/\./g, '〔点〕'));
}

function prose(text, links, images) {
  if (/^ {0,3}(?:`{3,}|~{3,})[ \t]*(?:vega-lite|vegalite)[ \t]*\r?$/m.test(text)) {
    throw new Error('analysis_program_output_invalid');
  }
  const result = [];
  const spans = /!?\[([^\]\n]*)\]\(([^()\r\n]*(?:\([^()\r\n]*\)[^()\r\n]*)*)\)|https?:\/\/[^\s<>\x22`\\)\]]+/giu;
  let position = 0;
  for (const match of text.matchAll(spans)) {
    result.push(inert(text.slice(position, match.index)));
    const target = match[2];
    if (target && match[0].startsWith('!') && images.has(target)) {
      const label = inert(match[1]).replace(/[\[\]\\]/g, '');
      result.push('![' + label + '](' + target + ')');
    } else if (target && links.has(target) && !match[0].startsWith('!')) {
      const label = inert(match[1]).replace(/[\[\]\\]/g, '');
      result.push('[' + label + '](' + target + ')');
    } else if (!target && links.has(match[0])) {
      result.push(match[0]);
    } else {
      result.push(inert(match[0]).replace(/[\[\]\\]/g, ''));
    }
    position = match.index + match[0].length;
  }
  result.push(inert(text.slice(position)));
  return result.join('');
}

function chartValues(value) {
  if (typeof value === 'string') return inert(value);
  if (Array.isArray(value)) return value.map(chartValues);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [inert(key), chartValues(child)]));
  }
  return value;
}

export function prepareProgramMarkdown(text, filenames, trustedUrls = []) {
  const links = new Set(trustedUrls.filter(url => {
    try {
      const value = new URL(url);
      return value.protocol === 'https:' && !value.username && !value.password && !/[\s()\[\]<>@`\\]/.test(url);
    } catch { return false; }
  }));
  const images = new Set(filenames.filter(name => name.endsWith('.png')));
  const parts = [];
  let offset = 0;
  for (const block of text.matchAll(CHART)) {
    parts.push(prose(text.slice(offset, block.index), links, images));
    let spec;
    try { spec = JSON.parse(block[2]); } catch { throw new Error('analysis_program_output_invalid'); }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec) || !Array.isArray(spec.data?.values)
      || Object.keys(spec.data).some(key => key !== 'values')) throw new Error('analysis_program_output_invalid');
    const { $schema, ...body } = spec;
    parts.push('```vega-lite\n' + JSON.stringify(chartValues(body)) + '\n```');
    offset = block.index + block[0].length;
  }
  parts.push(prose(text.slice(offset), links, images));
  const suffix = '\n\n由程序计算，未经模型复核。';
  const markdown = prepareMessageCharts(parts.join('').trim());
  if (!markdown || markdown.length + suffix.length > 50000) throw new Error('analysis_program_output_invalid');
  return markdown + suffix;
}
