import { randomUUID } from "node:crypto";
import { artifactCookieName, artifactStore, type ArtifactStore } from "../artifacts/store.ts";
import { MAX_SCREENSHOT_PIXELS } from "../artifacts/constants.ts";
import type { CaseSnapshot } from "../evidence/types.ts";
import { NOTICE_STEP, applyNoticeCheck, startNoticeReading, type NoticeReadingOutcome, type NoticeReadingTask, type NoticeServices } from "../agent/notice-check.ts";
import { createScanSseResponse } from "./sse.ts";
import type { ScanEvent } from "../agent/orchestrator.ts";

export interface ScanHandlerContext {
  signal: AbortSignal;
  taskId: string;
  sessionToken: string;
}

export type ScanHandlerRunner = (
  url: string,
  onEvent: (event: ScanEvent) => void,
  context: ScanHandlerContext,
) => Promise<CaseSnapshot>;

export interface ScanHandlerOptions {
  runScan: ScanHandlerRunner;
  artifactStore?: ArtifactStore;
  timeoutMs?: number;
  /** 读图与知识库查询的注入缝（离线冒烟用；缺省走视觉模型与本地知识库） */
  noticeServices?: Partial<NoticeServices>;
  /** 带通知截图时给总时限加的余量；测试可调小 */
  noticeGraceMs?: number;
}

const TOTAL_TIMEOUT_MS = 120_000;
/**
 * 带通知截图时给总时限加的余量。读图与链接检测并行，通常在检测结束前就已返回；
 * 这里只覆盖「检测很快结束、读图还在路上」的情况，读图自身另有 60 秒上限。
 */
const NOTICE_GRACE_MS = 20_000;
/** 请求体上限：带截图的请求约 5.5 MB（4 MiB 截图的 base64），其余请求只有几百字节 */
export const MAX_SCAN_BODY_BYTES = 8 * 1024 * 1024;
/** 通知截图的上限（与浏览器端 lib/notice/client.ts 的 NOTICE_IMAGE_MAX_BYTES 一致） */
export const MAX_NOTICE_IMAGE_BYTES = 4 * 1024 * 1024;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

interface NoticeImage {
  bytes: Uint8Array;
  base64: string;
  width: number;
  height: number;
}

function normalizeUrlInput(raw: string): string {
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function errorBody(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** 请求体：带字节上限。扫描接口原先没有上限，带上截图后必须先限体积再解析 */
async function readJsonBody(request: Request): Promise<{ ok: true; body: unknown } | { ok: false; response: Response }> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_SCAN_BODY_BYTES) {
    return { ok: false, response: Response.json({ error: "请求体过大" }, { status: 413 }) };
  }
  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, response: Response.json({ error: "请求体读取失败" }, { status: 400 }) };
  }
  if (Buffer.byteLength(text, "utf8") > MAX_SCAN_BODY_BYTES) {
    return { ok: false, response: Response.json({ error: "请求体过大" }, { status: 413 }) };
  }
  try {
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return { ok: false, response: Response.json({ error: "请求体不是合法 JSON" }, { status: 400 }) };
  }
}

/**
 * 解析请求体里的通知截图。这里先做一遍格式、体积、PNG 头与尺寸检查，
 * 给出用户看得懂的原因；证据存储保存时还会按同一口径再校验一次。
 */
function parseNoticeImage(value: unknown): { ok: true; image: NoticeImage } | { ok: false; error: string } {
  if (!value || typeof value !== "object") return { ok: false, error: "noticeImage 格式不正确" };
  const raw = (value as { data?: unknown }).data;
  if (typeof raw !== "string" || raw.length === 0) return { ok: false, error: "noticeImage 缺少图片数据" };
  const data = raw.replace(/^data:image\/png;base64,/i, "");
  if (data.length > Math.ceil(MAX_NOTICE_IMAGE_BYTES / 3) * 4) return { ok: false, error: "通知截图超过 4 MiB 上限，请裁剪后重试" };
  if (!BASE64_PATTERN.test(data)) return { ok: false, error: "noticeImage.data 不是合法的 base64" };
  const bytes = Buffer.from(data, "base64");
  if (bytes.byteLength < 24 || !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte) || bytes.toString("ascii", 12, 16) !== "IHDR") {
    return { ok: false, error: "通知截图必须是 PNG 图片" };
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (!width || !height || width * height > MAX_SCREENSHOT_PIXELS) return { ok: false, error: "通知截图尺寸超出支持范围" };
  return { ok: true, image: { bytes, base64: data, width, height } };
}

