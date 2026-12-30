import * as mpFaceDetection from '@mediapipe/face_detection';
import type { Detection, Results } from '@mediapipe/face_detection';
import { PhotoSpec } from '../types';

export interface AlignmentResult {
  scale: number;
  x: number;
  y: number;
  rotation: number; // 自动扶正角度（度），顺时针为正
  headTopY: number;
  chinY: number;
  headCenterX: number;
  headHeight: number;
  success: boolean;
  method?: 'face-detector' | 'silhouette' | 'fallback';
}

interface FaceDetectorRunner {
  detect(input: HTMLCanvasElement): Promise<Detection | null>;
}

let detectorRunnerPromise: Promise<FaceDetectorRunner | null> | null = null;

function resolveFaceDetectionCtor(): typeof mpFaceDetection.FaceDetection | null {
  const mod = mpFaceDetection as any;
  const ctor =
    mod.FaceDetection ||
    mod.default?.FaceDetection ||
    (typeof window !== 'undefined' ? (window as any).FaceDetection : null);
  return typeof ctor === 'function' ? ctor : null;
}

async function getFaceDetectorRunner(): Promise<FaceDetectorRunner | null> {
  if (detectorRunnerPromise) return detectorRunnerPromise;

  detectorRunnerPromise = (async () => {
    try {
      const FaceDetectionCtor = resolveFaceDetectionCtor();
      if (!FaceDetectionCtor) {
        return null;
      }

      const detector = new FaceDetectionCtor({
        locateFile: (file: string) => `/mediapipe-face/${file}`
      });

      detector.setOptions({
        model: 'short',
        minDetectionConfidence: 0.5
      });

      let pendingResolve: ((res: Results) => void) | null = null;
      detector.onResults((results: Results) => {
        if (pendingResolve) {
          const fn = pendingResolve;
          pendingResolve = null;
          fn(results);
        }
      });

      await detector.initialize();

      const runner: FaceDetectorRunner = {
        detect: (input: HTMLCanvasElement) => {
          return new Promise<Detection | null>((resolve) => {
            const timer = setTimeout(() => {
              pendingResolve = null;
              resolve(null);
            }, 4000);

            pendingResolve = (results: Results) => {
              clearTimeout(timer);
              const list = results?.detections || [];
              if (list.length === 0) {
                resolve(null);
                return;
              }
              // 选取面积最大的人脸作为主人物
              let best = list[0];
              let bestArea = (best.boundingBox?.width || 0) * (best.boundingBox?.height || 0);
              for (let i = 1; i < list.length; i++) {
                const area = (list[i].boundingBox?.width || 0) * (list[i].boundingBox?.height || 0);
                if (area > bestArea) {
                  bestArea = area;
                  best = list[i];
                }
              }
              resolve(best);
            };

            detector.send({ image: input }).catch(() => {
              clearTimeout(timer);
              pendingResolve = null;
              resolve(null);
            });
          });
        }
      };

      return runner;
    } catch (err) {
      console.warn('[FaceAlignment] MediaPipe FaceDetection 初始化失败，将使用轮廓兜底:', err);
      detectorRunnerPromise = null;
      return null;
    }
  })();

  return detectorRunnerPromise;
}

/**
 * 在原图坐标空间下计算带旋转角的人像对齐平移量
 * 渲染时以图片中心 (imgW*scale/2, imgH*scale/2) 为旋转锚点
 */
