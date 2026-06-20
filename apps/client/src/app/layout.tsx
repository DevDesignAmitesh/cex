import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { AuthContextProvider } from "@/context/auth";
import { Toaster } from "sonner";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: {
    default: "CEX Exchange",
    template: "%s | CEX Exchange",
  },
  description:
    "A real-time trading platform featuring live order books, market depth, candlestick charts, and low-latency trade execution powered by WebSockets and Redis.",

  keywords: [
    "exchange",
    "trading platform",
    "order book",
    "matching engine",
    "real-time trading",
    "websockets",
    "redis",
    "nextjs",
    "typescript",
  ],

  authors: [{ name: "Amitesh Singh" }],
  creator: "Amitesh Singh",

  openGraph: {
    title: "CEX Exchange",
    description:
      "Real-time exchange platform with live order books, market depth visualization, and low-latency trade execution.",
    type: "website",
    siteName: "CEX Exchange",
    images: "/exchange-terminal-hero.png"
  },

  twitter: {
    card: "summary_large_image",
    title: "CEX Exchange",
    description:
      "Real-time exchange platform with live order books and trade execution.",
    images: "/exchange-terminal-hero.png"
  },

  robots: {
    index: true,
    follow: true,
  },

  metadataBase: new URL("https://exchange.amitesh.work"),
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full">
        <AuthContextProvider>
          {children}
        </AuthContextProvider>
        <Toaster richColors />
      </body>
    </html>
  );
}
