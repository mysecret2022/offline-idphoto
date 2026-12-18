import { TrayItem, PaperSpec, PrintPackingOptions, PlacedPhoto } from '../types';
import { mmToPx } from './specs';
import { injectDpiToJpegBlob } from './dpiWriter';

export interface PackedPage {
  pageIndex: number;
  canvas: HTMLCanvasElement;
  placedCount: number;
}

interface ItemInstance {
  id: number;
  item: TrayItem;
  w: number;
  h: number;
  canvas: HTMLCanvasElement;
}

interface PlacedCandidate {
  inst: ItemInstance;
  x: number;
  y: number;
  drawW: number;
  drawH: number;
  rotated: boolean;
}

type PackingStrategy = 'upright' | 'rotated' | 'mixed-compact' | 'mixed-tall';

export class PrintPackingEngine {
  /**
   * 将托盘照片根据张数展开并执行智能二维排版（支持 90° 自动旋转混排与整版居中）
   */
  public static async generatePrintPages(
    items: TrayItem[],
    options: PrintPackingOptions
  ): Promise<PackedPage[]> {
    const {
      paper,
      marginMm = 5,
      gapMm = 3,
      showCutLines = true,
      showFootnote = true,
      allowRotate = true
    } = options;

    const paperW = paper.widthPx;
    const paperH = paper.heightPx;
    const marginPx = mmToPx(marginMm);
    const gapPx = mmToPx(gapMm);

    // 1. 展开所有待印实例
    const instances: ItemInstance[] = [];
    let nextId = 0;
    for (const item of items) {
      if (item.printCount <= 0) continue;
      // 预先合成一张带有该照片所选底色与尺寸的标准 Canvas
      const photoCanvas = await this.renderItemToCanvas(item);
      for (let i = 0; i < item.printCount; i++) {
        instances.push({
          id: nextId++,
          item,
          w: item.spec.widthPx,
          h: item.spec.heightPx,
          canvas: photoCanvas
        });
      }
    }

    if (instances.length === 0) {
      return [];
    }

    const rowGapPx = showFootnote ? Math.max(gapPx, 36) : gapPx;
    const usableW = paperW - marginPx * 2;
    const usableH = paperH - marginPx * 2;

    // 2. 逐页择优货架二维装箱排版 (评估直立、全旋转与混合旋转策略)
    const pages: PackedPage[] = [];
    let remaining = [...instances];
    const strategies: PackingStrategy[] = allowRotate
      ? ['upright', 'rotated', 'mixed-compact', 'mixed-tall']
      : ['upright'];

    while (remaining.length > 0) {
      const pageIndex = pages.length + 1;
      const pageCanvas = document.createElement('canvas');
      pageCanvas.width = paperW;
      pageCanvas.height = paperH;
      const ctx = pageCanvas.getContext('2d');
      if (!ctx) break;

      // 填充纯白纸张底色
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, paperW, paperH);

      let bestPlaced: PlacedCandidate[] = [];
      let bestScore = -1;

      for (const strategy of strategies) {
        const candidate = this.packSinglePage(remaining, usableW, usableH, gapPx, rowGapPx, strategy);
        if (candidate.length === 0) continue;

        // 优先放置更多张数；张数相同时优先总面积更大、外接矩形更紧凑
        const area = candidate.reduce((sum, p) => sum + p.drawW * p.drawH, 0);
        const maxX = Math.max(...candidate.map(p => p.x + p.drawW));
        const maxY = Math.max(...candidate.map(p => p.y + p.drawH));
        const compactness = area / Math.max(1, maxX * maxY);
        const score = candidate.length * 1000000 + compactness * 1000;

        if (score > bestScore) {
          bestScore = score;
          bestPlaced = candidate;
        }
      }

      // 如果一个都放不下（单张尺寸比可用区域还大），强制放置第一张防死循环
      if (bestPlaced.length === 0) {
        const inst = remaining[0];
        const canFitRotated = allowRotate && inst.h <= usableW && inst.w <= usableH;
        const rotated = canFitRotated;
        const rawW = rotated ? inst.h : inst.w;
        const rawH = rotated ? inst.w : inst.h;
        const scale = Math.min(1, usableW / rawW, usableH / rawH);
        const drawW = Math.round(rawW * scale);
        const drawH = Math.round(rawH * scale);
        const offsetX = Math.round((paperW - drawW) / 2);
        const offsetY = Math.round((paperH - drawH) / 2);

        this.drawPlacedPhoto(ctx, inst, offsetX, offsetY, drawW, drawH, rotated);
        if (showCutLines) {
          this.drawCropCrossMarks(ctx, offsetX, offsetY, drawW, drawH, options.cutLineOffsetPx || 4, options.cutLineLengthPx || 14);
        }
        if (showFootnote) {
          this.drawFootnote(ctx, inst.item, offsetX, offsetY, drawW, drawH);
        }

        remaining = remaining.slice(1);
        pages.push({ pageIndex, canvas: pageCanvas, placedCount: 1 });
        continue;
      }

      // 3. 整版水平 + 垂直居中偏移计算
      const blockW = Math.max(...bestPlaced.map(p => p.x + p.drawW));
      const blockH = Math.max(...bestPlaced.map(p => p.y + p.drawH));
      const footnoteExtraH = showFootnote ? 24 : 0;

      const offsetX = Math.max(marginPx, Math.round((paperW - blockW) / 2));
      const offsetY = Math.max(
        marginPx,
        Math.round((paperH - (blockH + footnoteExtraH)) / 2)
      );

      for (const p of bestPlaced) {
        const px = offsetX + p.x;
        const py = offsetY + p.y;

        this.drawPlacedPhoto(ctx, p.inst, px, py, p.drawW, p.drawH, p.rotated);

        if (showCutLines) {
          this.drawCropCrossMarks(
            ctx,
            px,
            py,
            p.drawW,
            p.drawH,
            options.cutLineOffsetPx || 4,
            options.cutLineLengthPx || 12
          );
        }

        if (showFootnote) {
          this.drawFootnote(ctx, p.inst.item, px, py, p.drawW, p.drawH);
        }
      }

      const placedIds = new Set(bestPlaced.map(p => p.inst.id));
      remaining = remaining.filter(inst => !placedIds.has(inst.id));

      pages.push({
        pageIndex,
        canvas: pageCanvas,
        placedCount: bestPlaced.length
      });
    }

