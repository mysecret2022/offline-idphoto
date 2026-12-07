import { SelfieSegmentation, Results } from '@mediapipe/selfie_segmentation';
import { BgColorOption } from '../types';

export class RealtimeSegmenter {
  private segmenter: SelfieSegmentation | null = null;
  private isLoaded = false;
  private isProcessing = false;
  private lastProcessTime = 0;
  private targetFps = 15;
  private frameInterval = 1000 / 15; // 约 66.6ms 节流

  // 内部离线 256x256 降采样 Canvas 与可复用离屏复合 Canvas（避免每帧创建与销毁）
  private downsampleCanvas: HTMLCanvasElement;
  private downsampleCtx: CanvasRenderingContext2D | null;
  private maskWorkCanvas: HTMLCanvasElement;
  private maskWorkCtx: CanvasRenderingContext2D | null;
  private compositeCanvas: HTMLCanvasElement;
  private compositeCtx: CanvasRenderingContext2D | null;

  private onResultCallback?: (mask: ImageBitmap | HTMLCanvasElement, rawImage: HTMLVideoElement | HTMLCanvasElement) => void;

  constructor() {
    this.downsampleCanvas = document.createElement('canvas');
    this.downsampleCanvas.width = 256;
    this.downsampleCanvas.height = 256;
    this.downsampleCtx = this.downsampleCanvas.getContext('2d', { willReadFrequently: true });

    this.maskWorkCanvas = document.createElement('canvas');
    this.maskWorkCanvas.width = 256;
    this.maskWorkCanvas.height = 256;
    this.maskWorkCtx = this.maskWorkCanvas.getContext('2d', { willReadFrequently: true });

    this.compositeCanvas = document.createElement('canvas');
    this.compositeCtx = this.compositeCanvas.getContext('2d');
  }

  public async init(localAssetsPath: string = '/mediapipe/'): Promise<void> {
    if (this.isLoaded) return;

    try {
      this.segmenter = new SelfieSegmentation({
        locateFile: (file: string) => {
          // 本地无缝静态托管，绝对离线且无跨域限制
          return `/mediapipe/${file}`;
        }
      });

      this.segmenter.setOptions({
        modelSelection: 0, // 0: 256x256 轻量极速模型，适合实时预览
        selfieMode: false
      });

      this.segmenter.onResults((results: Results) => {
        this.isProcessing = false;
        if (this.onResultCallback && results.segmentationMask) {
          this.onResultCallback(results.segmentationMask as any, results.image as any);
        }
      });

      // 预热执行一次空初始化
      await this.segmenter.initialize();
      this.isLoaded = true;
      console.log('[RealtimeSegmenter] MediaPipe SelfieSegmentation 初始化成功');
    } catch (err) {
      console.warn('[RealtimeSegmenter] MediaPipe 初始化降级提示:', err);
      // 允许非阻塞降级
    }
  }

  public setOnResult(callback: (mask: ImageBitmap | HTMLCanvasElement, rawImage: HTMLVideoElement | HTMLCanvasElement) => void) {
    this.onResultCallback = callback;
  }

  /**
   * 提交视频帧进行节流分割计算
   */
  public async sendFrame(video: HTMLVideoElement): Promise<boolean> {
    if (!this.segmenter || !this.isLoaded) return false;

    const now = performance.now();
    if (now - this.lastProcessTime < this.frameInterval) {
      // 节流跳过，未达 15fps 时间窗
      return false;
    }

    if (this.isProcessing) {
      // 上一帧尚未完成，跳过以避免堆积卡顿
      return false;
    }

    this.lastProcessTime = now;
    this.isProcessing = true;

    try {
      // 降采样至 256x256 显著降低手机 GPU/CPU 功耗
      if (this.downsampleCtx) {
        this.downsampleCtx.drawImage(video, 0, 0, 256, 256);
        await this.segmenter.send({ image: this.downsampleCanvas });
        return true;
      }
    } catch (err) {
      this.isProcessing = false;
      console.error('[RealtimeSegmenter] sendFrame 错误:', err);
    }

    return false;
  }

