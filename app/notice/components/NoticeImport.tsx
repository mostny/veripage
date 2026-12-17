"use client";

import { useEffect, useId, useRef, useState, type DragEvent } from "react";
import { useRouter } from "next/navigation";
import type { QrPoint } from "@/lib/notice/decode";
import { qrContentToUrl } from "@/lib/notice/qr-url";
import { useScanInput } from "../../scan-input";

type Phase =
  | { kind: "idle" }
  | { kind: "working"; message: string }
  | { kind: "ready"; image: NoticeImage; qrUrl: string; host: string }
  | { kind: "no-qr"; image: NoticeImage }
  | { kind: "not-link"; image: NoticeImage; content: string }
  | { kind: "error"; message: string };

/** 一次选图：预览地址和解码结论同属这一次选择，更早选的图片不会覆盖它 */
interface Selection {
  id: number;
  previewUrl: string;
  phase: Phase;
}

/** 只保留预览与提交需要的字段，避免把宿主对象留在 React 状态里 */
interface NoticeImage {
  blob: Blob;
  width: number;
  height: number;
  corners: [QrPoint, QrPoint, QrPoint];
}

const ACCEPTED_TYPES = "image/png,image/jpeg,image/webp";
const IDLE: Phase = { kind: "idle" };

/**
 * 定位角换算到预览图上的 viewBox（0–100）坐标。
 * polygon 的 points 只接受不带单位的数字，写成百分比会被整段丢弃，一个点都画不出来。
 */
function viewBoxPoint(point: QrPoint, image: NoticeImage): string {
  return `${((point.x / image.width) * 100).toFixed(2)},${((point.y / image.height) * 100).toFixed(2)}`;
}

/**
 * 首页的通知截图入口：选图 → 本机解码二维码 → 展示它指向的链接 → 用户确认后送检。
 * 选图和解码都不上传任何内容；只有用户点「核验这个二维码链接」后，截图才随链接一起提交。
 * 解码是异步的：连续选了两张图时，只采纳最后一次选择的结果——用户看到的预览、二维码和最终上传的 PNG 必须是同一张图。
 */
