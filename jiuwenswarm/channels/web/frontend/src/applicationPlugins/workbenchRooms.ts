import type { ApplicationPluginContribution } from './types';

export const workbenchNav = 'app:superagent-workbench';

export function workbenchRoomEntry(plugins: ApplicationPluginContribution[], origin: string): URL | undefined {
  const contribution = plugins.find(plugin => plugin.plugin_id === 'superagent' && plugin.id === 'superagent-workbench'
    && plugin.nav_key === workbenchNav && plugin.enabled !== false && plugin.render_mode === 'iframe');
  if (!contribution?.entry_url) return undefined;
  try {
    const url = new URL(contribution.entry_url, origin);
    if (url.origin === origin && (url.protocol === 'https:' || url.protocol === 'http:')) return url;
  } catch {
    return undefined;
  }
  return undefined;
}

export function workbenchRoomUrl(entry: URL, roomId: string): string {
  const url = new URL(entry.href);
  url.searchParams.set('room', roomId);
  url.hash = '';
  return url.href;
}

export interface WorkbenchRoom {
  id: string;
  title: string;
}

export async function listWorkbenchRooms(signal: AbortSignal): Promise<WorkbenchRoom[]> {
  const response = await fetch('/api/superagent/v1/workbench/projects', {
    credentials: 'same-origin', cache: 'no-store', signal,
  });
  if (!response.ok) throw new Error('Workbench room list unavailable');
  const rooms: unknown = await response.json();
  if (!Array.isArray(rooms) || !rooms.every(room => room && typeof room.id === 'string' && room.id
    && typeof room.title === 'string')) throw new Error('Invalid Workbench room list');
  return rooms;
}
