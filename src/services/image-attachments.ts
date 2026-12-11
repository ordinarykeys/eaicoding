/** Content-addressed normalized image storage, following DSH attachment-local (MIT). */
import { createStore, get, set } from 'idb-keyval';
import { readFile, stat } from '@tauri-apps/plugin-fs';
import type { ChatImage } from '@/types/llm';
import { IMAGE_LIMITS, decodeImageData, imageMime } from '../../runtime/image-input.mjs';
import { imageDimensions } from '../../runtime/image-input.mjs';
import type { ImageContent } from '@earendil-works/pi-ai';
export const IMAGE_ATTACHMENT_PREFIX = 'eaicoding-image:v1:';
const PREFIX = IMAGE_ATTACHMENT_PREFIX;
const HASH = /^[a-f0-9]{64}$/;
export type ImageAttachmentRoot = Pick<ChatImage, 'id' | 'sha256'>;
export type StoredImageAttachment = ChatImage & { version: 1; data: string; unreferencedSince?: number };
// Same database/store as idb-keyval's default, including existing attachments.
export const imageAttachmentStore = createStore('keyval-store', 'keyval');
let imageStoreQueue: Promise<unknown> = Promise.resolve();
let attachmentGeneration = 0;
let activeImports = 0;
const attachmentPins = new Map<symbol, Set<string>>();
const garbageTransactions = new Set<IDBTransaction>();

/** Call before publishing changed session/history/journal/draft roots. */
export function notifyImageAttachmentRootsChanged(): void {
  attachmentGeneration++;
  for (const transaction of garbageTransactions) {
    try { transaction.abort(); } catch { /* Already committed or aborted. */ }
  }
}

/** Internal shared serialization boundary for image writes and GC transactions. */
export function withImageAttachmentStoreLock<T>(work: () => Promise<T>): Promise<T> {
  const result = imageStoreQueue.then(work);
  imageStoreQueue = result.catch(() => {});
  return result;
}

/** Internal: root/pin/import changes can abort deletion until its IDB commit. */
export function trackImageGarbageTransaction(transaction: IDBTransaction): () => void {
  garbageTransactions.add(transaction);
  return () => { garbageTransactions.delete(transaction); };
}

export function imageAttachmentActivity(): { generation: number; activeImports: number; pinnedIds: ReadonlySet<string> } {
  return { generation: attachmentGeneration, activeImports, pinnedIds: new Set([...attachmentPins.values()].flatMap(ids => [...ids])) };
}

export function assertImageAttachmentRoot(image: ImageAttachmentRoot): void {
  if (!image || !HASH.test(image.sha256) || image.id !== PREFIX + image.sha256) throw new Error('图片引用无效，请重新添加图片。');
}

export interface ImageAttachmentPin {
  readonly released: boolean;
  add(images: readonly ImageAttachmentRoot[]): void;
  release(): void;
}

/** Own this pin for the lifetime of a draft/import queue; release on unmount. */
export function pinImageAttachments(images: readonly ImageAttachmentRoot[] = []): ImageAttachmentPin {
  for (const image of images) assertImageAttachmentRoot(image);
  const token = Symbol('image-attachment-pin');
  const ids = new Set(images.map(image => image.id));
  let released = false;
  attachmentPins.set(token, ids);
  notifyImageAttachmentRootsChanged();
  return {
    get released() { return released; },
    add(references) {
      if (released) throw new DOMException('图片导入已取消。', 'AbortError');
      for (const image of references) assertImageAttachmentRoot(image);
      for (const image of references) ids.add(image.id);
      notifyImageAttachmentRootsChanged();
    },
    release() {
      if (released) return;
      released = true;
      attachmentPins.delete(token);
      notifyImageAttachmentRootsChanged();
    },
  };
}

