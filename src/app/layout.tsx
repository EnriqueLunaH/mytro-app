import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "Mytro — Conciliación CFDI con agentes de IA",
  description: "Concilia tus facturas electrónicas (CFDI) contra tu estado de cuenta y detecta problemas fiscales antes de declarar.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="es" className="light" data-theme="light">
      <body className={`${geistSans.variable} ${geistMono.variable} bg-background text-foreground antialiased`}>{children}</body>
    </html>
  );
}