    return pages;
  }

  /**
   * 单页货架装箱模拟（纯坐标计算，支持直立/全旋转/混合旋转）
   */
  private static packSinglePage(
    instances: ItemInstance[],
    usableW: number,
    usableH: number,
    gapPx: number,
    rowGapPx: number,
    strategy: PackingStrategy
  ): PlacedCandidate[] {
    const sorted = [...instances];
    if (strategy === 'upright') {
      sorted.sort((a, b) => b.h - a.h || b.w - a.w);
    } else if (strategy === 'rotated') {
      sorted.sort((a, b) => {
        const ah = a.w !== a.h ? a.w : a.h;
        const bh = b.w !== b.h ? b.w : b.h;
        return bh - ah || b.h - a.h;
      });
    } else {
      sorted.sort((a, b) => Math.max(b.w, b.h) - Math.max(a.w, a.h) || b.w * b.h - a.w * a.h);
    }

    const placed: PlacedCandidate[] = [];
    let currentX = 0;
    let currentY = 0;
    let currentRowHeight = 0;

    for (const inst of sorted) {
      const orient = this.chooseOrientation(
        inst,
        usableW,
        usableH,
        currentX,
        currentY,
        currentRowHeight,
        rowGapPx,
        strategy
      );

      if (!orient) {
        // 当前页已无法容纳该实例，继续尝试后续更小规格的实例（或结束）
        continue;
      }

      const { drawW, drawH, rotated, newRow } = orient;
      if (newRow) {
        currentX = 0;
        currentY += currentRowHeight + rowGapPx;
        currentRowHeight = 0;
      }

      placed.push({
        inst,
        x: currentX,
        y: currentY,
        drawW,
        drawH,
        rotated
      });

      currentRowHeight = Math.max(currentRowHeight, drawH);
      currentX += drawW + gapPx;
    }

    return placed;
  }

  /**
   * 为单个实例选择在当前行或新行中的最优朝向
   */
  private static chooseOrientation(
    inst: ItemInstance,
    usableW: number,
    usableH: number,
    currentX: number,
    currentY: number,
    currentRowHeight: number,
    rowGapPx: number,
    strategy: PackingStrategy
  ): { drawW: number; drawH: number; rotated: boolean; newRow: boolean } | null {
    const canRotate = inst.w !== inst.h;
    const candidates: { drawW: number; drawH: number; rotated: boolean }[] = [];

    if (strategy === 'upright') {
      candidates.push({ drawW: inst.w, drawH: inst.h, rotated: false });
    } else if (strategy === 'rotated') {
      candidates.push(
        canRotate
          ? { drawW: inst.h, drawH: inst.w, rotated: true }
          : { drawW: inst.w, drawH: inst.h, rotated: false }
      );
    } else {
      candidates.push({ drawW: inst.w, drawH: inst.h, rotated: false });
      if (canRotate) {
        candidates.push({ drawW: inst.h, drawH: inst.w, rotated: true });
      }
    }

    // 1. 优先尝试放入当前行
    const sameRowFits = candidates.filter(
      c => currentX + c.drawW <= usableW && currentY + c.drawH <= usableH
    );

    if (sameRowFits.length > 0) {
      if (sameRowFits.length === 1) {
        return { ...sameRowFits[0], newRow: false };
      }
      // 两个朝向都能放进当前行：优先不撑高当前行高，其次选更窄的以留出横向空间
      sameRowFits.sort((a, b) => {
        const aExpands = a.drawH > currentRowHeight ? 1 : 0;
        const bExpands = b.drawH > currentRowHeight ? 1 : 0;
        if (aExpands !== bExpands) return aExpands - bExpands;
        return a.drawW - b.drawW;
      });
      return { ...sameRowFits[0], newRow: false };
    }

    // 2. 换行后尝试
    const nextY = currentRowHeight > 0 ? currentY + currentRowHeight + rowGapPx : currentY;
    const newRowFits = candidates.filter(
      c => c.drawW <= usableW && nextY + c.drawH <= usableH
    );

    if (newRowFits.length === 0) return null;
    if (newRowFits.length === 1) {
      return { ...newRowFits[0], newRow: currentRowHeight > 0 };
    }

    if (strategy === 'mixed-compact') {
      // 优先行高更矮，且一行能排更多张
      newRowFits.sort((a, b) => a.drawH - b.drawH);
    } else {
      // mixed-tall: 优先更窄宽度（行高较高），方便与高图并排
      newRowFits.sort((a, b) => a.drawW - b.drawW);
    }

    return { ...newRowFits[0], newRow: currentRowHeight > 0 };
  }

  /**
   * 绘制单张照片到拼版页面（支持 90° 顺时针旋转）
   */
  private static drawPlacedPhoto(
    ctx: CanvasRenderingContext2D,
    inst: ItemInstance,
    x: number,
    y: number,
    drawW: number,
    drawH: number,
    rotated: boolean
  ) {
    if (!rotated) {
      ctx.drawImage(inst.canvas, x, y, drawW, drawH);
      return;
    }

    ctx.save();
    ctx.translate(x + drawW / 2, y + drawH / 2);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(inst.canvas, -drawH / 2, -drawW / 2, drawH, drawW);
    ctx.restore();
  }

  /**
   * 将托盘照片扣像与选定底色合成到单张指定尺寸规格的 Canvas
   * 严格继承用户在画布上的手动缩放、旋转与平移 (transform)
   */
  public static async renderItemToCanvas(item: TrayItem): Promise<HTMLCanvasElement> {
    const canvas = document.createElement('canvas');
    canvas.width = item.spec.widthPx;
    canvas.height = item.spec.heightPx;
    const ctx = canvas.getContext('2d');
    if (!ctx) return canvas;

    const w = canvas.width;
    const h = canvas.height;

    // 1. 绘制底色或原图
    if (item.selectedBg.value === 'original') {
      const origImg = await this.blobToImage(item.originalBlob);
      if (item.transform) {
        ctx.save();
        const imgW = (origImg as any).naturalWidth || origImg.width;
        const imgH = (origImg as any).naturalHeight || origImg.height;
        const centerX = item.transform.x + (imgW * item.transform.scale) / 2;
        const centerY = item.transform.y + (imgH * item.transform.scale) / 2;
        ctx.translate(centerX, centerY);
        ctx.rotate(((item.transform.rotation || 0) * Math.PI) / 180);
        ctx.drawImage(
          origImg,
          -(imgW * item.transform.scale) / 2,
          -(imgH * item.transform.scale) / 2,
          imgW * item.transform.scale,
          imgH * item.transform.scale
        );
        ctx.restore();
        return canvas;
      }

      const imgRatio = origImg.width / origImg.height;
      const targetRatio = w / h;
      let drawW = w;
      let drawH = h;
      let drawX = 0;
      let drawY = 0;
      if (imgRatio > targetRatio) {
        drawH = h;
        drawW = h * imgRatio;
        drawX = (w - drawW) / 2;
      } else {
        drawW = w;
        drawH = w / imgRatio;
        drawY = (h - drawH) / 2;
      }
      ctx.drawImage(origImg, drawX, drawY, drawW, drawH);
      return canvas;
    }

    if (item.selectedBg.value !== 'transparent') {
      if (item.selectedBg.isGradient && item.selectedBg.gradientStops) {
        const grad = ctx.createLinearGradient(0, 0, 0, h);
        grad.addColorStop(0, item.selectedBg.gradientStops[0]);
        grad.addColorStop(1, item.selectedBg.gradientStops[1]);
        ctx.fillStyle = grad;
      } else {
        ctx.fillStyle = item.selectedBg.value || '#FFFFFF';
      }
      ctx.fillRect(0, 0, w, h);
    } else {
      ctx.clearRect(0, 0, w, h);
    }

    // 2. 绘制纯透明人物
    const cutoutImg = await this.blobToImage(item.cutoutBlob);
    
    // 若有用户手动调整或自动对齐的变换矩阵，按完全一致的矩阵高保真绘制
    if (item.transform) {
      ctx.save();
      const imgW = (cutoutImg as any).naturalWidth || cutoutImg.width;
      const imgH = (cutoutImg as any).naturalHeight || cutoutImg.height;
      const centerX = item.transform.x + (imgW * item.transform.scale) / 2;
      const centerY = item.transform.y + (imgH * item.transform.scale) / 2;
      ctx.translate(centerX, centerY);
      ctx.rotate(((item.transform.rotation || 0) * Math.PI) / 180);
      ctx.drawImage(
        cutoutImg,
        -(imgW * item.transform.scale) / 2,
        -(imgH * item.transform.scale) / 2,
        imgW * item.transform.scale,
        imgH * item.transform.scale
      );
      ctx.restore();
      return canvas;
    }

    // 兜底居中裁剪缩放
    const imgRatio = cutoutImg.width / cutoutImg.height;
    const targetRatio = w / h;

    let drawW = w;
    let drawH = h;
    let drawX = 0;
    let drawY = 0;

    if (imgRatio > targetRatio) {
      // 宽度偏大，以高为准
      drawH = h;
      drawW = h * imgRatio;
      drawX = (w - drawW) / 2;
    } else {
      // 高度偏大，以宽为准
      drawW = w;
      drawH = w / imgRatio;
      drawY = (h - drawH) / 2;
    }

    ctx.drawImage(cutoutImg, drawX, drawY, drawW, drawH);
    return canvas;
  }

  /**
   * 绘制四角外延式浅灰色十字裁切线 (#CCCCCC)
   */
  private static drawCropCrossMarks(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    offsetPx: number = 4,
    armLength: number = 12
  ) {
    ctx.save();
    ctx.strokeStyle = '#CCCCCC';
    ctx.lineWidth = 1;

    // 四个角坐标
    const corners = [
      { cx: x, cy: y, dx: -1, dy: -1 },         // 左上
      { cx: x + w, cy: y, dx: 1, dy: -1 },      // 右上
      { cx: x, cy: y + h, dx: -1, dy: 1 },      // 左下
      { cx: x + w, cy: y + h, dx: 1, dy: 1 }    // 右下
    ];

    for (const { cx, cy, dx, dy } of corners) {
      // 水平标线
      ctx.beginPath();
      ctx.moveTo(cx + dx * offsetPx, cy);
      ctx.lineTo(cx + dx * (offsetPx + armLength), cy);
      ctx.stroke();

      // 垂直标线
      ctx.beginPath();
      ctx.moveTo(cx, cy + dy * offsetPx);
      ctx.lineTo(cx, cy + dy * (offsetPx + armLength));
      ctx.stroke();
    }

    ctx.restore();
  }

  /**
   * 绘制微型归属脚标 (如 "小明 · 1寸")
   */
  private static drawFootnote(
    ctx: CanvasRenderingContext2D,
    item: TrayItem,
    x: number,
    y: number,
    w: number,
    h: number
  ) {
    ctx.save();
    ctx.fillStyle = '#9CA3AF';
    ctx.font = '24px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    const text = `${item.memberName || '成员'} · ${item.spec.name}`;
    // 居中绘制在照片下方裁切线外 (300 DPI 下约 2mm 高度，清晰可读)
    ctx.fillText(text, x + w / 2, y + h + 8);
    ctx.restore();
  }

  /**
   * 导出打印页为无损 300 DPI JPEG 文件
   */
  public static async exportPageAs300DpiBlob(pageCanvas: HTMLCanvasElement): Promise<Blob> {
    return new Promise((resolve, reject) => {
      pageCanvas.toBlob(async (blob) => {
        if (!blob) {
          reject(new Error('页面 Canvas 导出失败'));
          return;
        }
        try {
          const dpiBlob = await injectDpiToJpegBlob(blob, 300);
          resolve(dpiBlob);
        } catch (e) {
          reject(e);
        }
      }, 'image/jpeg', 0.98);
    });
  }

  private static blobToImage(blob: Blob): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('图片加载失败'));
      };
      img.src = url;
    });
  }
}
