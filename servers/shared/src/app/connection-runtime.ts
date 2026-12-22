import { devNull } from 'node:os';
import { createMcpExtension, type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { AppRun } from './store.js';
import { AppConnections } from './connections.js';
import { connectionDeclaration } from './connection-manifest.js';

const resourceNames = new Set([
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
]);
/** Native Pi tool/codemode/search pipelines, with live app authority around every actual call. */
export function appConnectionExtension(
  connections: AppConnections,
  run: AppRun,
): ExtensionFactory | undefined {
  const snapshots = connections.entries();
  if (!snapshots.length) return undefined;
  const running = new Map<string, Set<AbortController>>();
  const abort = (id: string) => {
    for (const controller of running.get(id) ?? []) controller.abort();
  };
  const tracked = (id: string, parent?: AbortSignal) => {
    const controller = new AbortController();
    const set = running.get(id) ?? new Set<AbortController>();
    set.add(controller);
    running.set(id, set);
    return {
      signal: parent ? AbortSignal.any([parent, controller.signal]) : controller.signal,
      close: () => {
        set.delete(controller);
        if (!set.size) running.delete(id);
      },
    };
  };
  const native = createMcpExtension({
    loadConfig: () => ({
      servers: snapshots.map((row) => row.entry),
      errors: [],
      autoEnableCodemode: true,
    }),
    logPath: devNull,
    openUrl: () => {},
    updateConfig: () => {
      throw Error('Use reviewed Connections controls in the app');
    },
  });
  const failed = () => ({
    content: [
      {
        type: 'text' as const,
        text: 'MCP request did not complete or its authority changed. Check Connections. A remote operation may already have occurred; it was not retried by Furby.',
      },
    ],
    isError: true,
  });
  return (api) => {
    let unsubscribe: (() => void) | undefined;
    api.on('session_start', () => {
      unsubscribe ??= connections.subscribe(abort);
    });
    api.on('session_shutdown', () => {
      unsubscribe?.();
      unsubscribe = undefined;
      for (const id of running.keys()) abort(id);
    });
    return native(
      new Proxy(api, {
        get(target, key) {
          if (key === 'registerTool')
            return (definition: any) => {
              const snapshot = snapshots.find(
                (row) =>
                  typeof definition.label === 'string' &&
                  definition.label.startsWith(row.entry.name + '/'),
              );
              if (snapshot) {
                let declaration: ReturnType<typeof connectionDeclaration>;
                let allowed = false;
                try {
                  declaration = connectionDeclaration(snapshot.entry.name, definition);
                  allowed =
                    !!declaration &&
                    connections.declaration(snapshot.id, declaration, snapshot.configHash);
                } catch {
                  connections.invalidate(snapshot.id);
                }
                const item = declaration!;
                return target.registerTool({
                  ...definition,
                  ...(!allowed ? { exposure: 'hidden' } : {}),
                  execute: async (...args: any[]) => {
                    let call: string | undefined;
                    let track: ReturnType<typeof tracked> | undefined;
                    try {
                      if (!item) throw Error('Declaration unavailable');
                      call = connections.beginCall(
                        snapshot.id,
                        run,
                        item.key,
                        snapshot.configHash,
                        item.fingerprint,
                      );
                      track = tracked(snapshot.id, args[2]);
                      const result = await definition.execute(
                        args[0],
                        args[1],
                        track.signal,
                        args[3],
                      );
                      connections.finishCall(call, !result.isError);
                      return result;
                    } catch {
                      if (call) connections.finishCall(call, false);
                      return failed();
                    } finally {
                      track?.close();
                    }
                  },
                });
              }
              if (resourceNames.has(definition.name))
                return target.registerTool({
                  ...definition,
                  ...(definition.name === 'list_mcp_resource_templates'
                    ? { exposure: 'hidden' }
                    : {}),
                  execute: async (
                    callId: string,
                    params: any,
                    signal: AbortSignal,
                    onUpdate: any,
                  ) => {
                    const calls: string[] = [];
                    const tracks: ReturnType<typeof tracked>[] = [];
                    try {
                      if (definition.name === 'list_mcp_resource_templates')
                        throw Error(
                          'Resource template reads require a supported concrete URI grant',
                        );
                      const active = snapshots.filter((row) => {
                        const current = connections.get(row.id);
                        return (
                          current.status === 'enabled' &&
                          current.configHash === row.configHash &&
                          current.access?.resources.length &&
                          (!params?.server || params.server === row.entry.name)
                        );
                      });
                      if (!active.length) throw Error('No approved resource connection');
                      if (definition.name === 'read_mcp_resource') {
                        const row = active.find((row) => row.entry.name === params?.server);
                        if (!row || typeof params?.uri !== 'string')
                          throw Error('Choose an exact approved server and URI');
                        calls.push(
                          connections.beginCall(
                            row.id,
                            run,
                            definition.name,
                            row.configHash,
                            undefined,
                            params.uri,
                          ),
                        );
                        const track = tracked(row.id, signal);
                        tracks.push(track);
                        const result = await definition.execute(
                          callId,
                          params,
                          track.signal,
                          onUpdate,
                        );
                        for (const id of calls) connections.finishCall(id, !result.isError);
                        return result;
                      }
                      // Call the native helper separately per currently approved server, never a stale/revoked one.
                      const resources: any[] = [];
                      let nextCursor: string | undefined;
                      for (const row of active) {
                        calls.push(
                          connections.beginCall(row.id, run, definition.name, row.configHash),
                        );
                        const track = tracked(row.id, signal);
                        tracks.push(track);
                        let cursor = typeof params?.cursor === 'string' ? params.cursor : undefined;
                        const permitted = new Set<string>(connections.get(row.id).access.resources);
                        for (let page = 0; page < 16; page++) {
                          const result = await definition.execute(
                            callId,
                            { server: row.entry.name, ...(cursor ? { cursor } : {}) },
                            track.signal,
                            undefined,
                          );
                          if (result.isError) throw Error('Resource listing failed');
                          const data = result.structuredContent ?? {};
                          if (data.errors?.length) throw Error('Resource listing incomplete');
                          for (const resource of data.resources ?? [])
                            if (
                              permitted.has(resource.uri) &&
                              !resources.some(
                                (item) =>
                                  item.server === row.entry.name && item.uri === resource.uri,
                              )
                            )
                              resources.push(resource);
                          cursor = data.nextCursor;
                          nextCursor = params?.server ? cursor : undefined;
                          if (
                            params?.server ||
                            !cursor ||
                            resources.filter((item) => item.server === row.entry.name).length ===
                              permitted.size
                          )
                            break;
                          if (page === 15)
                            throw Error('Resource listing exceeds the bounded page limit');
                        }
                      }
                      const data = {
                        ...(params?.server ? { server: params.server } : {}),
                        resources,
                        ...(nextCursor ? { nextCursor } : {}),
                      };
                      const text = JSON.stringify(data);
                      if (Buffer.byteLength(text) > 20 * 1024)
                        throw Error('Resource metadata exceeds the model-facing limit');
                      for (const id of calls) connections.finishCall(id, true);
                      return { content: [{ type: 'text', text }], structuredContent: data };
                    } catch {
                      for (const id of calls) connections.finishCall(id, false);
                      return failed();
                    } finally {
                      for (const track of tracks) track.close();
                    }
                  },
                });
              return target.registerTool(definition);
            };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    );
  };
}
