import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { Suspense } from "react";
import "./globals.css";
import { ScanInputProvider } from "./scan-input";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "网鉴 VeriPage · 网页身份核验",
  description: "核验网页「声称的身份」与「实际行为」是否一致——证据驱动、可解释、允许人工复核的 AI 安全检测台",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="zh-CN"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col bg-neutral-950">
        <Suspense fallback={<main className="min-h-screen bg-[#07111d] p-8 text-sm text-slate-400" role="status">正在载入工作台…</main>}>
          <ScanInputProvider>{children}</ScanInputProvider>
        </Suspense>
      </body>
    </html>
  );
}
