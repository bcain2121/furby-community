import crypto from 'node:crypto';
import { z } from 'zod';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { AppStore, AppRun } from './store.js';
import type { AppModelDescriptor } from './model-policy-contracts.js';
import { AppError } from './errors.js';
import { APP_LIMITS, createAgentSchema, updateAgentSchema } from './contracts.js';

const reply = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  details: {},
});
const digest = (value: unknown): string =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const create = createAgentSchema
  .omit({ requestKey: true })
  .partial({ model: true })
  .extend({ thinking: updateAgentSchema.shape.thinking });
const update = updateAgentSchema.extend({ agentId: z.uuid() }).strict();
const stop = z
  .object({
    agentId: z.uuid(),
    revision: z.number().int().positive(),
    includeQueued: z.boolean().default(true),
  })
  .strict();

/** Owner chat controls reuse the same identity store and revisions as the native editors. */
export function companionControlTools(
  store: AppStore,
  threadId: string,
  current: () => AppRun,
  models?: () => Promise<AppModelDescriptor[]>,
): ToolDefinition<any, any, any>[] {
  const thread = store.thread(threadId);
  if (thread.kind !== 'main' || store.agent(thread.agentId).role !== 'companion') return [];
  const actor = () => {
    const run = current();
    const agent = store.agent(run.agentId);
    if (
      run.origin !== 'owner' ||
      run.threadId !== threadId ||
      store.thread(run.threadId).kind !== 'main' ||
      agent.role !== 'companion' ||
      agent.status !== 'active'
    )
      throw new AppError(403, 'Only the live owner Companion conversation can manage identities');
    return run;
  };
  const target = (run: AppRun, id: string) => {
    const agent = store.agent(id);
    if (agent.id !== run.agentId && agent.parentId !== run.agentId)
      throw new AppError(403, 'This identity is outside the Companion hierarchy');
    return agent;
  };
  const mutation = (
    run: AppRun,
    callId: string,
    operation: string,
    input: unknown,
    work: () => string,
  ) =>
    store.db
      .transaction(() => {
        actor();
        const key = `companion:${run.id}:${callId}`;
        const payloadHash = digest({ operation, input });
        const prior = store.db
          .prepare('SELECT payload_hash,target_id FROM app_mutations WHERE request_key=?')
          .get(key) as { payload_hash: string; target_id: string } | undefined;
        if (prior) {
          if (prior.payload_hash !== payloadHash)
            throw new AppError(409, 'This tool call already has different content');
          return {
            agent: store.agent(prior.target_id),
            replayed: true,
            applies: 'Already saved; this is the current identity revision',
          };
        }
        const id = work();
        store.db.prepare('INSERT INTO app_mutations VALUES(?,?,?)').run(key, payloadHash, id);
        return {
          agent: store.agent(id),
          replayed: false,
          applies:
            'New requests automatically load this saved revision; current work keeps its admitted settings',
          restartRequired: false,
        };
      })
      .immediate();
  const validateModel = async (model: string, thinking: string) => {
    const available = (await models?.()) ?? [];
    const selected = available.find((item) => item.id === model);
    if (!selected?.thinkingLevels?.includes(thinking as any))
      throw new AppError(
        400,
        'Choose an available model and supported thinking level from furby_work_setup',
      );
  };
  return [
    defineTool({
      name: 'furby_agent_settings',
      label: 'Read Companion or Minion settings',
      description:
        'Inspect actual saved name, purpose, soul/system instructions, model, appearance, status and revision for yourself or one of your Minions. This grants no new capability or service account.',
      parameters: z.toJSONSchema(z.object({ agentId: z.uuid().optional() }).strict()),
      execute: async (_id: string, args: any) => {
        const run = actor();
        return reply({
          agent: target(run, args.agentId ?? run.agentId),
          reload:
            'Settings are loaded automatically for each newly admitted request; no server restart is needed',
        });
      },
    }),
    defineTool({
      name: 'furby_create_minion',
      label: 'Create a persistent Minion',
      description:
        'Create a real subordinate Minion when the owner requests it, with its own main chat, memory, soul/system instructions and optional character. Inspect existing identities first to avoid duplicates. Model/thinking defaults to your current settings unless supplied. This does not grant service access or start an inbox monitor. Use existing delegation and reviewed source setup afterward.',
      parameters: z.toJSONSchema(create, { io: 'input' }),
      execute: async (id: string, args: any) => {
        const input = create.parse(args);
        const run = actor();
        const main = store.agent(run.agentId);
        const model = input.model ?? main.model;
        const thinking = input.thinking ?? main.thinking;
        // An exact replay uses its durable receipt before looking at changed defaults.
        const exists = store.db
          .prepare('SELECT 1 FROM app_mutations WHERE request_key=?')
          .get(`companion:${run.id}:${id}`);
        if (!exists && models) await validateModel(model, thinking);
        return reply(
          mutation(run, id, 'create', input, () => {
            if (store.agents().length >= APP_LIMITS.identities)
              throw new AppError(409, 'This installation supports up to 32 identities');
            const child = store.createAgent({ ...input, model, role: 'minion' });
            if (thinking !== child.thinking)
              store.updateAgent(child.id, child.revision, { thinking });
            return child.id;
          }),
        );
      },
    }),
    defineTool({
      name: 'furby_update_agent',
      label: 'Update Companion or Minion settings',
      description:
        'Apply an owner-requested settings change to yourself or your child Minion using its exact current revision. Supports name, purpose, soul, system instructions, model/thinking, saved appearance, and Minion pause/resume/archive. Newly submitted requests automatically use the new settings; do not restart the server. Current work retains its admitted settings. Read the settings first and preserve fields the owner did not request. Permissions and keys are separate.',
      parameters: z.toJSONSchema(update, { io: 'input' }),
      execute: async (id: string, args: any) => {
        const input = update.parse(args);
        const run = actor();
        const previous = target(run, input.agentId);
        const exists = store.db
          .prepare('SELECT 1 FROM app_mutations WHERE request_key=?')
          .get(`companion:${run.id}:${id}`);
        if (!exists && (input.model !== undefined || input.thinking !== undefined))
          await validateModel(input.model ?? previous.model, input.thinking ?? previous.thinking);
        return reply(
          mutation(run, id, 'update', input, () => {
            target(run, input.agentId);
            const { agentId, revision, ...patch } = input;
            return store.updateAgent(agentId, revision, patch).id;
          }),
        );
      },
    }),
    defineTool({
      name: 'furby_stop_minion',
      label: 'Stop a Minion’s work',
      description:
        'Stop current work for your child Minion, optionally including queued follow-ups. Keeps its identity, memory and saved results. Already dispatched actions may settle. This never stops the Companion or another identity hierarchy.',
      parameters: z.toJSONSchema(stop, { io: 'input' }),
      execute: async (id: string, args: any) => {
        const input = stop.parse(args);
        const run = actor();
        if (input.agentId === run.agentId)
          throw new AppError(400, 'Use the explicit chat Stop command for your own work');
        return reply(
          mutation(run, id, 'stop', input, () => {
            const child = target(run, input.agentId);
            if (child.revision !== input.revision)
              throw new AppError(409, 'Identity changed. Read its current revision');
            const runs = store.db
              .prepare(
                "SELECT id,status FROM app_runs WHERE agent_id=? AND status IN ('queued','running')",
              )
              .all(child.id) as { id: string; status: string }[];
            for (const work of runs)
              if (work.status !== 'queued' || input.includeQueued)
                store.transition(
                  work.id,
                  work.status === 'queued' ? 'cancelled' : 'cancel_requested',
                  { error: 'Stopped by owner through the Companion' },
                );
            return child.id;
          }),
        );
      },
    }),
  ];
}
