import { useLive } from '../lib/useLive';
import { db } from '../data/db';
import { useStoredBlob } from '../data/useBlob';
import { useObjectUrl } from './ui';

export function Thumb({ assetId, variant = 'thumbnail', alt, className, onClick }: { assetId?: string; variant?: 'thumbnail' | 'display'; alt: string; className?: string; onClick?: () => void }) {
  // null: looked up and not there (a photo whose file record was deleted) — shown as broken, not as loading
  const [asset] = useLive(() => (assetId ? db.assets.get(assetId).then((a) => a ?? null) : Promise.resolve(undefined)), [assetId], undefined);
  const blob = useStoredBlob(variant === 'thumbnail' ? asset?.thumbnailBlobId : asset?.displayBlobId);
  const url = useObjectUrl(blob);
  if (asset === null) return <div className={`thumb placeholder broken ${className ?? ''}`} role="img" aria-label={`${alt}: photo deleted`} title="This photo was deleted — delete this entry">⚠</div>;
  if (!url) return <div className={`thumb placeholder ${className ?? ''}`} aria-label={alt} />;
  return <img className={`thumb ${className ?? ''}`} src={url} alt={alt} loading="lazy" decoding="async" onClick={onClick} draggable={false} />;
}