function computeRotatedTransform(
  imgW: number,
  imgH: number,
  headCenterX: number,
  headTopY: number,
  scale: number,
  rotationDeg: number,
  targetCenterX: number,
  targetTopMarginPx: number
): { x: number; y: number } {
  const rad = (rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const halfW = imgW / 2;
  const halfH = imgH / 2;

  // 人脸中心点（水平居中基准）
  const dxCenter = (headCenterX - halfW) * scale;
  const dyTop = (headTopY - halfH) * scale;

  // 旋转后点相对于图片绘制中心的偏移
  const rotCenterX = dxCenter * cos - dyTop * sin;
  const rotTopY = dxCenter * sin + dyTop * cos;

  const optimalX = targetCenterX - (imgW * scale) / 2 - rotCenterX;
  const optimalY = targetTopMarginPx - (imgH * scale) / 2 - rotTopY;

  return {
    x: Math.round(optimalX),
    y: Math.round(optimalY)
  };
}

/**
 * 扫描透明抠图蒙版的发顶 Y 坐标（原图坐标系）
 */
function detectHairTopFromCutout(
  cutoutDrawable: CanvasImageSource,
  imgW: number,
  imgH: number,
  faceCenterX: number,
  faceWidth: number
): number | null {
  const scanW = 200;
  const scanH = Math.max(10, Math.round((imgH / imgW) * scanW));
  const smallCanvas = document.createElement('canvas');
  smallCanvas.width = scanW;
  smallCanvas.height = scanH;
  const sCtx = smallCanvas.getContext('2d', { willReadFrequently: true });
  if (!sCtx) return null;

  sCtx.drawImage(cutoutDrawable, 0, 0, scanW, scanH);
  const data = sCtx.getImageData(0, 0, scanW, scanH).data;

  const scaleToSmall = scanW / imgW;
  const searchMinX = Math.max(0, Math.floor((faceCenterX - faceWidth * 0.75) * scaleToSmall));
  const searchMaxX = Math.min(scanW - 1, Math.ceil((faceCenterX + faceWidth * 0.75) * scaleToSmall));

  for (let y = 0; y < scanH; y++) {
    let count = 0;
    for (let x = searchMinX; x <= searchMaxX; x++) {
      if (data[(y * scanW + x) * 4 + 3] > 45) {
        count++;
      }
    }
    if (count >= 4) {
      return y * (imgW / scanW);
    }
  }
  return null;
}

/**
 * AI 智能人像五官检测与黄金比例自动对齐算法（支持双眼歪头自动扶正）
 * 优先使用端侧轻量 MediaPipe FaceDetection（约 229KB），失败时无缝降级至轮廓检测。
 * 依据中国国家标准 (GB/T 37048、二代身份证 GA461—2004、护照与国考标准)：
 * - 居民身份证：头部占相片高度 2/3，头顶留白约 7.5%
 * - 常规证件照：头顶留白约 8.5%，头部高度（发顶至下巴）占画面高约 58%
 * - 双眼水平扶正，人脸中轴线严格居中 (50%)
 */
export async function computeGoldenRatioAlignment(
  sourceImageOrCanvas: HTMLImageElement | HTMLCanvasElement,
  cutoutCanvasOrBlob: HTMLCanvasElement | HTMLImageElement | ImageBitmap | Blob,
  spec: PhotoSpec
): Promise<AlignmentResult> {
  const imgW = (sourceImageOrCanvas as any).naturalWidth || sourceImageOrCanvas.width;
  const imgH = (sourceImageOrCanvas as any).naturalHeight || sourceImageOrCanvas.height;
  const fallbackScale = Math.max(spec.widthPx / imgW, spec.heightPx / imgH) * 1.05;
  const fallbackResult: AlignmentResult = {
    scale: fallbackScale,
    x: (spec.widthPx - imgW * fallbackScale) / 2,
    y: (spec.heightPx - imgH * fallbackScale) * 0.42,
    rotation: 0,
    headTopY: 0,
    chinY: imgH * 0.6,
    headCenterX: imgW / 2,
    headHeight: imgH * 0.6,
    success: false,
    method: 'fallback'
  };

  let createdBitmap: ImageBitmap | null = null;
  try {
    // 1. 获取抠图人像的绘制源（用于精确发顶定位及兜底轮廓扫描）
    let cutoutDrawable: CanvasImageSource;
    if (cutoutCanvasOrBlob instanceof Blob) {
      try {
        createdBitmap = await createImageBitmap(cutoutCanvasOrBlob);
        cutoutDrawable = createdBitmap;
      } catch {
        const objUrl = URL.createObjectURL(cutoutCanvasOrBlob);
        cutoutDrawable = await new Promise<HTMLImageElement>((resolve, reject) => {
          const img = new Image();
          img.onload = () => {
            URL.revokeObjectURL(objUrl);
            resolve(img);
          };
          img.onerror = (err) => {
            URL.revokeObjectURL(objUrl);
            reject(err);
          };
          img.src = objUrl;
        });
      }
    } else {
      cutoutDrawable = cutoutCanvasOrBlob;
    }

    const isIdCard = spec.id === 'spec_id_card' || spec.name.includes('身份证');
    const targetTopMarginPx = spec.heightPx * (isIdCard ? 0.075 : 0.085);
    const targetHeadHeightPx = spec.heightPx * (isIdCard ? (2 / 3) : 0.58);
    const targetCenterX = spec.widthPx * 0.5;

    // 2. 优先尝试端侧轻量 MediaPipe 人脸关键点检测（双眼定位 + 歪头自动扶正）
    const detector = await getFaceDetectorRunner();
    if (detector) {
      const maxDetectSide = 640;
      const detectScale = Math.min(1, maxDetectSide / Math.max(imgW, imgH));
      const detectCanvas = document.createElement('canvas');
      detectCanvas.width = Math.max(64, Math.round(imgW * detectScale));
      detectCanvas.height = Math.max(64, Math.round(imgH * detectScale));
      const dCtx = detectCanvas.getContext('2d');
      if (dCtx) {
        dCtx.drawImage(sourceImageOrCanvas, 0, 0, detectCanvas.width, detectCanvas.height);
        const detection = await detector.detect(detectCanvas);

        if (detection && detection.boundingBox) {
          const bb = detection.boundingBox;
          const faceBoxW = bb.width * imgW;
          const faceBoxH = bb.height * imgH;
          const faceCenterX = bb.xCenter * imgW;
          const faceTopY = (bb.yCenter - bb.height / 2) * imgH;
          const faceBottomY = (bb.yCenter + bb.height / 2) * imgH;

          // 提取双眼关键点计算歪头扶正角（landmarks[0]=右眼, landmarks[1]=左眼）
          let rotationDeg = 0;
          let refinedCenterX = faceCenterX;
          if (detection.landmarks && detection.landmarks.length >= 2) {
            const p0 = { x: detection.landmarks[0].x * imgW, y: detection.landmarks[0].y * imgH };
            const p1 = { x: detection.landmarks[1].x * imgW, y: detection.landmarks[1].y * imgH };
            const leftOnImage = p0.x <= p1.x ? p0 : p1;
            const rightOnImage = p0.x <= p1.x ? p1 : p0;
            const dx = rightOnImage.x - leftOnImage.x;
            const dy = rightOnImage.y - leftOnImage.y;

            if (dx > faceBoxW * 0.15) {
              const tiltDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
              const correctionDeg = -tiltDeg;
              if (Math.abs(correctionDeg) >= 0.8 && Math.abs(correctionDeg) <= 20) {
                rotationDeg = Math.round(correctionDeg * 10) / 10;
              }
              // 用双眼水平中点与人脸框中心融合，更抗侧发干扰
              const eyesCenterX = (leftOnImage.x + rightOnImage.x) / 2;
              refinedCenterX = eyesCenterX * 0.65 + faceCenterX * 0.35;
            }
          }

          // 结合抠图发顶与人脸框估算真实头顶（MediaPipe 人脸框上缘通常位于眉额附近，头发需向上外推约 0.38*faceBoxH）
          const estimatedHairTopY = Math.max(0, faceTopY - faceBoxH * 0.38);
          const cutoutHairTopY = detectHairTopFromCutout(cutoutDrawable, imgW, imgH, refinedCenterX, faceBoxW);

          let origTopY = estimatedHairTopY;
          if (
            cutoutHairTopY !== null &&
            cutoutHairTopY < faceTopY &&
            cutoutHairTopY >= faceTopY - faceBoxH * 0.85
          ) {
            origTopY = cutoutHairTopY;
          }

          // MediaPipe 人脸框底边略高于或贴近下巴，微调 +0.06*faceBoxH 得到精准下巴位置
          const origChinY = Math.min(imgH, faceBottomY + faceBoxH * 0.06);
          const origHeadHeight = Math.max(origChinY - origTopY, faceBoxH * 1.25, imgH * 0.22);

          const optimalScale = targetHeadHeightPx / origHeadHeight;
          const pos = computeRotatedTransform(
            imgW,
            imgH,
            refinedCenterX,
            origTopY,
            optimalScale,
            rotationDeg,
            targetCenterX,
            targetTopMarginPx
          );

          return {
            scale: Math.round(optimalScale * 1000) / 1000,
            x: pos.x,
            y: pos.y,
            rotation: rotationDeg,
            headTopY: origTopY,
            chinY: origChinY,
            headCenterX: refinedCenterX,
            headHeight: origHeadHeight,
            success: true,
            method: 'face-detector'
          };
        }
      }
    }

    // 3. 兜底算法：降采样到 200px 宽度扫描抠图轮廓与肤色分布
    const scanW = 200;
    const scanH = Math.max(10, Math.round((imgH / imgW) * scanW));
    const smallCanvas = document.createElement('canvas');
    smallCanvas.width = scanW;
    smallCanvas.height = scanH;
    const sCtx = smallCanvas.getContext('2d', { willReadFrequently: true });
    if (!sCtx) return fallbackResult;

    sCtx.drawImage(cutoutDrawable, 0, 0, scanW, scanH);
    const imgData = sCtx.getImageData(0, 0, scanW, scanH);
    const data = imgData.data;

    let topY = -1;
    let topX = scanW / 2;
    for (let y = 0; y < scanH; y++) {
      let rowCount = 0;
      let sumX = 0;
      for (let x = 0; x < scanW; x++) {
        const alpha = data[(y * scanW + x) * 4 + 3];
        if (alpha > 45) {
          rowCount++;
          sumX += x;
        }
      }
      if (rowCount >= 4) {
        topY = y;
        topX = sumX / rowCount;
        break;
      }
    }

    if (topY === -1 || topY >= scanH * 0.8) {
      return fallbackResult;
    }

    const widths: { y: number; width: number; centerX: number }[] = [];
    const skinYList: number[] = [];
    const skinXList: number[] = [];

    for (let y = topY; y < scanH; y++) {
      let minX = scanW;
      let maxX = -1;
      const rowSkinXs: number[] = [];

      for (let x = 0; x < scanW; x++) {
        const idx = (y * scanW + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const alpha = data[idx + 3];

        if (alpha > 45) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;

          if (alpha > 70 && r > 50 && g > 35 && b > 20 && r > g && g >= b - 15 && (r - g) > 6 && (r - b) > 10) {
            rowSkinXs.push(x);
          }
        }
      }

      if (maxX >= minX) {
        const rowWidth = maxX - minX;
        const centerX = (minX + maxX) / 2;
        widths.push({ y, width: rowWidth, centerX });

        if (rowSkinXs.length >= 3) {
          for (const sx of rowSkinXs) {
            if (Math.abs(sx - centerX) < rowWidth * 0.45) {
              skinYList.push(y);
              skinXList.push(sx);
            }
          }
        }
      }
    }

    if (widths.length < 15) {
      return fallbackResult;
    }

    const smoothWs = widths.map((_, idx) => {
      let sum = 0;
      let count = 0;
      for (let k = Math.max(0, idx - 2); k <= Math.min(widths.length - 1, idx + 2); k++) {
        sum += widths[k].width;
        count++;
      }
      return sum / count;
    });

    const upperLimit = Math.max(5, Math.min(widths.length, Math.round(widths.length * 0.40)));
    let maxHeadWidthIdx = 0;
    let maxHeadWidth = 0;
    for (let i = 0; i < upperLimit; i++) {
      if (smoothWs[i] > maxHeadWidth) {
        maxHeadWidth = smoothWs[i];
        maxHeadWidthIdx = i;
      }
    }

    let chinIdx = maxHeadWidthIdx;
    let minNeckWidth = maxHeadWidth;
    let foundNeckValley = false;

    for (let i = maxHeadWidthIdx; i < Math.min(widths.length, Math.round(widths.length * 0.65)); i++) {
      if (smoothWs[i] < minNeckWidth) {
        minNeckWidth = smoothWs[i];
        chinIdx = i;
      } else if (smoothWs[i] > minNeckWidth * 1.10 && (i - chinIdx) >= 3) {
        foundNeckValley = true;
        break;
      }
    }

    if (!foundNeckValley) {
      chinIdx = Math.round(widths.length * 0.45);
    }

    const chinY_small = widths[chinIdx]?.y || (topY + (scanH - topY) * 0.45);

    let headCenter_small = topX;
    if (skinXList.length > 10) {
      skinXList.sort((a, b) => a - b);
      headCenter_small = skinXList[Math.floor(skinXList.length / 2)];
    } else {
      const headCenters = widths.slice(0, Math.max(1, chinIdx)).map(w => w.centerX).sort((a, b) => a - b);
      headCenter_small = headCenters[Math.floor(headCenters.length / 2)] || topX;
    }

    const scaleToOrig = imgW / scanW;
    const origTopY = topY * scaleToOrig;
    const origChinY = chinY_small * scaleToOrig;
    const origHeadCenterX = headCenter_small * scaleToOrig;
    const origHeadHeight = Math.max(origChinY - origTopY, imgH * 0.25);

    const optimalScale = targetHeadHeightPx / origHeadHeight;
    const optimalX = targetCenterX - (origHeadCenterX * optimalScale);
    const optimalY = targetTopMarginPx - (origTopY * optimalScale);

    return {
      scale: Math.round(optimalScale * 1000) / 1000,
      x: Math.round(optimalX),
      y: Math.round(optimalY),
      rotation: 0,
      headTopY: origTopY,
      chinY: origChinY,
      headCenterX: origHeadCenterX,
      headHeight: origHeadHeight,
      success: true,
      method: 'silhouette'
    };
  } catch (e) {
    console.warn('[FaceAlignment] 自动对齐计算异常，采用兜底对齐:', e);
    return fallbackResult;
  } finally {
    createdBitmap?.close();
  }
}
