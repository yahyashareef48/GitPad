import { useEffect, useState } from 'react';

import type { SyncStatusDto } from '../../src/shared/protocol';
import { Icon, type IconName } from './Icon';

/*
 * The sync footer (plan 3.4): a state line, Sync now, Reload, and conflicts.
 *
 * It animates only when the last run actually changed something. Sync runs a
 * few seconds after every pause in typing; a bar that flashed each time would
 * be intolerable, so a no-op sync just updates the timestamp in place.
 */

interface SyncFooterProps {
  readonly status: SyncStatusDto;
  readonly onSyncNow: () => void;
  readonly onSetup: () => void;
  readonly onReload: () => void;
  readonly onOpen: (id: string) => void;
}

export function SyncFooter({ status, onSyncNow, onSetup, onReload, onOpen }: SyncFooterProps) {
  const now = useNow(30_000);
  const [showConflicts, setShowConflicts] = useState(false);

  if (status.state === 'unavailable') {
    return (
      <footer className="sync-footer">
        <span className="sync-footer__line">
          <Icon name="circle-slash" /> {status.message ?? 'Sync is unavailable here.'}
        </span>
      </footer>
    );
  }

  if (status.state === 'off') {
    return (
      <footer className="sync-footer">
        <span className="sync-footer__line sync-footer__line--quiet">
          <Icon name="cloud" /> {status.message ?? 'Notes are only on this device.'}
        </span>
        <button type="button" className="sync-footer__link" onClick={onSetup}>
          Set up sync
        </button>
      </footer>
    );
  }

  const line = describe(status, now);
  const conflicts = status.conflicts;

  return (
    <footer className="sync-footer">
      {conflicts.length > 0 ? (
        <div className="sync-footer__conflicts">
          <button
            type="button"
            className="sync-footer__conflict-toggle"
            aria-expanded={showConflicts}
            onClick={() => setShowConflicts(!showConflicts)}
            title="Notes edited on two devices at once. Both versions were kept; merge them by hand and delete the copy."
          >
            <Icon name="git-merge" />
            {conflicts.length === 1 ? '1 note has two versions' : `${conflicts.length} notes have two versions`}
          </button>
          {showConflicts
            ? conflicts.map((conflict) => (
                <button key={conflict.id} type="button" className="sync-footer__conflict" onClick={() => onOpen(conflict.id)}>
                  {conflict.name}
                </button>
              ))
            : null}
        </div>
      ) : null}

      <div className="sync-footer__row">
        <span
          key={status.changed ? status.lastSyncedAt : undefined}
          className={`sync-footer__line sync-footer__line--${status.state}${status.changed ? ' sync-footer__line--changed' : ''}`}
          title={status.message}
        >
          <Icon name={line.icon} /> {line.text}
        </span>
        <button type="button" className="icon-button" title="Sync now" aria-label="Sync now" onClick={onSyncNow}>
          <Icon name="sync" />
        </button>
        <button type="button" className="icon-button" title="Reload from disk and fetch other devices' changes" aria-label="Reload" onClick={onReload}>
          <Icon name="refresh" />
        </button>
      </div>
    </footer>
  );
}

function describe(status: SyncStatusDto, now: number): { icon: IconName; text: string } {
  switch (status.state) {
    case 'syncing':
      return { icon: 'sync', text: 'Syncing…' };
    case 'pending':
      return { icon: 'circle-outline', text: status.message ?? 'Changes will sync shortly' };
    case 'offline':
      return { icon: 'cloud-offline', text: 'Offline. Changes are saved and will sync later.' };
    case 'paused':
      return { icon: 'warning', text: status.message ?? 'Sync paused' };
    default:
      return {
        icon: 'check',
        text: status.lastSyncedAt === undefined ? 'Synced' : `Synced ${ago(status.lastSyncedAt, now)}`,
      };
  }
}

function ago(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

/** Re-renders periodically so "Synced 4m ago" stays true without new messages. */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
