import { z } from 'zod';
import type { AppStore } from '../store.js';
import type { OwnerToolOperations } from '../owner-tool-operations.js';
import { defineRoute, send, type RouteEntry } from '../http-routing.js';
const querySchema=z.object({requestId:z.uuid(),reviewRef:z.uuid()}).strict();
/** Read-only, explicitly authenticated exact review and outcome. No effect/approve endpoint. */
export function createOwnerToolOperationRoutes({store,ownerOperations}: {store:AppStore;ownerOperations:OwnerToolOperations}):RouteEntry[] {
  return [defineRoute({path:/^\/v1\/owner-tool-operations\/([a-f0-9-]{36})\/(review|result)$/u,method:'GET'},
    async ({response,url,token},match)=>{
      const actor=store.authenticate(token);
      const query=querySchema.parse(Object.fromEntries(url.searchParams));
      return send(response,200,match[2]==='review'
        ? ownerOperations.reviewForOwner(match[1],query.requestId,query.reviewRef,actor.id)
        : ownerOperations.resultForOwner(match[1],query.requestId,query.reviewRef,actor.id));
    })];
}