/**
 * 等读图落定。请求被取消或超时时立即返回 null：真实模型请求会随 signal 中止，
 * 这里再兜一层，保证即使注入的读图不理会中止信号，报告也不会被它拖住。
 */
function settleReading(task: NoticeReadingTask, signal: AbortSignal): Promise<NoticeReadingOutcome | null> {
  if (signal.aborted) {
    task.cancel();
    return Promise.resolve(null);
  }
  const aborted = new Promise<null>((resolve) => {
    signal.addEventListener("abort", () => {
      task.cancel();
      resolve(null);
    }, { once: true });
  });
  return Promise.race([task.result, aborted]);
}

/** Request validation, artifact session issuance, and SSE lifecycle shared by the route and offline tests. */
export async function handleScanPost(request: Request, options: ScanHandlerOptions): Promise<Response> {
  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.body as { url?: unknown; noticeImage?: unknown } | null;

  const rawUrl = body?.url;
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return Response.json({ error: "缺少 url 参数（应为非空字符串）" }, { status: 400 });
  }

  const targetUrl = normalizeUrlInput(rawUrl);
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return Response.json({ error: "URL 无法解析" }, { status: 400 });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return Response.json(
      { error: `协议不被允许：${parsed.protocol.replace(":", "")}（仅支持 http/https）` },
      { status: 400 },
    );
  }

  // 通知截图（可选）：用户从首页的二维码入口送检时才带
  const noticeImage = body?.noticeImage === undefined ? undefined : parseNoticeImage(body.noticeImage);
  if (noticeImage && !noticeImage.ok) return Response.json({ error: noticeImage.error }, { status: 400 });

  const taskId = randomUUID();
  const store = options.artifactStore ?? artifactStore;
  let session: Awaited<ReturnType<ArtifactStore["createSession"]>>;
  try {
    session = await store.createSession(taskId);
  } catch {
    return Response.json({ error: "无法创建本次检测的临时证据会话" }, { status: 503 });
  }

  // 截图先入本次检测的证据会话：报告里的通知截图证据、存本机案例、导出案例包都从这里取
  let noticeArtifactId: string | undefined;
  if (noticeImage?.ok) {
    try {
      noticeArtifactId = (await store.save(taskId, session.token, noticeImage.image.bytes, {
        mediaType: "image/png",
        width: noticeImage.image.width,
        height: noticeImage.image.height,
      })).id;
    } catch (error) {
      await store.removeTask(taskId).catch(() => undefined);
      const capacity = /capacity/i.test(errorBody(error, ""));
      return Response.json(
        { error: capacity ? "临时证据存储已满，请稍后重试" : `通知截图无法保存为证据：${errorBody(error, "未知原因")}` },
        { status: capacity ? 503 : 400 },
      );
    }
  }

  const maxAge = Math.max(0, Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000));
  const secure = process.env.NODE_ENV === "production" || new URL(request.url).protocol === "https:";
  const headers = new Headers();
  headers.set(
    "Set-Cookie",
    `${artifactCookieName(taskId)}=${session.token}; Path=/api/scans/${taskId}/artifacts; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`,
  );

  const graceMs = options.noticeGraceMs ?? NOTICE_GRACE_MS;
  return createScanSseResponse(
    request,
    targetUrl,
    async (url, onEvent, signal) => {
      // 读图与链接检测并行：一进 runner 就发起，检测结束时结果通常已经就绪
      const reading = noticeImage?.ok
        ? startNoticeReading({ pngBase64: noticeImage.image.base64 }, { signal, services: options.noticeServices })
        : undefined;
      try {
        const snapshot = await options.runScan(url, onEvent, {
          signal,
          taskId,
          sessionToken: session.token,
        });
        if (!reading || !noticeArtifactId) return snapshot;
        const outcome = await settleReading(reading, signal);
        if (!outcome) return snapshot;
        return applyNoticeCheck(snapshot, {
          artifactId: noticeArtifactId,
          qrUrl: url,
          outcome,
          services: options.noticeServices,
          emitStep: (state, detail, reason) => onEvent({ type: "step", step: NOTICE_STEP, state, detail, reason }),
        });
      } catch (error) {
        // 链接检测没有产出报告：中止读图，不让模型请求悬着
        reading?.cancel();
        throw error;
      }
    },
    {
      taskId,
      timeoutMs: (options.timeoutMs ?? TOTAL_TIMEOUT_MS) + (noticeImage?.ok ? graceMs : 0),
      headers,
      onSettled: (outcome) => outcome === "reported"
        ? store.releaseSessionIfEmpty(taskId)
        : store.removeTask(taskId),
    },
  );
}
