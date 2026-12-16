import { ReviewScreen } from '../../../../../features/review/index.ts';
import { storageOriginFromEnv } from '../../../../../lib/storage/object-storage.ts';

// The Spell review. Emits a preconnect hint for the object storage origin so presigned audio
// playback skips cold DNS/TLS setup when example or post-verdict audio starts.
export default function SpellReviewPage() {
  const storageOrigin = storageOriginFromEnv();
  return (
    <>
      {storageOrigin ? <link rel="preconnect" href={storageOrigin} /> : null}
      <ReviewScreen mode="spell" />
    </>
  );
}
