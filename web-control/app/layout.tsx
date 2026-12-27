import type { Metadata } from "next";
import localFont from "next/font/local";
import { cn } from "@/lib/utils";
import "./globals.css";

// Decision 6A: IBM Plex Sans for UI text, IBM Plex Mono for every live number and log line.
// Self-hosted (SIL OFL, licence in app/fonts/OFL.txt), Latin subset, only the weights the UI uses: a build must not
// depend on fonts.googleapis.com (a failed fetch from the CI runner once broke a deploy), and the page needs no
// third-party font origin. Sans 400/500/600; Mono 400/500/600 plus 700 for the PFD's tape and heading readouts.
const plexSans = localFont({
  variable: "--font-sans",
  display: "swap",
  src: [
    { path: "./fonts/ibm-plex-sans-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/ibm-plex-sans-latin-500-normal.woff2", weight: "500", style: "normal" },
    { path: "./fonts/ibm-plex-sans-latin-600-normal.woff2", weight: "600", style: "normal" },
  ],
});
const plexMono = localFont({
  variable: "--font-mono",
  display: "swap",
  src: [
    { path: "./fonts/ibm-plex-mono-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/ibm-plex-mono-latin-500-normal.woff2", weight: "500", style: "normal" },
    { path: "./fonts/ibm-plex-mono-latin-600-normal.woff2", weight: "600", style: "normal" },
    { path: "./fonts/ibm-plex-mono-latin-700-normal.woff2", weight: "700", style: "normal" },
  ],
});

export const metadata: Metadata = {
  title: "Mission",
  description: "Xbox controller to Pixhawk boat over MAVLink",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  // Decision 14A: dark theme only for now.
  return <html lang="en" className={cn("dark h-full", plexSans.variable, plexMono.variable)}><body className="h-full font-sans antialiased">{children}</body></html>;
}
