import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CircleNotch, Image as ImageIcon, X } from "@phosphor-icons/react";
import type { ChatImage } from "@/types/llm";
import { loadImageData } from "@/services/image-attachments";
import "@/styles/image-attachments.css";

interface ImagePreview { image: ChatImage; src: string }

export function ImageAttachments({ images, onRemove, compact = false }: {
  images: readonly ChatImage[];
  onRemove?: (id: string) => void;
  compact?: boolean;
}) {
  const [preview, setPreview] = useState<ImagePreview | null>(null);
  useEffect(() => { if (preview && !images.some(image => image.id === preview.image.id)) setPreview(null); }, [images, preview]);
  if (!images.length) return null;
  return <>
    <div className="chat-image-attachments" data-compact={compact} aria-label="图片附件">
      {images.map(image => <ImageThumbnail key={image.id} image={image} onPreview={src => setPreview({ image, src })} onRemove={onRemove} />)}
    </div>
    {preview && <ImagePreviewDialog preview={preview} onClose={() => setPreview(null)} />}
  </>;
}

function ImageThumbnail({ image, onPreview, onRemove }: {
  image: ChatImage; onPreview: (src: string) => void; onRemove?: (id: string) => void;
}) {
  const [loaded, setLoaded] = useState<{ src?: string; error?: string }>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setLoaded({});
    void loadImageData(image).then(({ data, mimeType }) => {
      if (current) setLoaded({ src: `data:${mimeType};base64,${data}` });
    }).catch(error => { if (current) setLoaded({ error: error instanceof Error ? error.message : String(error) }); });
    return () => { current = false; };
  }, [image.id, image.sha256, attempt]);
  return <div className="chat-image-attachment">
    <button type="button" className="chat-image-thumbnail" aria-label={`${loaded.error ? "重新加载" : "预览"}图片 ${image.name}`} title={loaded.error ? `图片读取失败：${loaded.error}；点击重试` : image.name}
      disabled={!loaded.src && !loaded.error} onClick={() => loaded.src ? onPreview(loaded.src) : setAttempt(value => value + 1)}>
      {loaded.src ? <img src={loaded.src} alt={image.name} loading="lazy" onError={() => setLoaded({ error: "图片无法显示" })} /> : loaded.error ? <span className="chat-image-unavailable"><ImageIcon size={20} /><span>重新加载</span></span> : <CircleNotch size={20} className="animate-spin" />}
      <span className="chat-image-name">{image.name}</span>
    </button>
    {onRemove && <button type="button" className="chat-image-remove" aria-label={`移除图片 ${image.name}`} onClick={() => onRemove(image.id)}><X size={12} /></button>}
  </div>;
}

function ImagePreviewDialog({ preview, onClose }: { preview: ImagePreview; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);
  const { image, src } = preview;
  return createPortal(<dialog ref={dialog} className="chat-image-preview" aria-labelledby={titleId} onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="chat-image-preview-content">
      <header><span id={titleId}>{image.name}</span><button type="button" autoFocus aria-label="关闭图片预览" onClick={onClose}><X size={18} /></button></header>
      <img src={src} alt={image.name} />
      <footer>{image.width} × {image.height}<span>{image.bytes < 1024 * 1024 ? `${Math.ceil(image.bytes / 1024)} KB` : `${(image.bytes / (1024 * 1024)).toFixed(1)} MB`}</span></footer>
    </div>
  </dialog>, document.body);
}
