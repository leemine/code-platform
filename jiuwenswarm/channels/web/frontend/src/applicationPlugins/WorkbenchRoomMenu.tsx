import { useEffect, useState } from 'react';
import { MessagesSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../components/ui/DropdownMenu';
import { listWorkbenchRooms, type WorkbenchRoom } from './workbenchRooms';

export function WorkbenchRoomMenu({ onSelect }: { onSelect: (roomId: string) => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [rooms, setRooms] = useState<WorkbenchRoom[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void listWorkbenchRooms(controller.signal)
      .then(result => { if (!controller.signal.aborted) setRooms(result); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [open]);

  const label = t('chat.workbenchRooms.title');
  return (
    <DropdownMenu open={open} onOpenChange={next => {
      if (next) {
        setRooms(null);
        setFailed(false);
      }
      setOpen(next);
    }}>
      <DropdownMenuTrigger asChild>
        <button type="button" className="chat-header-icon-btn" title={label} aria-label={label}
          data-testid="application-plugins-workbench-rooms-trigger">
          <MessagesSquare size={16} aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="application-plugin-workbench-room-menu max-h-[50vh] max-w-[85vw] overflow-y-auto"
        data-testid="application-plugins-workbench-room-list" onKeyDownCapture={event => {
          if (!rooms?.length && event.key === 'Escape') {
            event.preventDefault();
            document.getElementById(event.currentTarget.getAttribute('aria-labelledby') || '')?.focus();
            setOpen(false);
          }
        }}>
        {rooms?.length ? rooms.map(room => (
          <DropdownMenuItem key={room.id} onSelect={() => onSelect(room.id)}
            data-testid="application-plugins-workbench-room-option" data-variant={room.id} title={room.title}>
            <span className="block truncate">{room.title}</span>
          </DropdownMenuItem>
        )) : (
          <DropdownMenuItem disabled data-testid="application-plugins-workbench-room-status">
            <span role="status">{failed ? t('chat.workbenchRooms.unavailable')
              : rooms ? t('chat.workbenchRooms.empty') : t('chat.workbenchRooms.loading')}</span>
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
