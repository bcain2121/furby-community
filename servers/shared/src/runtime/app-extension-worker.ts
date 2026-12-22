import crypto from 'node:crypto';
import {
  DefaultResourceLoader,
  ExtensionRunner,
  SessionManager,
  ModelRuntime,
  ModelRegistry,
} from '@earendil-works/pi-coding-agent';

/** Loads the real Pi module in a bounded process. This is validation isolation, not an OS sandbox. */
export async function runAppExtensionWorker() {
  let started = false;
  process.once('disconnect', () => process.exit(1));
  process.on('message', async (raw: any) => {
    if (started || raw?.type !== 'extension') return;
    started = true;
    let runner: ExtensionRunner | undefined;
    let reply: any;
    const shutdownErrors: string[] = [];
    const send = (data: any) =>
      new Promise<void>((resolve) => process.send?.(data, () => resolve()));
    try {
      process.chdir(raw.cwd);
      const loader = new DefaultResourceLoader({
        cwd: raw.cwd,
        agentDir: raw.agentDir,
        noExtensions: true,
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
        additionalExtensionPaths: [raw.entry],
      });
      await loader.reload();
      const loaded = loader.getExtensions();
      if (loaded.errors.length) throw Error(loaded.errors.map((e) => e.error).join('\n'));
      if (loaded.extensions.length !== 1)
        throw Error('The selected entry point did not load exactly one Pi extension');
      const runtime = await ModelRuntime.create({
        authPath: raw.agentDir + '/auth.json',
        modelsPath: null,
        allowModelNetwork: false,
      });
      runner = new ExtensionRunner(
        loaded.extensions,
        loaded.runtime,
        raw.cwd,
        SessionManager.inMemory(raw.cwd),
        new ModelRegistry(runtime),
      );
      const errors: string[] = [];
      runner.onError((error) => {
        if (error.event === 'session_shutdown') shutdownErrors.push(error.error);
        else errors.push(error.error);
      });
      await runner.emit({ type: 'session_start', reason: 'startup' });
      if (errors.length) throw Error(errors.join('\n'));
      const tools = runner.getAllRegisteredTools().map((t) => t.definition);
      if (tools.length > 32) throw Error('An extension may register at most 32 tools');
      if (
        tools.some(
          (t) =>
            !/^[a-zA-Z][a-zA-Z0-9_]{1,127}$/u.test(t.name) ||
            /^(?:furby_|mcp__)/u.test(t.name) ||
            [
              'read',
              'write',
              'edit',
              'bash',
              'grep',
              'find',
              'ls',
              'codemode',
              'tool_search',
            ].includes(t.name),
        )
      )
        throw Error('Extension tool names must be unique and cannot replace Furby or native tools');
      const declarations = tools.map((t) => ({
        name: t.name,
        label: t.label,
        description: t.description,
        parameters: t.parameters,
      }));
      let result: unknown;
      if (raw.tool) {
        const tool = tools.find((t) => t.name === raw.tool);
        if (!tool) throw Error('This tool is not registered by the selected extension revision');
        // Use Pi's actual argument validator through a schema-backed tool wrapper.
        const { validateToolArguments } = await import('@earendil-works/pi-ai');
        const args = validateToolArguments(
          tool as any,
          { id: crypto.randomUUID(), name: tool.name, arguments: raw.arguments } as any,
        );
        result = await tool.execute(
          crypto.randomUUID(),
          args,
          undefined,
          undefined,
          runner.createToolContext(crypto.randomUUID(), undefined),
        );
      }
      const message = { ok: true, tools: declarations, ...(raw.tool ? { result } : {}) };
      if (Buffer.byteLength(JSON.stringify(message)) > 512 * 1024)
        throw Error('Extension result exceeds the preview limit');
      reply = message;
    } catch (error) {
      reply = {
        ok: false,
        error: (error instanceof Error ? error.message : 'Extension load failed').slice(0, 2000),
      };
    } finally {
      try {
        await runner?.emit({ type: 'session_shutdown', reason: 'quit' });
      } catch (error) {
        shutdownErrors.push(error instanceof Error ? error.message : 'Extension shutdown failed');
      }
      if (shutdownErrors.length)
        reply = {
          ok: false,
          error: (
            'Extension shutdown failed: ' +
            shutdownErrors.join('\n') +
            ' Inspect the outcome before retrying; the previous revision is unchanged.'
          ).slice(0, 2000),
        };
      // Confirm only after the entire extension lifecycle finishes. An early process exit sends no success.
      await send(reply ?? { ok: false, error: 'Extension worker did not finish' });
      if (process.connected) process.disconnect();
      process.exit(0);
    }
  });
}
