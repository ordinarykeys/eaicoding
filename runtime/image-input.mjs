// Image blocks and capability checks follow DeepSeek Harness llm-pi-ai/context.ts (MIT).
// Copyright (c) 2026 DeepSeek; see third_party/model-runtime/DSH-LICENSE.
import { LLMError } from './llm-errors.mjs';
export const IMAGE_LIMITS = Object.freeze({ sourceBytes: 50 * 1024 * 1024, sourcePixels: 64 * 1024 * 1024, maxPixels: 2048 * 2048, maxDimension: 8192, imageBytes: 4 * 1024 * 1024, requestBytes: 16 * 1024 * 1024, count: 20 });
export function imageMime(bytes) {
  if (bytes.length >= 24 && [137,80,78,71,13,10,26,10].every((value, i) => bytes[i] === value)) return 'image/png';
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  const ascii = (start, end) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes.length >= 10 && ['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return 'image/gif';
  if (bytes.length >= 16 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  throw new LLMError('图片格式无效，请选择 PNG、JPEG、WebP 或 GIF 图片。', 400, { code: 'UNSUPPORTED_CONTENT' });
}

/** Probe encoded raster dimensions before the browser allocates a decoded bitmap. */
export function imageDimensions(bytes) {
  const mime = imageMime(bytes), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const checked = (width, height) => { if (!width || !height) throw new LLMError('图片尺寸无效。', 400); return { width, height }; };
  if (mime === 'image/png') return checked(view.getUint32(16), view.getUint32(20));
  if (mime === 'image/gif') return checked(view.getUint16(6, true), view.getUint16(8, true));
  if (mime === 'image/jpeg') {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset++] !== 255) break;
      while (bytes[offset] === 255) offset++;
      const marker = bytes[offset++];
      if (marker === 217 || marker === 218) break;
      if (marker === 216 || marker >= 208 && marker <= 215 || marker === 1) continue;
      if (offset + 2 > bytes.length) break;
      const length = view.getUint16(offset);
      if (length < 2 || offset + length > bytes.length) break;
      if ([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker) && length >= 7) return checked(view.getUint16(offset + 5), view.getUint16(offset + 3));
      offset += length;
    }
  }
  if (mime === 'image/webp') {
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const tag = String.fromCharCode(...bytes.subarray(offset, offset + 4)), length = view.getUint32(offset + 4, true), start = offset + 8;
      if (start + length > bytes.length) break;
      if (tag === 'VP8X' && length >= 10) return checked(1 + bytes[start+4] + (bytes[start+5] << 8) + (bytes[start+6] << 16), 1 + bytes[start+7] + (bytes[start+8] << 8) + (bytes[start+9] << 16));
      if (tag === 'VP8L' && length >= 5 && bytes[start] === 47) return checked(1 + ((bytes[start+1] | bytes[start+2] << 8) & 16383), 1 + ((bytes[start+2] >> 6 | bytes[start+3] << 2 | bytes[start+4] << 10) & 16383));
      if (tag === 'VP8 ' && length >= 10 && bytes[start+3] === 157 && bytes[start+4] === 1 && bytes[start+5] === 42) return checked(view.getUint16(start+6, true) & 16383, view.getUint16(start+8, true) & 16383);
      offset = start + length + (length & 1);
    }
  }
  throw new LLMError('图片文件不完整或不支持此编码，请重新保存为 PNG、JPEG 或 WebP。', 400);
}
export function decodeImageData(data, mimeType) {
  if (typeof data !== 'string' || !data.length || data.length % 4 !== 0 || data.length > Math.ceil(IMAGE_LIMITS.imageBytes / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new LLMError('图片数据无效或超过 4 MiB，请重新添加图片。', 400);
  const binary = atob(data);
  if (btoa(binary) !== data) throw new LLMError('图片 Base64 编码无效，请重新添加图片。', 400);
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  if (imageMime(bytes) !== mimeType) throw new LLMError('图片类型与实际内容不一致，请重新添加图片。', 400);
  return bytes;
}
/** Native requests validate the model's actual input capabilities before any provider call. */
export function assertPiImageInput(context, modalities) {
  let count = 0, bytes = 0;
  for (const message of context.messages ?? []) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== 'image') continue;
      if (message.role !== 'user') throw new LLMError('当前图片输入仅支持用户消息。', 400, { code: 'UNSUPPORTED_CONTENT' });
      if (!modalities?.includes('image')) throw new LLMError('当前模型不支持图片输入，请切换到支持视觉的模型。', 400, { code: 'UNSUPPORTED_CONTENT' });
      const decoded = decodeImageData(part.data, part.mimeType), dimensions = imageDimensions(decoded);
      if (dimensions.width * dimensions.height > IMAGE_LIMITS.maxPixels || Math.max(dimensions.width, dimensions.height) > IMAGE_LIMITS.maxDimension) throw new LLMError('请求图片尺寸超过支持范围，请重新添加图片。', 400);
      count++; bytes += decoded.byteLength;
      if (count > IMAGE_LIMITS.count || bytes > IMAGE_LIMITS.requestBytes) throw new LLMError('本次请求图片过多或总大小超过 16 MiB，请减少附件或压缩历史后重试。', 400);
    }
  }
}
