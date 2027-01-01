/** DSH's user image -> pi-ai image projection, using verified durable attachments. */
import type { ChatImage, ChatMessage, LLMConfig } from '@/types/llm';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { loadImageData, validateImageBatch } from '../image-attachments';
import { LLMError } from './base';
export type ImageData = ReadonlyMap<string, ImageContent>;
export function modelInputModalities(config: LLMConfig): string[] | undefined {
  const declared = config.inputModalities ?? config.modelMetadata?.inputModalities ?? config.modelMetadata?.input;
  return Array.isArray(declared) && declared.every(value => typeof value === 'string') ? declared : undefined;
}
export function assertModelImageInput(config: LLMConfig, images: readonly ChatImage[] = []): void {
  if (!images.length) return;
  validateImageBatch(images);
  const modalities = modelInputModalities(config);
  // Native SDK models are checked against the authoritative catalog inside the Node host.
  if (modalities === undefined && config.protocol === 'pi-ai') return;
  if (!modalities?.includes('image')) throw new LLMError('当前模型未声明支持图片输入，请切换视觉模型，或在模型设置中核实并启用图片输入。', 400, { code: 'UNSUPPORTED_CONTENT' });
}
export async function prepareImageData(messages: ChatMessage[], config: LLMConfig, signal?: AbortSignal): Promise<ImageData> {
  const refs = messages.flatMap(message => {
    if (message.images?.length && message.role !== 'user') throw new LLMError('当前图片输入仅支持用户消息。', 400, { code: 'UNSUPPORTED_CONTENT' });
    return message.images ?? [];
  });
  assertModelImageInput(config, refs);
  const result = new Map<string, ImageContent>();
  for (const image of refs) { signal?.throwIfAborted(); if (!result.has(image.id)) result.set(image.id, await loadImageData(image)); }
  signal?.throwIfAborted(); return result;
}
export function userImageContent(message: ChatMessage, images?: ImageData): (TextContent | ImageContent)[] {
  const content: (TextContent | ImageContent)[] = message.content ? [{ type: 'text', text: message.content }] : [];
  for (const image of message.images ?? []) {
    content.push({ type: 'text', text: `图片 ${image.name}（${image.width}×${image.height}）` });
    const loaded = images?.get(image.id);
    if (images && !loaded) throw new Error('图片请求数据缺失。');
    // Empty bytes are only used by synchronous token estimates, never by provider requests.
    content.push(loaded ?? { type: 'image', data: '', mimeType: image.mimeType });
  }
  return content;
}
