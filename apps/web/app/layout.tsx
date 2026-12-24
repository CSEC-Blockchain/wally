import type { Metadata, Viewport } from "next";
import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import { Newsreader } from "next/font/google";
import "./globals.css";

const newsreader = Newsreader({ subsets: ["latin"], axes: ["opsz"], variable: "--font-newsreader" });

export const metadata: Metadata = {
  title: "Wally | The wallet layer for AI agents",
  description:
    "Programmable wallets that let AI agents move money autonomously, within limits you control. In development.",
  openGraph: {
    title: "Money for agents. Rules for humans.",
    description: "Wally is the wallet layer for AI agents. In development.",
    type: "website",
  },
};

export const viewport: Viewport = { themeColor: "#fdfdfb" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable} ${newsreader.variable}`} data-scroll-behavior="smooth">
      <body>{children}</body>
    </html>
  );
}
