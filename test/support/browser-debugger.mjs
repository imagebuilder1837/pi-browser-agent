import { browserEvent } from './browser-events.mjs';

export function browserDebugger(frame, onCommand) {
  const onEvent = browserEvent();
  return {
    attach: async () => {}, detach: async () => {}, onEvent, onDetach: browserEvent(),
    async sendCommand(target, name, params) {
      const emit = (method, data) => onEvent.emit(target, method, data);
      const response = await onCommand(name, params, emit, target);
      if (name === 'Page.getFrameTree') return response ?? { frameTree: { frame } };
      if (name === 'Runtime.enable') emit('Runtime.executionContextCreated', {
        context: { id: 1, uniqueId: 'main-context', auxData: { frameId: frame.id, isDefault: true } },
      });
      return response;
    },
  };
}
