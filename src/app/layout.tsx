import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "企微 IP 助手",
  description: "在自己的服务器上管理企业微信可信 IP。",
  icons: { icon: "/icon.svg" },
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="zh-CN"><body>{children}</body></html>;
}
