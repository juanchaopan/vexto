// Web App Manifest used for home screen bookmarks and app icon metadata (.docs/design/screens.md, 视觉).
import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'vexto',
    short_name: 'vexto',
    description:
      'Listen to and read English articles, look up words with AI, and review vocabulary.',
    start_url: '/',
    display: 'standalone',
    background_color: '#f4f6f9',
    theme_color: '#245ab8',
    icons: [
      {
        src: '/icons/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
      },
      {
        src: '/icons/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
      },
    ],
  };
}
