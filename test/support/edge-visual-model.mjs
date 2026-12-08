import assert from 'node:assert/strict';
import { answer, toolCall } from './pi-responses.mjs';

const code = `
const { pageId } = (await tools.list_pages()).pages.find(page => page.title === 'Pi Background Visual Fixture' && !page.active);
const geometry = () => tools.evaluate_script({ pageId, function: ${JSON.stringify(`() => {
  const { left, top, width, height } = document.querySelector('#visual-target').getBoundingClientRect();
  const { clientWidth, clientHeight, scrollWidth, scrollHeight } = document.scrollingElement;
  return { scrollY, clientWidth, clientHeight, scrollWidth, scrollHeight, dpr: devicePixelRatio,
    x: Math.floor(left + width / 2), y: Math.floor(top + height / 2), width, height };
}`)} });
const { snapshot } = await tools.take_snapshot({ pageId });
const uid = snapshot.split('\\n').find(line => line.includes('"Visual target"')).match(/uid=(\\S+)/)[1];
const before = (await geometry()).value;
const viewport = await tools.take_screenshot({ pageId });
const element = await tools.take_screenshot({ pageId, uid });
const afterElement = (await geometry()).value;
const full = await tools.take_screenshot({ pageId, fullPage: true });
const afterFull = (await geometry()).value;
const { x, y } = afterFull;
const clicked = await tools.click_at({ pageId, x, y, dblClick: true });
const outside = await tools.click_at({ pageId, x: afterFull.clientWidth + 100, y });
const { value: events } = await tools.evaluate_script({ pageId, function: '() => fixtureEvents' });
await tools.evaluate_script({ pageId, function: "() => { Object.assign(document.querySelector('main').style, { width: '1600px', height: '2800px' }); }" });
const large = await tools.take_screenshot({ pageId, fullPage: true });
const largeGeometry = (await geometry()).value;
const conflicting = await tools.take_screenshot({ pageId, fullPage: true, uid });
await tools.evaluate_script({ pageId, function: "() => { Object.assign(document.querySelector('#visual-target').style, { width: '6000px', height: '1px' }); }" });
const tooThin = await tools.take_screenshot({ pageId, uid });
return { before, viewport, element, afterElement, full, afterFull, clicked, outside, events,
  large, largeGeometry, conflicting, tooThin };`;

export async function visualModel({ input, model }, response) {
  assert.equal(model, 'fixture-vision');
  const output = input.find(item => item.type === 'function_call_output');
  let reply;
  if (!output) reply = toolCall(code, 'edge_visual');
  else {
    assert.equal(output.call_id, 'call_edge_visual');
    assert.ok(Array.isArray(output.output), 'Model did not receive structured image content');
    const [text, ...images] = output.output;
    assert.equal(text.type, 'input_text');
    assert.ok(text.text.length < 10_000, 'Screenshot data leaked into text');
    const receipt = JSON.parse(text.text);
    assert.equal(images.length, 4);
    const screenshots = Object.fromEntries(['viewport', 'element', 'full', 'large'].map((mode, index) => {
      const image = images[index];
      assert.equal(image.type, 'input_image');
      assert.ok(image.image_url.startsWith('data:image/png;base64,'), 'Wrong image MIME type');
      const png = Buffer.from(image.image_url.slice('data:image/png;base64,'.length), 'base64');
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
      assert.deepEqual(receipt[mode], { status: 'ok', width, height, imageIndex: index + 1 });
      assert.ok(width > 0 && height > 0 && Math.max(width, height) <= 2048 && png.length <= 2 * 1024 * 1024);
      return [mode, { width, height, bytes: png.length }];
    }));
    reply = answer(JSON.stringify({ screenshots, receipt }));
  }
  response.writeHead(reply.status, Object.fromEntries(reply.headers)).end(await reply.text());
}