export function NoticeImport() {
  const router = useRouter();
  const { setTargetUrl, setNotice } = useScanInput();
  const input = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const statusId = useId();
  // 每次选图、每次重置都递增；更早的解码任务更晚完成时，靠它认出来并丢弃
  const selectionId = useRef(0);
  const [selection, setSelection] = useState<Selection | null>(null);
  const previewUrl = selection?.previewUrl ?? null;
  const phase: Phase = selection?.phase ?? IDLE;
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!previewUrl) return;
    // 预览图：用户自己的截图，对象 URL 只在本页有效
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  const reset = () => {
    // 在途的解码任务一并作废，不能在重置之后把旧预览或送检按钮带回来
    selectionId.current += 1;
    setSelection(null);
    if (input.current) input.current.value = "";
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    const id = selectionId.current + 1;
    selectionId.current = id;
    const url = URL.createObjectURL(file);
    const isCurrent = () => selectionId.current === id;
    // 预览、二维码和待上传的 PNG 一起更新；期间又选了别的图片或点了「换一张」，这次的结果作废
    const commit = (next: Phase) => {
      if (isCurrent()) setSelection({ id, previewUrl: url, phase: next });
    };
    commit({ kind: "working", message: "正在读取图片并解码二维码…" });
    let client: typeof import("@/lib/notice/client");
    try {
      // 解码库只在选图后才加载，首页的首屏包不带上它
      client = await import("@/lib/notice/client");
      if (!isCurrent()) return;
      const image = await client.prepareNoticeImage(file);
      if (!isCurrent()) return;
      const match = await client.decodeNoticeImage(image);
      if (!isCurrent()) return;
      const noticeImage: NoticeImage = {
        blob: image.blob,
        width: image.width,
        height: image.height,
        corners: match?.corners ?? [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }],
      };
      if (!match) {
        commit({ kind: "no-qr", image: noticeImage });
        return;
      }
      const link = qrContentToUrl(match.data);
      if (!link.ok) {
        commit({ kind: "not-link", image: noticeImage, content: match.data.slice(0, 80) });
        return;
      }
      commit({ kind: "ready", image: noticeImage, qrUrl: link.url, host: link.host });
    } catch (error) {
      // 不依赖 client 是否加载成功：NoticeImageError 靠 name 识别
      const message = error instanceof Error && error.name === "NoticeImageError" ? error.message : "图片处理失败，请换一张试试";
      commit({ kind: "error", message });
    }
  };

  const startScan = () => {
    if (phase.kind !== "ready") return;
    setNotice({ image: { blob: phase.image.blob, width: phase.image.width, height: phase.image.height }, qrUrl: phase.qrUrl });
    setTargetUrl(phase.qrUrl);
    router.push("/scan");
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    void handleFile(event.dataTransfer.files?.[0]);
  };

  const image = phase.kind === "ready" || phase.kind === "no-qr" || phase.kind === "not-link" ? phase.image : null;

  return (
    <section
      aria-labelledby={titleId}
      className="mt-4 rounded-xl border border-line bg-white p-5"
      onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <h2 id={titleId} className="text-sm font-semibold text-ink">
        收到带二维码的通知截图？
      </h2>
      <p className="mt-1 text-xs leading-6 text-ink-soft">
        先看二维码通向哪里，再核对通知自称的机构和落地页要求你做的事。二维码只在本机解码。
      </p>

      <input
        ref={input}
        type="file"
        accept={ACCEPTED_TYPES}
        aria-label="选择通知截图"
        className="sr-only"
        onChange={(event) => { void handleFile(event.target.files?.[0]); }}
      />

      {phase.kind === "idle" || phase.kind === "working" || phase.kind === "error" ? (
        <button
          type="button"
          onClick={() => input.current?.click()}
          disabled={phase.kind === "working"}
          className={`mt-3 flex w-full flex-col items-center justify-center rounded-lg border border-dashed px-4 py-6 text-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-wait ${dragging ? "border-blue-400 bg-blue-50" : "border-line bg-slate-50/70 hover:border-blue-300"}`}
        >
          <span className="font-medium text-ink">{phase.kind === "working" ? phase.message : "选择通知截图，或把图片拖到这里"}</span>
          <span className="mt-1 text-xs text-ink-faint">支持 PNG、JPG、WebP；一次核对一个二维码</span>
        </button>
      ) : null}

      {phase.kind === "error" && <p role="alert" className="mt-2 text-sm text-red-600">{phase.message}</p>}

      {image && previewUrl && (
        // 两列顶端对齐：不写的话左格会被拉伸到与右格同高，定位图层（铺满左格）就比横图高出一段，
        // 三个定位角整体下移（复验 2026-12-17 P3）
        <div className="mt-3 grid grid-cols-1 items-start gap-4 sm:grid-cols-[180px_minmax(0,1fr)]">
          <div className="relative overflow-hidden rounded-lg border border-line bg-slate-50">
            {/* 预览图：用户自己的截图，对象 URL 只在本页有效 */}
            {/* eslint-disable-next-line @next/next/no-img-element -- 本地对象 URL，不能也不该走服务端图片优化器 */}
            <img src={previewUrl} alt="用户选择的通知截图预览" className="block h-auto w-full" />
            {phase.kind === "ready" && (
              <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden className="pointer-events-none absolute inset-0 h-full w-full">
                <polygon
                  data-testid="notice-qr-corners"
                  points={image.corners.map((point) => viewBoxPoint(point, image)).join(" ")}
                  fill="rgba(37,99,235,0.12)"
                  stroke="#2563eb"
                  strokeWidth="1"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>
            )}
          </div>
          <div className="min-w-0">
            <div id={statusId} role="status" aria-live="polite" className="text-sm leading-6">
              {phase.kind === "ready" && (
                <>
                  <p className="font-medium text-ink">识别到二维码，指向：</p>
                  <p className="mt-1 break-all font-mono text-xs leading-5 text-ink">{phase.qrUrl}</p>
                  <p className="mt-2 text-xs text-ink-soft">
                    域名 <span className="font-mono font-medium text-ink">{phase.host}</span>。现在还没有访问这个链接。
                  </p>
                </>
              )}
              {phase.kind === "no-qr" && (
                <p className="text-ink">
                  没有识别到二维码。请把图片裁剪到二维码附近后重试，或者直接把通知里的链接粘到上方输入框。
                </p>
              )}
              {phase.kind === "not-link" && (
                <>
                  <p className="text-ink">二维码里不是网页链接，无法按链接核验。</p>
                  <p className="mt-1 break-all font-mono text-xs leading-5 text-ink-soft">{phase.content}</p>
                </>
              )}
            </div>

            <div className="mt-4 flex flex-wrap gap-2">
              {phase.kind === "ready" && (
                <button
                  type="button"
                  onClick={startScan}
                  className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                >
                  核验这个二维码链接
                </button>
              )}
              <button
                type="button"
                onClick={reset}
                className="rounded-lg border border-line px-4 py-2 text-sm text-ink transition hover:border-blue-300 hover:bg-blue-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
              >
                换一张
              </button>
            </div>

            {phase.kind === "ready" && (
              <p className="mt-3 text-xs leading-5 text-ink-faint">
                点击核验后，截图会随链接一起提交：发送给模型服务读取通知文字，并作为本次检测的临时证据保存。请勿选择含个人敏感信息的截图。
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
