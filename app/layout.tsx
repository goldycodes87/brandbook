import type { Metadata, Viewport } from 'next'
import { Barlow_Condensed, Inter } from 'next/font/google'
import './globals.css'
import { ServiceWorkerRegistrar } from '@/components/pwa/ServiceWorkerRegistrar'

const barlowCondensed = Barlow_Condensed({
  variable: '--font-barlow-condensed',
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
})

const inter = Inter({
  variable: '--font-inter',
  subsets: ['latin'],
  weight: ['400', '500', '600'],
})

// JetBrains Mono used to be fetched here too. next/font/google downloads the
// face at BUILD time, so Google Fonts being slow or unreachable does not
// degrade the page — it fails the build. It did exactly that three times
// (7600a4f, 7aa9881, 6e8cd5e), each one a module-not-found on the generated
// jetbrains_mono CSS, and the last of those stranded a month of work.
//
// The display and UI faces stay: they are the brand, and a fallback for them
// would be visible on every screen. The mono face sets invoice numbers and tag
// entry boxes, which a system monospace does just as well, so it is a plain
// font stack in globals.css now and nothing is fetched for it.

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
      className={`${barlowCondensed.variable} ${inter.variable}`}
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
