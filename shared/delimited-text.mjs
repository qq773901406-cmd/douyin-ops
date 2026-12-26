// CSV / tab-separated spreadsheet ranges. Physical line numbers survive blank
// lines and line breaks inside quoted cells. Never evaluate a pasted formula.
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

export function parseDelimited(text, {
  maxRows = 1000, maxColumns = 128, noun = '', excelIds = false, inchMarks = false
} = {}) {
  if (typeof text !== 'string' || /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffd]/.test(text)) {
    fail('文件含无效字符，请导出 CSV 或 TSV 纯文本。');
  }
  const data = text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  const first = data.match(/^[^\n]*\S[^\n]*$/m)?.[0] || '';
  const delimiter = first.includes('\t') ? '\t' : ',';
  const records = [];
  let fields = [], cell = '', inside = false, closed = false, line = 1, start = 1;
  for (let i = 0; i <= data.length; i++) {
    const c = data[i] ?? '\n';
    if (inside) {
      if (c === '"' && data[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') { inside = false; closed = true; }
      else { if (c === '\n') line++; cell += c; }
    } else if (c === delimiter || c === '\n') {
      if (!closed && cell.includes('"') && !(excelIds && /^="\d+"$/.test(cell.trim())) &&
          !(inchMarks && delimiter === '\t' && !/(?:^|[^\d])"/.test(cell))) {
        fail('第 ' + start + ' 行引号格式有误。');
      }
      fields.push(cell.trim());
      if (fields.length > maxColumns) fail('最多支持 ' + maxColumns + ' 列。', 413);
      cell = '';
      closed = false;
      if (c === '\n') {
        if (fields.length > 1 || fields[0]) records.push({ line: start, fields });
        if (records.length > maxRows + 1) fail('每批最多导入 ' + maxRows + ' 行。', 413);
        fields = [];
        start = ++line;
      }
    } else if (closed) {
      if (c !== ' ') fail('第 ' + start + ' 行引号后存在多余字符。');
    } else if (c === '"' && !cell) {
      inside = true;
    } else cell += c;
  }
  if (inside) fail('第 ' + start + ' 行引号未闭合。');
  if (records.length < 2) fail('请提供表头和至少一行' + noun + '数据。');
  return { header: records[0].fields, records: records.slice(1), delimiter };
}
