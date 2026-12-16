import { ReviewScreen } from '../../../../../features/review/index.ts';
import { storageOriginFromEnv } from '../../../../../lib/storage/object-storage.ts';

// The Speak review. Emits a preconnect hint for the object storage origin so presigned audio
// playback skips cold DNS/TLS setup when example or post-verdict audio starts.
export default function SpeakReviewPage() {
  const storageOrigin = storageOriginFromEnv();
  return (
    <>
      {storageOrigin ? <link rel="preconnect" href={storageOrigin} /> : null}
      <ReviewScreen mode="speak" />
    </>
  );
}
