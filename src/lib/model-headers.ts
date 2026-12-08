export interface RequestHeaderDraft { name: string; value: string }
const reserved = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'x-dsh-auth-token']);

export function parseRequestHeaders(rows: RequestHeaderDraft[]): Record<string, string> {
  const headers: [string, string][] = [];
  const names = new Set<string>();
  for (const row of rows) {
    const name = row.name.trim();
    if (!name && !row.value) continue;
    if (!name || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new Error('请求头名称只能包含英文字母、数字和 HTTP 标准符号。');
    const lower = name.toLowerCase();
    if (reserved.has(lower)) throw new Error(`不能自定义请求头 ${name}。`);
    if (names.has(lower)) throw new Error(`请求头 ${name} 重复，名称不区分大小写。`);
    if ([...row.value].some(c => (c.charCodeAt(0) < 32 && c !== String.fromCharCode(9)) || c.charCodeAt(0) === 127)) throw new Error(`请求头 ${name} 的值不能包含换行或控制字符。`);
    names.add(lower);
    headers.push([name, row.value]);
  }
  if (headers.length > 64 || new TextEncoder().encode(JSON.stringify(headers)).length > 65536) throw new Error('自定义请求头过多或过长。');
  return Object.fromEntries(headers);
}
