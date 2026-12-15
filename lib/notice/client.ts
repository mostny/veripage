/**
 * 通知截图的浏览器端准备与解码（只给客户端组件用）
 *
 * 数据去向（与首页说明、docs/innovation-blueprint.md「隐私与数据去向」保持一致）：
 *   - 选图后立刻在本地解码二维码：这一步不上传任何内容。
 *   - 用户确认送检后，prepareNoticeImage 产出的 PNG 才随链接一起提交给 /api/scan：
 *     服务端把它存为本次检测的临时证据，并发送给视觉模型读取通知文字。
 *
 * 统一转成 PNG：服务端证据存储只收 PNG；重新编码也顺带去掉了原文件里的 EXIF 等元数据。
 */
import { decodeQrRaster, toOriginalPoint, type QrPoint } from "./decode.ts";

/** 长边上限：通知截图里的文字要能被模型读出，二维码要能被解码 */
export const NOTICE_IMAGE_MAX_EDGE = 2000;
/** 请求体里的截图上限（服务端同值校验；证据存储的单件上限是 8 MiB，这里留一半余量） */
export const NOTICE_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
export const NOTICE_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
/** PNG 体积超限时依次缩小长边再试；照片类截图转 PNG 后体积容易超限 */
const FALLBACK_EDGES = [2000, 1500, 1100, 800] as const;

export interface PreparedNoticeImage {
  blob: Blob;
  width: number;
  height: number;
}

export interface NoticeQrMatch {
  /** 二维码里的原始内容 */
  data: string;
  /** 三个定位角在准备后的图片像素坐标系中的位置：左上、右上、左下 */
  corners: [QrPoint, QrPoint, QrPoint];
}

/** 面向用户的失败原因；文案直接展示在首页 */
export class NoticeImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoticeImageError";
  }
}

function renderToPng(source: CanvasImageSource, width: number, height: number): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: false });
  if (!context) return Promise.reject(new NoticeImageError("当前浏览器无法处理图片，请换一个浏览器试试"));
  // 透明区域铺白底：通知截图的透明 PNG 转出来不该是黑底
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);
  context.drawImage(source, 0, 0, width, height);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new NoticeImageError("图片转换失败，请换一张试试"))), "image/png");
  });
}

/** 把用户选的图片缩到合适尺寸并转成 PNG；格式、可读性、体积不合适时抛 NoticeImageError */
export async function prepareNoticeImage(file: Blob): Promise<PreparedNoticeImage> {
  if (!(NOTICE_IMAGE_TYPES as readonly string[]).includes(file.type)) {
    throw new NoticeImageError("图片格式不支持，请选择 PNG、JPG 或 WebP 截图");
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new NoticeImageError("图片无法读取，请换一张试试");
  }
  try {
    const longest = Math.max(bitmap.width, bitmap.height);
    let last: PreparedNoticeImage | undefined;
    for (const maxEdge of FALLBACK_EDGES) {
      const scale = Math.min(1, maxEdge / longest);
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const blob = await renderToPng(bitmap, width, height);
      last = { blob, width, height };
      if (blob.size <= NOTICE_IMAGE_MAX_BYTES) return last;
    }
    throw new NoticeImageError("图片太大，请裁剪到二维码和通知正文附近后重试");
  } finally {
    bitmap.close();
  }
}

/** 在准备好的截图里找二维码；找不到返回 null，不抛异常 */
export async function decodeNoticeImage(image: PreparedNoticeImage): Promise<NoticeQrMatch | null> {
  const bitmap = await createImageBitmap(image.blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, image.width, image.height);
    const result = decodeQrRaster({ data, width: image.width, height: image.height });
    if (!result) return null;
    const corners = result.corners.map((point) => toOriginalPoint(point, result.scale));
    return { data: result.data, corners: [corners[0], corners[1], corners[2]] };
  } finally {
    bitmap.close();
  }
}

/** 请求体用的 base64（不含 data: 前缀）；分块转换避免大图撑爆参数个数上限 */
export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 32768) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 32768));
  }
  return btoa(binary);
}
