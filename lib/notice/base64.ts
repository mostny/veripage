/**
 * Blob → base64（不含 data: 前缀），请求体用。
 * 单独成模块：扫描页只需要这一段，不该为此把二维码解码库打进页面包。
 */
export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  // 分块转换：String.fromCharCode 的参数个数有上限，大图一次传完会栈溢出
  for (let index = 0; index < bytes.length; index += 32768) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 32768));
  }
  return btoa(binary);
}
