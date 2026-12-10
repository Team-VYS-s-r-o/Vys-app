import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Allow importing TypeScript modules from the shared/ folder outside the web/ root.
  transpilePackages: [],
  typedRoutes: false,
  images: {
    remotePatterns: [
      // Supabase storage CDN if used for course/camp photos.
      { protocol: 'https', hostname: '*.supabase.co' },
      // Fotky trenérů servíruje API (`/api/public/coaches/:id/photo`).
      { protocol: 'https', hostname: 'server-psi-ochre-40.vercel.app', pathname: '/api/public/coaches/**' },
    ],
  },
  async redirects() {
    return [
      // Další domény Team VYS (koupené 10. 12. 2026) vedou na příslušnou sekci webu.
      // utm_source ukáže ve Web Analytics, kolik lidí přišlo přes kterou doménu.
      ...[
        ['parkourtabory\\.cz', '/tabory?utm_source=parkourtabory.cz'],
        ['parkourworkshopy\\.cz', '/workshopy?utm_source=parkourworkshopy.cz'],
        ['parkourlekce\\.cz', '/krouzky?utm_source=parkourlekce.cz'],
        ['parkourkruzky\\.sk', '/krouzky?utm_source=parkourkruzky.sk'],
      ].map(([host, path]) => ({
        source: '/:path*',
        has: [{ type: 'host' as const, value: `(www\\.)?${host}` }],
        destination: `https://www.teamvys.cz${path}`,
        permanent: true,
      })),
      {
        source: '/:path*',
        has: [{ type: 'host' as const, value: '(www\\.)?teamvys\\.sk' }],
        destination: 'https://www.teamvys.cz/:path*',
        permanent: true,
      },
      // Slugy měst se odvozují z názvu v adminu; tyhle tvary byly v první verzi.
      { source: '/parkour/brandys-nad-labem', destination: '/parkour/brandys', permanent: true },
      { source: '/parkour/praha-vrsovice', destination: '/parkour/vrsovice', permanent: true },
      { source: '/parkour/jesenice-zdimerice', destination: '/parkour/zdimerice', permanent: true },
      {
        source: '/app',
        destination: 'https://app.aplikacevys.cz/sign-in',
        permanent: false,
      },
      {
        source: '/app/sign-in',
        destination: 'https://app.aplikacevys.cz/sign-in',
        permanent: false,
      },
      {
        source: '/app/ucastnik',
        destination: 'https://app.aplikacevys.cz/tricks',
        permanent: false,
      },
      {
        source: '/app/trener',
        destination: 'https://app.aplikacevys.cz/coach',
        permanent: false,
      },
      {
        source: '/app/:path*',
        destination: 'https://app.aplikacevys.cz/sign-in',
        permanent: false,
      },
    ];
  },
};

export default nextConfig;
