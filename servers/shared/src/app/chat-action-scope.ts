import type { AppStore } from './store.js';

function isDeletedMinion(store: AppStore, agentId: string) {
  return Boolean(
    store.db.prepare('SELECT 1 FROM app_deleted_minions WHERE agent_id=?').get(agentId),
  );
}

/** Presentation authority only: it never grants tools, account access or execution. */
export function canPresentChatAction(
  store: AppStore,
  targetThreadId: string,
  sourceThreadId: string,
  sourceAgentId: string,
) {
  const target = store.thread(targetThreadId),
    source = store.thread(sourceThreadId);
  if (isDeletedMinion(store, sourceAgentId) || isDeletedMinion(store, target.agentId)) return false;
  if (source.agentId !== sourceAgentId) return false;
  if (target.id === source.id) return true;
  if (target.kind !== 'main') return false;
  const viewer = store.agent(target.agentId),
    actor = store.agent(sourceAgentId);
  return viewer.id === actor.id || (viewer.role === 'companion' && actor.parentId === viewer.id);
}

export function companionActionThread(store: AppStore, agentId: string) {
  if (isDeletedMinion(store, agentId)) return null;
  const main = store.agents().find((a) => a.role === 'companion');
  if (!main) return null;
  const actor = store.agent(agentId);
  return actor.id === main.id || actor.parentId === main.id ? main.mainThreadId : null;
}
