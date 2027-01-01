/** Copied from DSH ui-chat/src/client/reasoning-text.ts, MIT, Copyright (c) 2026 DeepSeek.
 * Upstream da0d9842537f4ce472691d53ad9467eaa5a0b0a8. */
export function reasoningText(text: string): string {
  if (text[0] !== '<') return text;
  const opening = '<signature>';
  if (opening.startsWith(text)) return '';
  if (!text.startsWith(opening)) return text;
  const closing = '</signature>';
  const end = text.indexOf(closing, opening.length);
  if (end === -1) return '';
  let start = end + closing.length;
  while (start < text.length) {
    if (text[start] === '\n') start++;
    else if (text[start] === '\r' && text[start + 1] === '\n') start += 2;
    else break;
  }
  return text.slice(start);
}