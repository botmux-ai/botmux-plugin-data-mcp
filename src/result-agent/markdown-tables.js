const alignmentCell = /^:?-+:?$/u;

function tableCells(line) {
  const text = line.trim();
  const cells = [''];
  let escaped = false;
  for (const char of text) {
    if (char === '|' && !escaped) cells.push('');
    else cells[cells.length - 1] += char;
    escaped = char === '\\' && !escaped;
  }
  if (text.startsWith('|')) cells.shift();
  if (cells.length && cells[cells.length - 1] === '') cells.pop();
  return cells;
}

function repairTableDivider(header, divider) {
  if (!header?.includes('|') || !divider.includes('|') || /^ {4}|^\t/u.test(header)
    || /^ {4}|^\t/u.test(divider)) return undefined;
  const width = tableCells(header).length;
  const cells = tableCells(divider);
  if (!width || !cells.length || !cells.every(cell => alignmentCell.test(cell.trim()))) return undefined;
  if (cells.length === width) return divider;
  const alignment = Array.from({ length: width }, (_, i) => cells[i]?.trim() || '---');
  const trimmed = divider.trim();
  const leadingPipe = trimmed.startsWith('|') ? '| ' : '';
  const trailingPipe = trimmed.endsWith('|') ? ' |' : '';
  return divider.match(/^ */u)[0] + leadingPipe + alignment.join(' | ') + trailingPipe;
}

// Keep Markdown structure intact while normalizing the table separator and note boundaries.
export function separateTableNotes(markdown) {
  const result = [];
  let fence = null, previousTable = false, previousEnding = '\n', previousContent;
  for (const line of markdown.split(/(?<=\n)/u)) {
    const content = line.replace(/\r?\n$/u, '');
    if (fence) {
      result.push(line);
      if (fence.test(content)) fence = null;
      previousTable = false;
      previousContent = undefined;
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})/u.exec(content);
    if (opening) fence = new RegExp(`^ {0,3}${opening[1][0]}{${opening[1].length},}[ \\t]*$`, 'u');
    const divider = fence ? undefined : repairTableDivider(previousContent, content);
    if (previousTable && content.trim() && divider === undefined && !content.startsWith('|')) result.push(previousEnding);
    result.push((divider ?? content) + line.slice(content.length));
    // An optional leading pipe on the divider does not set the style of its rows.
    if (divider === undefined) previousTable = !fence && content.startsWith('|');
    previousContent = !fence && divider === undefined && content.includes('|')
      && !tableCells(content).every(cell => alignmentCell.test(cell.trim())) ? content : undefined;
    previousEnding = line.endsWith('\r\n') ? '\r\n' : '\n';
  }
  return result.join('');
}
