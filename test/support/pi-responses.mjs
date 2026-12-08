import { subscriptionModelResolver, subscriptionRunModel } from '../../src/subscription-run-model.ts';

function sse(items) {
  const events = items.flatMap((item, output_index) => [
    { type: 'response.output_item.added', output_index, item: { ...item, status: 'in_progress',
      ...(item.type === 'function_call' ? { arguments: '' } : { content: [] }) } },
    { type: 'response.output_item.done', output_index, item },
  ]);
  events.push({ type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', output: items } });
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

export const answer = text => sse([{ type: 'message', role: 'assistant', id: 'msg_fixture', status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }] }]);
export const toolCall = (code, id = 'original_fixture') => toolCalls([[code, id]]);
export const toolCalls = calls => sse(calls.map(([code, id]) => ({ type: 'function_call', name: 'codemode', id: `fc_${id}`,
  call_id: `call_${id}`, status: 'completed', arguments: JSON.stringify({ code }) })));
export const subscriptionFixture = (transport, options = {}) => {
  const { option = { id: 'gpt-6-luna', name: 'Fixture model' }, available = [option], online = [],
    access = { getAccessToken: async () => 'only-a-test-bearer', assertCanRequest() {} } } = options;
  const { model } = subscriptionModelResolver(available, online)(option);
  return subscriptionRunModel(model, access, transport);
};
