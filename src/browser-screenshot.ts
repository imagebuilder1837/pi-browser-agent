import type { Protocol } from 'devtools-protocol';
import { ToolFailure, type BrowserAction } from './browser-cdp.ts';
import type { DocumentSession } from './browser-elements.ts';
import type { ScreenshotResult } from './browser-tool-contract.ts';

const maxSide = 2048;
const maxBase64 = 4 * Math.floor(2 * 1024 * 1024 / 3);
const tooLarge = () => new ToolFailure('SCREENSHOT_TOO_LARGE', 'The screenshot cannot fit the PNG delivery limits. Try the viewport or a smaller element.');

export function captureScreenshot(action: BrowserAction, clip?: Protocol.Page.Viewport, step?: string) {
  return action.command<Protocol.Page.CaptureScreenshotResponse>('Page.captureScreenshot', {
    format: 'png', fromSurface: true, captureBeyondViewport: clip !== undefined, ...(clip && { clip }),
  }, step);
}

async function fitPng(action: BrowserAction, data: string) {
  const header = atob(data.slice(0, 32));
  if (header.slice(0, 8) !== '\x89PNG\r\n\x1a\n' || header.slice(12, 16) !== 'IHDR') {
    throw new ToolFailure('SCREENSHOT_FAILED', 'Edge did not return a PNG image.');
  }
  const view = new DataView(Uint8Array.from(header, c => c.charCodeAt(0)).buffer);
  let width = view.getUint32(16), height = view.getUint32(20);
  const scale = Math.min(1, maxSide / Math.max(width, height),
    data.length > maxBase64 ? 0.9 * Math.sqrt(maxBase64 / data.length) : 1);
  if (scale < 1) {
    width = Math.floor(width * scale);
    height = Math.floor(height * scale);
    if (width < 1 || height < 1) throw tooLarge();
    data = await action.run(async () => {
      const raw = atob(data);
      const bytes = new Uint8Array(raw.length);
      for (let index = 0; index < raw.length; index++) bytes[index] = raw.charCodeAt(index);
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), {
        resizeWidth: width, resizeHeight: height, resizeQuality: 'high',
      });
      const canvas = new OffscreenCanvas(width, height);
      try { canvas.getContext('2d')!.drawImage(bitmap, 0, 0); } finally { bitmap.close(); }
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      if (4 * Math.ceil(blob.size / 3) > maxBase64) throw tooLarge();
      const resized = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let start = 0; start < resized.length; start += 8192) binary += String.fromCharCode(...resized.subarray(start, start + 8192));
      return btoa(binary);
    });
  }
  return { data, width, height };
}

export async function takeScreenshot(doc: DocumentSession, fullPage: boolean, objectId?: string): Promise<ScreenshotResult> {
  const action = doc.action;
  let clip: Protocol.Page.Viewport | undefined;
  if (fullPage || objectId) {
    let elementRect: Protocol.DOM.Rect | undefined;
    if (objectId) {
      await action.command('DOM.scrollIntoViewIfNeeded', { objectId }, 'scroll_to_element');
      const rect = await doc.call(function (this: Element) {
        if (!this.isConnected || this.ownerDocument !== document) return null;
        if (!(this instanceof Element)) return { x: 0, y: 0, width: 0, height: 0 };
        const { left, top, width, height } = this.getBoundingClientRect();
        return { x: left + window.scrollX, y: top + window.scrollY, width, height };
      }, objectId);
      if (!rect) throw new ToolFailure('STALE_REFERENCE', 'The element changed after scrolling. Take another snapshot.');
      elementRect = rect;
    }
    const metrics = await action.command<Protocol.Page.GetLayoutMetricsResponse>('Page.getLayoutMetrics');
    const { x, y, width, height } = elementRect ?? metrics.cssContentSize;
    // The two CDP viewport widths describe the same area in physical and CSS pixels.
    const dpr = metrics.visualViewport.clientWidth / metrics.cssVisualViewport.clientWidth;
    if (![x, y, width, height, dpr].every(Number.isFinite) || width <= 0 || height <= 0 || dpr <= 0) {
      throw new ToolFailure('SCREENSHOT_EMPTY', 'The target has no screenshot area.');
    }
    const scale = Math.min(1, maxSide / (dpr * Math.max(width, height)));
    if (Math.min(width, height) * dpr * scale < 1) throw tooLarge();
    // CDP screenshot clips use DIPs; the bounds above are in document CSS pixels.
    const zoom = metrics.cssVisualViewport.zoom ?? 1;
    clip = { x: x * zoom, y: y * zoom, width: width * zoom, height: height * zoom, scale };
  }
  await doc.ensureCurrent();
  const { data } = await captureScreenshot(action, clip, 'capture_screenshot');
  await doc.ensureCurrent();
  const png = await fitPng(action, data);
  return { status: 'ok', width: png.width, height: png.height, image: { type: 'image', mimeType: 'image/png', data: png.data } };
}
