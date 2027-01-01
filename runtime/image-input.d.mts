import type { TranscriptContext } from '@earendil-works/pi-ai';
export const IMAGE_LIMITS: Readonly<{ sourceBytes: number; sourcePixels: number; maxPixels: number; maxDimension: number; imageBytes: number; requestBytes: number; count: number }>;
export function imageMime(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
export function imageDimensions(bytes: Uint8Array): { width: number; height: number };
export function decodeImageData(data: string, mimeType: string): Uint8Array;
export function assertPiImageInput(context: Pick<TranscriptContext, 'messages'>, modalities?: readonly string[]): void;
