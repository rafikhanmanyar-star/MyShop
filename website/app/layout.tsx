import type { Metadata, Viewport } from 'next';
import GlobalJsonLd from '@/components/GlobalJsonLd';
import { seoKeywords, siteConfig } from '@/lib/data';
import { seoConfig } from '@/lib/seo';
import './globals.css';

export const viewport: Viewport = {
  themeColor: siteConfig.themeColor,
  width: 'device-width',
  initialScale: 1,
  colorScheme: 'light',
};

/** Global metadata — page files override title, description, canonical, OG, and Twitter */
export const metadata: Metadata = {
  metadataBase: seoConfig.metadataBase,
  applicationName: seoConfig.applicationName,
  authors: seoConfig.authors,
  creator: seoConfig.creator,
  publisher: seoConfig.publisher,
  category: seoConfig.category,
  generator: seoConfig.generator,
  keywords: [...seoKeywords],
  manifest: seoConfig.manifest,
  icons: seoConfig.icons,
  appleWebApp: seoConfig.appleWebApp,
  robots: seoConfig.robots,
  formatDetection: seoConfig.formatDetection,
  other: {
    ...seoConfig.other,
    'msapplication-TileColor': siteConfig.themeColor,
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-PK">
      <body className="min-h-screen font-sans antialiased">
        <GlobalJsonLd />
        {children}
      </body>
    </html>
  );
}
