import { CockpitEvent, DeliveryRefusal } from '../types';

// A delivery an on refused, such as a reply past the cost cap: AgentBus
// records delivery.refused in the session the reply was for, with why and no
// turn. That session's conversation shows it between its turns.
export const REFUSED_KIND = 'delivery.refused';

// The event as a DeliveryRefusal; null for any other event.
export function refusalOf(e: CockpitEvent): DeliveryRefusal | null {
  if (e.kind !== REFUSED_KIND || !e.id || !e.session) return null;
  return { id: e.id, sessionId: e.session, time: e.time, error: typeof e.error === 'string' ? e.error : '' };
}

// list with r added, once per event id, oldest first. The read on open and the
// stream can both deliver the same event; whichever comes second adds nothing.
export function addRefusal(list: DeliveryRefusal[] | undefined, r: DeliveryRefusal): DeliveryRefusal[] {
  const cur = list ?? [];
  if (cur.some((x) => x.id === r.id)) return cur;
  return [...cur, r].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
}
