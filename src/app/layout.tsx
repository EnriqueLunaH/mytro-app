import type { Metadata } from "next";
import { cookies } from "next/headers";
import { Geist, Geist_Mono } from "next/font/google";
import { LanguageProvider } from "@/i18n/language";
import { DEFAULT_LANG, LANG_COOKIE, isLang, messages, type Lang } from "@/i18n/messages";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

// Aplica el tema guardado antes del primer pintado para evitar un destello del tema contrario.
const themeScript = `(function(){try{var t=localStorage.getItem("mytro-theme");if(t!=="light")t="dark";var r=document.documentElement;r.classList.remove("dark","light");r.classList.add(t);r.dataset.theme=t;}catch(e){}})();`;

async function currentLang(): Promise<Lang> {
  const store = await cookies();
  const value = store.get(LANG_COOKIE)?.value;
  return isLang(value) ? value : DEFAULT_LANG;
}

export async function generateMetadata(): Promise<Metadata> {
  const lang = await currentLang();
  return { title: messages[lang]["meta.title"], description: messages[lang]["meta.description"] };
}

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const lang = await currentLang();

  return (
    <html lang={lang} className="dark" data-theme="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className={`${geistSans.variable} ${geistMono.variable} bg-background text-foreground antialiased`}>
        <LanguageProvider initialLang={lang}>{children}</LanguageProvider>
      </body>
    </html>
  );
}
