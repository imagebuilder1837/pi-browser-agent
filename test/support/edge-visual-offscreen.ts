import type { ImageContent } from '@earendil-works/pi-ai';
import type { InvokeBrowserTool } from '../../src/browser-tool-contract.ts';
import { executeCode } from '../../src/codemode.ts';
import { emptyConfiguration } from '../../src/configuration.ts';
import { customProviderRequest } from '../../src/custom-provider.ts';
import { runPrompt } from '../../src/run.ts';

const assert = (condition: unknown, message: string) => { if (!condition) throw new Error(message); };

export async function checkVisualTools(local: string, windowId: number, invoke: InvokeBrowserTool, pageId: string) {
  const signal = new AbortController().signal;
  const readDpr = async () => {
    const receipt = await invoke('evaluate_script', { pageId, function: '() => devicePixelRatio' }, signal) as { value: number };
    return receipt.value;
  };
  const baseDpr = await readDpr();
  const zoom = await chrome.runtime.sendMessage({ kind: 'zoom-fixture', windowId });
  assert(zoom === 1.25, `Fixture zoom failed: ${zoom}`);
  const selection = { provider: 'local-vision', id: 'fixture-vision' };
  const model = customProviderRequest({ ...emptyConfiguration(), providers: {
    [selection.provider]: { baseUrl: `${new URL(local).origin}/v1`, api: 'openai-responses',
      models: [{ id: selection.id, input: ['text', 'image'] }] },
  } }, selection)!;
  let images: ImageContent[] = [];
  let toolError = false;
  const result = await runPrompt({ model, prompt: { role: 'user', content: 'Run the visual tool fixture.', timestamp: Date.now() }, signal,
    executeCode: (_callId, script, active) => executeCode(script, active, invoke),
    async onEvent(event) {
      if (event.type !== 'message_end' || event.message.role !== 'toolResult') return;
      images = event.message.content.filter(item => item.type === 'image');
      toolError = event.message.isError;
    },
  });
  if (result.status !== 'completed') throw new Error(`Visual Run ${result.status}; Code Mode error: ${toolError}, Pi images: ${images.length}`);
  const { screenshots, receipt } = JSON.parse(result.text);
  const { before, afterElement, afterFull, largeGeometry, clicked, outside, events, conflicting, tooThin } = receipt;
  assert(Math.abs(before.dpr / baseDpr - zoom) < 0.03, `Wrong effective DPR: ${baseDpr} → ${before.dpr}`);
  assert(before.scrollY === 0 && afterElement.scrollY > 0 && afterElement.scrollY === afterFull.scrollY,
    `Wrong scroll behavior: ${before.scrollY} → ${afterElement.scrollY} → ${afterFull.scrollY}`);
  assert(Math.abs(screenshots.element.width - afterElement.width * before.dpr) <= 1 &&
    Math.abs(screenshots.element.height - afterElement.height * before.dpr) <= 1,
    `Element PNG does not match its on-page size: ${JSON.stringify({ screenshots, afterElement, dpr: before.dpr })}`);
  assert(Math.abs(screenshots.large.width - screenshots.large.height * largeGeometry.scrollWidth / largeGeometry.scrollHeight) <= 2 &&
    screenshots.large.height < largeGeometry.scrollHeight * before.dpr, 'Large PNG was not reduced proportionally');
  assert(conflicting.code === 'INVALID_ARGUMENTS' && tooThin.code === 'SCREENSHOT_TOO_LARGE', 'Missing screenshot input or limit feedback');
  assert(clicked.status === 'ok' && outside.code === 'OUT_OF_BOUNDS' && outside.progress === 'not_executed',
    `Unexpected click receipt: ${JSON.stringify({ clicked, outside })}`);
  assert(events.map((event: any) => event.type).join(',') === 'pointerdown,pointerup,click,pointerdown,pointerup,click,dblclick' &&
    events.every((event: any) => event.trusted && event.id === 'visual-target' && event.x === afterFull.x && event.y === afterFull.y),
    `Page did not receive the expected trusted CSS click sequence: ${JSON.stringify(events)}`);
  assert(images.length === 4, 'Pi did not expose four image blocks in the tool result');
  async function sample(index: number, x: number, y: number, rgb: string) {
    const bytes = Uint8Array.from(atob(images[index].data), char => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(1, 1);
    const context = canvas.getContext('2d')!;
    try { context.drawImage(bitmap, Math.floor(bitmap.width * x), Math.floor(bitmap.height * y), 1, 1, 0, 0, 1, 1); }
    finally { bitmap.close(); }
    const observed = [...context.getImageData(0, 0, 1, 1).data].join(',');
    assert(observed === `${rgb},255`, `Wrong PNG content at image ${index + 1}: ${observed}`);
  }
  await sample(0, 24 / before.clientWidth, 24 / before.clientHeight, '69,113,219');
  await sample(1, 0.5, 0.5, '35,172,88');
  await sample(2, 72 / before.scrollWidth, (before.scrollHeight - 16) / before.scrollHeight, '150,47,174');
  await sample(3, 72 / largeGeometry.scrollWidth, (largeGeometry.scrollHeight - 16) / largeGeometry.scrollHeight, '150,47,174');
  return { stage: 'Agent image content and zoomed background pointer input', screenshots, zoom, dpr: { before: baseDpr, after: before.dpr },
    scrollY: { before: before.scrollY, afterElement: afterElement.scrollY, afterFull: afterFull.scrollY },
    largeSource: { width: largeGeometry.scrollWidth, height: largeGeometry.scrollHeight },
    clickBounds: { width: outside.clientWidth, height: outside.clientHeight },
    events, outside: outside.code, tooThin: tooThin.code, conflicting: conflicting.code };
}
