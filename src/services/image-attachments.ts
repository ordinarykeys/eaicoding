/** Content-addressed normalized image storage, following DSH attachment-local (MIT). */
import { get, set } from 'idb-keyval';
import { readFile, stat } from '@tauri-apps/plugin-fs';
import type { ChatImage } from '@/types/llm';
import { IMAGE_LIMITS, decodeImageData, imageMime } from '../../runtime/image-input.mjs';
import { imageDimensions } from '../../runtime/image-input.mjs';
import type { ImageContent } from '@earendil-works/pi-ai';
const PREFIX = 'eaicoding-image:v1:';
const HASH = /^[a-f0-9]{64}$/;
const digest = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice().buffer))).map(value => value.toString(16).padStart(2, '0')).join('');
const encode = (bytes: Uint8Array) => { let binary = ''; for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384)); return btoa(binary); };
export const isImagePath = (path: string) => /[.](?:png|jpe?g|webp|gif)$/i.test(path);
export function validateImageBatch(images: readonly ChatImage[]): void {
  for (const image of images) assertReference(image);
  if (images.length > IMAGE_LIMITS.count || images.reduce((sum, image) => sum + image.bytes, 0) > IMAGE_LIMITS.requestBytes) throw new Error('每条消息最多 20 张图片，总大小不能超过 16 MiB。');
}
function assertReference(image: ChatImage): void {
  if (!image || !HASH.test(image.sha256) || image.id !== PREFIX + image.sha256 || !Number.isSafeInteger(image.bytes) || image.bytes <= 0 || image.bytes > IMAGE_LIMITS.imageBytes || !Number.isSafeInteger(image.width) || !Number.isSafeInteger(image.height) || image.width < 1 || image.height < 1 || image.width * image.height > IMAGE_LIMITS.maxPixels || Math.max(image.width, image.height) > IMAGE_LIMITS.maxDimension) throw new Error('图片引用无效，请重新添加图片。');
}
/** Commit normalized bytes before publishing their reference in a chat message. */
export async function saveNormalizedImage(input: { bytes: Uint8Array; width: number; height: number; name: string }): Promise<ChatImage> {
  const mimeType = imageMime(input.bytes);
  const dimensions = imageDimensions(input.bytes);
  if (dimensions.width !== input.width || dimensions.height !== input.height) throw new Error('图片编码尺寸与元数据不一致。');
  const sha256 = await digest(input.bytes);
  const ref: ChatImage = { id: PREFIX + sha256, name: input.name || '图片', mimeType, bytes: input.bytes.byteLength, sha256, width: input.width, height: input.height };
  assertReference(ref);
  const data = encode(input.bytes);
  await set(ref.id, { version: 1, ...ref, data });
  return ref;
}
export async function loadImageData(ref: ChatImage): Promise<ImageContent> {
  assertReference(ref);
  const saved = await get<{ version: number; data: string } & ChatImage>(ref.id);
  if (!saved || saved.version !== 1 || saved.sha256 !== ref.sha256 || saved.mimeType !== ref.mimeType || saved.bytes !== ref.bytes || saved.width !== ref.width || saved.height !== ref.height) throw new Error('图片附件缺失或已损坏，请重新添加图片。');
  const bytes = decodeImageData(saved.data, ref.mimeType);
  if (bytes.byteLength !== ref.bytes || await digest(bytes) !== ref.sha256) throw new Error('图片内容校验失败，请重新添加图片。');
  return { type: 'image', mimeType: ref.mimeType, data: saved.data };
}
async function normalizeImage(bytes: Uint8Array, name: string): Promise<ChatImage> {
  if (!bytes.length || bytes.length > IMAGE_LIMITS.sourceBytes) throw new Error('原始图片不能超过 50 MiB。');
  const mimeType = imageMime(bytes);
  const dimensions = imageDimensions(bytes);
  if (dimensions.width * dimensions.height > IMAGE_LIMITS.sourcePixels || Math.max(dimensions.width, dimensions.height) > 65535) throw new Error('图片尺寸超过支持范围，请先缩小图片。');
  const bitmap = await createImageBitmap(new Blob([bytes.slice().buffer], { type: mimeType }));
  try {
    if (!bitmap.width || !bitmap.height || bitmap.width * bitmap.height > IMAGE_LIMITS.sourcePixels || Math.max(bitmap.width, bitmap.height) > 65535) throw new Error('图片尺寸超过支持范围，请先缩小图片。');
    let scale = Math.min(1, Math.sqrt(IMAGE_LIMITS.maxPixels / (bitmap.width * bitmap.height)), IMAGE_LIMITS.maxDimension / Math.max(bitmap.width, bitmap.height));
    for (let pass = 0; pass < 6; pass++, scale *= 0.75) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(bitmap.width * scale)); canvas.height = Math.max(1, Math.floor(bitmap.height * scale));
      const context = canvas.getContext('2d'); if (!context) throw new Error('无法处理图片，请重试。');
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = (type: string, quality?: number) => new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('图片编码失败。')), type, quality));
      for (const [type, quality] of [['image/png', undefined], ['image/webp', 0.9], ['image/webp', 0.75]] as const) {
        const encoded = await blob(type, quality);
        if (encoded.size <= IMAGE_LIMITS.imageBytes) return saveNormalizedImage({ bytes: new Uint8Array(await encoded.arrayBuffer()), width: canvas.width, height: canvas.height, name });
      }
      canvas.width = canvas.height = 0;
    }
    throw new Error('图片无法压缩到 4 MiB，请先缩小图片后重新添加。');
  } finally { bitmap.close(); }
}
// Admission is serialized so large clipboard batches do not decode concurrently.
let admission: Promise<unknown> = Promise.resolve();
function admit(work: () => Promise<ChatImage>): Promise<ChatImage> { const result = admission.then(work); admission = result.catch(() => {}); return result; }
export function importImageFile(file: File): Promise<ChatImage> {
  return admit(async () => { if (file.size > IMAGE_LIMITS.sourceBytes) throw new Error('原始图片不能超过 50 MiB。'); return normalizeImage(new Uint8Array(await file.arrayBuffer()), file.name); });
}
export function importImagePath(path: string): Promise<ChatImage> {
  return admit(async () => {
    const metadata = await stat(path); if (!metadata.isFile || metadata.size > IMAGE_LIMITS.sourceBytes) throw new Error('请选择不超过 50 MiB 的图片文件。');
    return normalizeImage(await readFile(path), path.replaceAll(String.fromCharCode(92), '/').split('/').pop() ?? '图片');
  });
}
