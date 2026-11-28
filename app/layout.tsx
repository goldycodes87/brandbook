import type { Metadata, Viewport } from 'next'
import localFont from 'next/font/local'
import './globals.css'
import { ServiceWorkerRegistrar } from '@/components/pwa/ServiceWorkerRegistrar'

/**
 * The three faces, served from this repository.
 *
 * They used to come from next/font/google, which downloads them while the app
 * is BUILDING. That is the part that catches people out: Google Fonts being
 * slow or unreachable does not degrade a page, it fails the build. JetBrains
 * Mono did exactly that three times — 7600a4f, 7aa9881 and 6e8cd5e — each one
 * a module-not-found on the generated font CSS, each one after a build that had
 * passed locally. The last of those stranded a month of work, because the
 * upload-path commit was riding along with it.
 *
 * The files are in app/fonts, 184 KB for all six, pulled from the same
 * fonts.gstatic.com URLs next/font/google was fetching. Nothing is downloaded
 * at build time now, so a Google Fonts outage cannot stop a deploy.
 *
 * Barlow Condensed ships as four static weights because it has no variable
 * version; Inter and JetBrains Mono are single variable files covering their
 * whole range, which is both smaller and fewer files.
 */

const barlowCondensed = localFont({
  src: [
    { path: './fonts/barlow-condensed-400.woff2', weight: '400', style: 'normal' },
    { path: './fonts/barlow-condensed-500.woff2', weight: '500', style: 'normal' },
    { path: './fonts/barlow-condensed-600.woff2', weight: '600', style: 'normal' },
    { path: './fonts/barlow-condensed-700.woff2', weight: '700', style: 'normal' },
  ],
  variable: '--font-barlow-condensed',
  display: 'swap',
  fallback: ['Barlow Condensed', 'Arial Narrow', 'sans-serif'],
})

const inter = localFont({
  src: [{ path: './fonts/inter-variable.woff2', weight: '100 900', style: 'normal' }],
  variable: '--font-inter',
  display: 'swap',
  fallback: ['Inter', 'system-ui', 'sans-serif'],
})

const jetbrainsMono = localFont({
  src: [{ path: './fonts/jetbrains-mono-variable.woff2', weight: '100 800', style: 'normal' }],
  variable: '--font-jetbrains-mono',
  display: 'swap',
  fallback: ['JetBrains Mono', 'ui-monospace', 'Menlo', 'monospace'],
})

export const metadata: Metadata = {
  title: 'Brand Book',
  description: 'Ranch OS by ranchers, for ranchers',
}

export const viewport: Viewport = {
  themeColor: '#080808',
  colorScheme: 'dark',
  width: 'device-width',
  initialScale: 1,
  // Zoom stays available. It was locked at 1x, which stops somebody pinching
  // in on a tag number in bright sun — the exact moment this app is used —
  // and iOS ignores the lock in Safari anyway while honouring it in a home
  // screen app, so it only ever punished the people who installed it.
  maximumScale: 5,
  userScalable: true,
  // Lets the page paint into the notch corners; the safe-area utilities keep
  // content out of them.
  viewportFit: 'cover',
}

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang="en"
      className={`${barlowCondensed.variable} ${inter.variable} ${jetbrainsMono.variable}`}
    >
      <head>
        <link rel="manifest" href="/manifest.json" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
      </head>
      <body>
        {children}
        <ServiceWorkerRegistrar />
      </body>
    </html>
  )
}
