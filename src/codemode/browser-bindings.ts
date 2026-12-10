import { DISCOVERY_GLOBALS, discover } from '@earendil-works/pi-codemode/discovery';
import type { CodemodeSandboxBaseOptions } from '@earendil-works/pi-codemode/portable';
import { browserToolCatalog, type InvokeBrowserTool } from '../browser/tool-contract.ts';

export function browserBindings(invoke: InvokeBrowserTool): Pick<CodemodeSandboxBaseOptions, 'tools' | 'globals'> {
  return {
    tools: browserToolCatalog.tools.map(tool => ({
      ...tool, execute: (args, { signal }) => invoke(tool.name, args, signal),
    })),
    globals: DISCOVERY_GLOBALS.map(name => ({
      name, spread: true, execute: args => discover(browserToolCatalog, name, args as unknown[]),
    })),
  };
}