  /**
   * 将分割 Mask 与所选底色实时复合渲染到目标 Canvas
   */
  public renderComposite(
    targetCanvas: HTMLCanvasElement,
    rawSource: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
    mask: ImageBitmap | HTMLCanvasElement,
    bg: BgColorOption,
    mirror: boolean = false
  ) {
    const ctx = targetCanvas.getContext('2d');
    if (!ctx) return;

    const w = targetCanvas.width;
    const h = targetCanvas.height;

    ctx.save();
    if (mirror) {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }

    // 1. 绘制指定证件照底色
    ctx.clearRect(0, 0, w, h);
    if (bg.isGradient && bg.gradientStops) {
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, bg.gradientStops[0]);
      grad.addColorStop(1, bg.gradientStops[1]);
      ctx.fillStyle = grad;
    } else {
      ctx.fillStyle = bg.value || '#FFFFFF';
    }
    ctx.fillRect(0, 0, w, h);

    // 2. 离屏绘制扣出的人像 (将 WebGL 蒙版转换为真正 Alpha 通道并与人物复合)
    if (this.maskWorkCtx && this.compositeCtx) {
      if (this.compositeCanvas.width !== w || this.compositeCanvas.height !== h) {
        this.compositeCanvas.width = w;
        this.compositeCanvas.height = h;
      }

      // 严格等比居中裁剪 (Cover) 填充，防止手机摄像头 16:9 视频在证件照比例画布中变形拉伸
      const sW = (rawSource as any).videoWidth || (rawSource as any).naturalWidth || (rawSource as any).width || w;
      const sH = (rawSource as any).videoHeight || (rawSource as any).naturalHeight || (rawSource as any).height || h;
      const scale = Math.max(w / sW, h / sH);
      const sw = w / scale;
      const sh = h / scale;
      const sx = (sW - sw) / 2;
      const sy = (sH - sh) / 2;

      // 计算 256x256 蒙版自身的 Cover 裁剪坐标，避免直接用原视频坐标裁剪蒙版导致错位
      const maskW = (mask as any).width || 256;
      const maskH = (mask as any).height || 256;
      const mScale = Math.max(w / maskW, h / maskH);
      const msw = w / mScale;
      const msh = h / mScale;
      const msx = (maskW - msw) / 2;
      const msy = (maskH - msh) / 2;

      // 在 256x256 轻量画布上将灰度蒙版转为 Alpha 通道（像素数仅为全画布的 1/16~1/30）
      this.maskWorkCtx.clearRect(0, 0, 256, 256);
      this.maskWorkCtx.drawImage(mask, msx, msy, msw, msh, 0, 0, 256, 256);
      const mData = this.maskWorkCtx.getImageData(0, 0, 256, 256);
      const d = mData.data;
      for (let i = 0; i < d.length; i += 4) {
        d[i + 3] = d[i];
      }
      this.maskWorkCtx.putImageData(mData, 0, 0);

      // 复合到目标尺寸离屏画布并使用 source-in 保留人像区域
      const cCtx = this.compositeCtx;
      cCtx.globalCompositeOperation = 'source-over';
      cCtx.clearRect(0, 0, w, h);
      cCtx.drawImage(this.maskWorkCanvas, 0, 0, 256, 256, 0, 0, w, h);
      cCtx.globalCompositeOperation = 'source-in';
      cCtx.drawImage(rawSource, sx, sy, sw, sh, 0, 0, w, h);
      cCtx.globalCompositeOperation = 'source-over';

      ctx.drawImage(this.compositeCanvas, 0, 0, w, h);
    }

    ctx.restore();
  }

  public destroy() {
    if (this.segmenter) {
      this.segmenter.close();
      this.segmenter = null;
    }
    this.isLoaded = false;
  }
}
