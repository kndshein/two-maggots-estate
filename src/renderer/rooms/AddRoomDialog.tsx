import { useState } from 'react';
import type { RoomKind } from '../../shared/models';
import { attempt } from '../store/app';
import { estate } from '../estate';
import { r5Danger } from '../lab/flags';

function baseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

export function AddRoomDialog({ onClose }: { onClose: () => void }) {
  const [kind, setKind] = useState<RoomKind>('repo');
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [repos, setRepos] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const pick = async (title: string) => attempt(() => estate.invoke('system.pickFolder', { title }));

  const pickMain = async () => {
    const folder = await pick(kind === 'repo' ? 'Pick the repo folder' : 'Pick the workspace folder');
    if (!folder) return;
    setPath(folder);
    if (!name) setName(baseName(folder));
  };

  const addRepo = async () => {
    const folder = await pick('Pick a repo to attach');
    if (folder && !repos.includes(folder)) setRepos([...repos, folder]);
  };

  const create = async () => {
    setError(null);
    try {
      const input =
        kind === 'repo'
          ? { kind, path, name: name.trim() || undefined }
          : { kind, path, name: name.trim() || undefined, repos };
      await estate.invoke('rooms.create', input);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <div className="dialog-backdrop" onMouseDown={onClose}>
      <div className="dialog" role="dialog" aria-label="Add a room" onMouseDown={(e) => e.stopPropagation()}>
        <h3>Add a room</h3>
        <div className="segmented" role="radiogroup">
          <button
            className={kind === 'repo' ? 'on' : ''}
            onClick={() => setKind('repo')}
            role="radio"
            aria-checked={kind === 'repo'}
          >
            Repo
          </button>
          <button
            className={kind === 'workspace' ? 'on' : ''}
            onClick={() => setKind('workspace')}
            role="radio"
            aria-checked={kind === 'workspace'}
          >
            Workspace
          </button>
        </div>
        <p className="hint">
          {kind === 'repo'
            ? 'A git repo. Agents work in its folder.'
            : 'Any folder, optionally with repos agents work across.'}
        </p>

        <label className="field">
          <span>Folder</span>
          <div className="field-row">
            <input value={path} readOnly placeholder="No folder picked" />
            <button className="btn" onClick={() => void pickMain()}>
              Choose…
            </button>
          </div>
        </label>

        <label className="field">
          <span>Name</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Workshop"
            maxLength={80}
          />
        </label>

        {kind === 'workspace' && (
          <div className="field">
            <span>Repos (optional)</span>
            {repos.map((r) => (
              <div className="field-row repo-row" key={r}>
                <code>{r}</code>
                <button
                  className="link"
                  data-intent={r5Danger()}
                  onClick={() => setRepos(repos.filter((x) => x !== r))}
                >
                  Remove
                </button>
              </div>
            ))}
            <button className="btn" onClick={() => void addRepo()}>
              Attach a repo…
            </button>
          </div>
        )}

        {error && <div className="form-error">{error}</div>}

        <div className="dialog-actions">
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!path} onClick={() => void create()}>
            Add room
          </button>
        </div>
      </div>
    </div>
  );
}