export interface ImageImportOptions { pin?: ImageAttachmentPin; signal?: AbortSignal }
function assertImportActive(options: ImageImportOptions): void {
  if (options.signal?.aborted || options.pin?.released) throw new DOMException('图片导入已取消。', 'AbortError');
}
async function trackImageImport(work: () => Promise<ChatImage>, options: ImageImportOptions): Promise<ChatImage> {
  activeImports++;
  notifyImageAttachmentRootsChanged();
  try {
    assertImportActive(options);
    const image = await work();
    assertImportActive(options);
    return image;
  } finally {
    activeImports--;
    notifyImageAttachmentRootsChanged();
  }
}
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
export function saveNormalizedImage(input: { bytes: Uint8Array; width: number; height: number; name: string }, options: ImageImportOptions = {}): Promise<ChatImage> {
  return trackImageImport(async () => {
    const mimeType = imageMime(input.bytes);
    const dimensions = imageDimensions(input.bytes);
    if (dimensions.width !== input.width || dimensions.height !== input.height) throw new Error('图片编码尺寸与元数据不一致。');
    const sha256 = await digest(input.bytes);
    const ref: ChatImage = { id: PREFIX + sha256, name: input.name || '图片', mimeType, bytes: input.bytes.byteLength, sha256, width: input.width, height: input.height };
    assertReference(ref);
    const data = encode(input.bytes);
    await withImageAttachmentStoreLock(async () => {
      assertImportActive(options);
      // Reimporting an identical SHA resets any previous garbage mark.
      await set(ref.id, { version: 1, ...ref, data } satisfies StoredImageAttachment, imageAttachmentStore);
    });
    assertImportActive(options);
    options.pin?.add([ref]);
    return ref;
  }, options);
}
export async function loadImageData(ref: ChatImage): Promise<ImageContent> {
  assertReference(ref);
  const saved = await get<{ version: number; data: string } & ChatImage>(ref.id, imageAttachmentStore);
  if (!saved || saved.version !== 1 || saved.sha256 !== ref.sha256 || saved.mimeType !== ref.mimeType || saved.bytes !== ref.bytes || saved.width !== ref.width || saved.height !== ref.height) throw new Error('图片附件缺失或已损坏，请重新添加图片。');
  const bytes = decodeImageData(saved.data, ref.mimeType);
  if (bytes.byteLength !== ref.bytes || await digest(bytes) !== ref.sha256) throw new Error('图片内容校验失败，请重新添加图片。');
  return { type: 'image', mimeType: ref.mimeType, data: saved.data };
}
async function normalizeImage(bytes: Uint8Array, name: string, options: ImageImportOptions): Promise<ChatImage> {
  assertImportActive(options);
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
        if (encoded.size <= IMAGE_LIMITS.imageBytes) return saveNormalizedImage({ bytes: new Uint8Array(await encoded.arrayBuffer()), width: canvas.width, height: canvas.height, name }, options);
      }
      canvas.width = canvas.height = 0;
    }
    throw new Error('图片无法压缩到 4 MiB，请先缩小图片后重新添加。');
  } finally { bitmap.close(); }
}
// Admission is serialized so large clipboard batches do not decode concurrently.
let admission: Promise<unknown> = Promise.resolve();
function admit(work: () => Promise<ChatImage>): Promise<ChatImage> { const result = admission.then(work); admission = result.catch(() => {}); return result; }
export function importImageFile(file: File, options: ImageImportOptions = {}): Promise<ChatImage> {
  return trackImageImport(() => admit(async () => { assertImportActive(options); if (file.size > IMAGE_LIMITS.sourceBytes) throw new Error('原始图片不能超过 50 MiB。'); return normalizeImage(new Uint8Array(await file.arrayBuffer()), file.name, options); }), options);
}
export function importImagePath(path: string, options: ImageImportOptions = {}): Promise<ChatImage> {
  return trackImageImport(() => admit(async () => {
    assertImportActive(options);
    const metadata = await stat(path); if (!metadata.isFile || metadata.size > IMAGE_LIMITS.sourceBytes) throw new Error('请选择不超过 50 MiB 的图片文件。');
    return normalizeImage(await readFile(path), path.replaceAll(String.fromCharCode(92), '/').split('/').pop() ?? '图片', options);
  }), options);
}
