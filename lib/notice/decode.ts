/**
 * 通知截图的二维码解码（纯函数：像素 → 内容）
 *
 * 浏览器（首页截图入口）与 Node（离线冒烟、评测运行器）共用同一份逻辑：
 * 调用方负责把图片解码成 RGBA 像素，这里只做逐级缩放尝试与 jsQR 调用，
 * 保证「测试里解码通过的图片」和「页面上解码的是同一段代码」。
 *
 * 取舍：
 *   - 逐级按 1 / 2⁻¹ / 2⁻² 缩放尝试：截图里的二维码有大有小，jsQR 在模块尺寸适中时最稳；
 *     命中即返回，返回值里的 scale 记录实际命中的缩放。
 *   - 一次只取一个二维码（jsQR 每次只返回找到的第一个）。
 *   - 只解码，不访问网络、不判断内容好坏；二维码里的链接是否可以送检由 qrContentToUrl 判定，
 *     真正的访问边界检查仍在服务端的链接检测里做。
 */
import jsQR from "jsqr";

export interface QrPoint {
  x: number;
  y: number;
}

export interface QrDecodeResult {
  /** 二维码里的原始内容 */
  data: string;
  /** 三个定位角在「传入像素」坐标系中的位置：左上、右上、左下 */
  corners: [QrPoint, QrPoint, QrPoint];
  /** 实际命中的缩放（1 = 原始像素） */
  scale: number;
}

/** 纯函数接口只接受可序列化字段，避免调用方传入 canvas 之类的宿主对象 */
export interface Raster {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

const SCALES = [1, 0.5, 0.25] as const;
/** 最小的二维码是 21×21 个模块；比这还小的位图没有必要尝试 */
const MIN_RASTER_EDGE = 21;

/** 2 的整数次幂盒式降采样（相邻像素取平均），不依赖 canvas，浏览器与 Node 结果一致 */
export function downscaleRaster(raster: Raster, factor: number): Raster {
  const f = Math.max(2, Math.round(factor));
  const width = Math.floor(raster.width / f);
  const height = Math.floor(raster.height / f);
  const data = new Uint8ClampedArray(width * height * 4);
  const sampleCount = f * f;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let dy = 0; dy < f; dy += 1) {
        let offset = ((y * f + dy) * raster.width + x * f) * 4;
        for (let dx = 0; dx < f; dx += 1) {
          r += raster.data[offset];
          g += raster.data[offset + 1];
          b += raster.data[offset + 2];
          a += raster.data[offset + 3];
          offset += 4;
        }
      }
      const target = (y * width + x) * 4;
      data[target] = r / sampleCount;
      data[target + 1] = g / sampleCount;
      data[target + 2] = b / sampleCount;
      data[target + 3] = a / sampleCount;
    }
  }
  return { data, width, height };
}

/** 在一张位图里找一个二维码；找不到返回 null，不抛异常 */
export function decodeQrRaster(raster: Raster): QrDecodeResult | null {
  if (raster.width < MIN_RASTER_EDGE || raster.height < MIN_RASTER_EDGE) return null;
  if (raster.data.length < raster.width * raster.height * 4) return null;
  for (const scale of SCALES) {
    const target = scale === 1 ? raster : downscaleRaster(raster, Math.round(1 / scale));
    if (target.width < MIN_RASTER_EDGE || target.height < MIN_RASTER_EDGE) break;
    const code = jsQR(target.data, target.width, target.height, { inversionAttempts: "attemptBoth" });
    if (code) {
      const { topLeftCorner, topRightCorner, bottomLeftCorner } = code.location;
      return {
        data: code.data,
        corners: [
          { x: topLeftCorner.x, y: topLeftCorner.y },
          { x: topRightCorner.x, y: topRightCorner.y },
          { x: bottomLeftCorner.x, y: bottomLeftCorner.y },
        ],
        scale,
      };
    }
  }
  return null;
}

/** 把某个缩放下的坐标换算回原始像素坐标（预览图上标出二维码位置用） */
export function toOriginalPoint(point: QrPoint, scale: number): QrPoint {
  return scale === 1 ? { x: point.x, y: point.y } : { x: point.x / scale, y: point.y / scale };
}

export type QrUrlResult =
  | { ok: true; url: string; host: string }
  | { ok: false; reason: "empty" | "not-web-link" | "unresolvable" };

/**
 * 二维码内容能否作为待核验链接送检。
 * 只接受 http/https 与「长得像域名」的内容；微信、Wi-Fi、纯文字等其它二维码如实说明不能送检。
 * 这里不做任何安全判断：链接是否允许访问由服务端链接检测的访问边界决定。
 */
export function qrContentToUrl(content: string): QrUrlResult {
  const trimmed = content.trim();
  if (trimmed.length === 0) return { ok: false, reason: "empty" };
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, reason: "unresolvable" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, reason: "not-web-link" };
  // 与首页输入框同一口径：必须是一个带点的域名，不接受 localhost / 单标签主机
  if (!parsed.hostname.includes(".") || parsed.username || parsed.password) return { ok: false, reason: "not-web-link" };
  return { ok: true, url: parsed.href, host: parsed.hostname };
}
