import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const source = fs.readFileSync(path.resolve(__dirname, '../../src/main/main.ts'), 'utf8');
const parsed = ts.createSourceFile('main.ts', source, ts.ScriptTarget.Latest, true);

function loadHandler(channel: string, trusted: boolean) {
  let handler: ts.Expression | undefined;
  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(parsed) === 'trustedIpc.handle' &&
      node.arguments[0]?.getText(parsed) === `IPC.${channel}`
    ) {
      handler = node.arguments[1];
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  if (!handler) throw new Error(`Missing handler ${channel}`);
  const javascript = ts.transpileModule(`globalThis.handler = (${handler.getText(parsed)});`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const senderGuard = vi.fn(() => trusted);
  const context = vm.createContext({ isTrustedWorkbenchFrameSender: senderGuard });
  vm.runInContext(javascript, context, { timeout: 1000 });
  return {
    handler: context.handler as (event: unknown, input: unknown) => Promise<{ ok: boolean }>,
    senderGuard
  };
}

describe('RC3 IPC entry guards', () => {
  it.each(['TasksSubmitLocalVideo', 'TasksUpdate', 'TasksDelete'])(
    '%s rejects an untrusted frame before accessing any service',
    async (channel) => {
      const { handler, senderGuard } = loadHandler(channel, false);
      const event = { senderFrame: {} };
      expect((await handler(event, { id: 'task', taskId: 'task' })).ok).toBe(false);
      expect(senderGuard).toHaveBeenCalledOnce();
    }
  );

  it.each(['localPath', 'vaultVideoSha256'])('rejects direct updates to %s', async (field) => {
    const { handler } = loadHandler('TasksUpdate', true);
    expect((await handler({}, { id: 'task', [field]: 'untrusted' })).ok).toBe(false);
  });
});
