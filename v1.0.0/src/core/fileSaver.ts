import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';

export interface SaveImageResult {
  success: boolean;
  native: boolean;
  location?: string;
  message: string;
}

function sanitizeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, '_');
}

function blobToBase64Data(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      if (commaIdx === -1) {
        reject(new Error('无法将图片转换为 Base64 数据'));
        return;
      }
      resolve(result.slice(commaIdx + 1));
    };
    reader.onerror = () => reject(reader.error || new Error('读取图片 Blob 失败'));
    reader.readAsDataURL(blob);
  });
}

function triggerWebDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * 跨平台图片保存：
 * - Capacitor Android/iOS 原生环境：通过 @capacitor/filesystem 直接写入系统 Pictures/OfflineIDPhoto 或 Documents/OfflineIDPhoto
 * - 浏览器 Web 环境：通过 <a download> 触发下载
 */
export async function saveImageBlob(blob: Blob, rawFileName: string): Promise<SaveImageResult> {
  const fileName = sanitizeFileName(rawFileName);

  if (Capacitor.isNativePlatform()) {
    try {
      const base64Data = await blobToBase64Data(blob);
      const stamp = new Date()
        .toISOString()
        .replace(/\D/g, '')
        .slice(0, 14);
      const dotIdx = fileName.lastIndexOf('.');
      const uniqueName =
        dotIdx > 0
          ? `${fileName.slice(0, dotIdx)}_${stamp}${fileName.slice(dotIdx)}`
          : `${fileName}_${stamp}`;

      try {
        await Filesystem.requestPermissions();
      } catch {
        // Android 13+ 或已授权场景可能抛异常，继续尝试写入
      }

      // 优先写入公共相册目录 Pictures/OfflineIDPhoto
      try {
        const path = `Pictures/OfflineIDPhoto/${uniqueName}`;
        await Filesystem.writeFile({
          path,
          data: base64Data,
          directory: Directory.ExternalStorage,
          recursive: true
        });
        return {
          success: true,
          native: true,
          location: path,
          message: `已保存至相册目录：${path}`
        };
      } catch {
        // 若受 Android Scoped Storage 限制，回退至 Documents/OfflineIDPhoto
        const fallbackPath = `OfflineIDPhoto/${uniqueName}`;
        await Filesystem.writeFile({
          path: fallbackPath,
          data: base64Data,
          directory: Directory.Documents,
          recursive: true
        });
        return {
          success: true,
          native: true,
          location: `Documents/${fallbackPath}`,
          message: `已保存至文档目录：Documents/${fallbackPath}`
        };
      }
    } catch (err) {
      console.warn('[FileSaver] 原生写入失败，回退 Web 下载:', err);
      triggerWebDownload(blob, fileName);
      return {
        success: true,
        native: false,
        message: `已触发下载：${fileName}`
      };
    }
  }

  triggerWebDownload(blob, fileName);
  return {
    success: true,
    native: false,
    message: `已开始下载：${fileName}`
  };
}
