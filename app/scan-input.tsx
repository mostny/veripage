"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import type { PreparedNoticeImage } from "@/lib/notice/client";

/** 从首页截图入口带到 /scan 的内容：只在内存里传递，离开 /scan 即清除 */
export interface NoticeHandoff {
  /** 已缩放并转成 PNG 的通知截图 */
  image: PreparedNoticeImage;
  /** 二维码在本机解码所得、用户确认送检的链接 */
  qrUrl: string;
}

interface ScanInput {
  targetUrl: string;
  setTargetUrl: (url: string) => void;
  notice: NoticeHandoff | null;
  setNotice: (notice: NoticeHandoff | null) => void;
}

const ScanInputContext = createContext<ScanInput | null>(null);

/** Root-layout-local handoff: never serialized into a route or browser storage. */
export function ScanInputProvider({ children }: { children: ReactNode }) {
  const [targetUrl, setTargetUrl] = useState("");
  const [notice, setNotice] = useState<NoticeHandoff | null>(null);
  const pathname = usePathname();
  const previousPathname = useRef(pathname);

  useEffect(() => {
    if (previousPathname.current === "/scan" && pathname !== "/scan") {
      setTargetUrl("");
      setNotice(null);
    }
    previousPathname.current = pathname;
  }, [pathname]);

  return <ScanInputContext.Provider value={{ targetUrl, setTargetUrl, notice, setNotice }}>{children}</ScanInputContext.Provider>;
}

/** Both consumers are children of ScanInputProvider in the root layout. */
export function useScanInput() {
  return useContext(ScanInputContext)!;
}
