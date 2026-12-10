import React, { useRef, useState } from 'react';
import { X, UserPlus } from 'lucide-react';

export default function InviteModal({ suggestions, existingNames, onInvite, onClose }) {
  const [name, setName] = useState('');
  const [subtitle, setSubtitle] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const backdropMouseDownRef = useRef(false);

  const available = suggestions.filter(
    (s) => !existingNames.some((n) => n.toLowerCase() === s.name.toLowerCase())
  );

  async function handleAdd(n, sub) {
    if (!n.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await onInvite({ name: n.trim(), subtitle: sub.trim() });
      onClose();
    } catch (err) {
      setError(err?.message || 'Failed to invite member');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        backdropMouseDownRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && backdropMouseDownRef.current) {
          onClose();
        }
        backdropMouseDownRef.current = false;
      }}
    >
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="invite-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <h3 id="invite-modal-title">Add Member to Group</h3>
          <button
            type="button"
            className="tg-icon-btn small"
            onClick={onClose}
            aria-label="Close invite modal"
          >
            <X size={16} />
          </button>
        </div>

        <form
          className="modal-body"
          onSubmit={(e) => {
            e.preventDefault();
            handleAdd(name, subtitle);
          }}
        >
          {error && <div className="modal-error" role="alert">{error}</div>}
          <div className="modal-section-title">Custom Guest</div>

          <div className="field">
            <label>Name</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. B.F. Skinner, Carl Rogers, Marcus Aurelius..."
              autoFocus
            />
          </div>

          <div className="field">
            <label>School / Role (optional)</label>
            <input
              type="text"
              value={subtitle}
              onChange={(e) => setSubtitle(e.target.value)}
              placeholder="e.g. Radical Behaviorism"
            />
          </div>

          {available.length > 0 && (
            <>
              <div className="modal-divider" />
              <div className="modal-section-title">Suggested Thinkers</div>
              <div className="field">
                <div className="suggestions-wrap">
                  {available.map((s) => (
                    <button
                      key={s.name}
                      type="button"
                      className="suggestion-chip"
                      onClick={() => handleAdd(s.name, s.subtitle)}
                      disabled={submitting}
                    >
                      + {s.name}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          <div className="modal-actions">
            <button type="button" className="tg-modal-cancel" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="tg-modal-primary" disabled={!name.trim() || submitting}>
              <UserPlus size={15} /> Invite
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
