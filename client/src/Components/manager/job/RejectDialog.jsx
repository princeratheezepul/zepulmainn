import React, { useEffect, useRef, useState } from 'react';

const firstName = (n) => String(n || '').trim().split(/\s+/)[0] || 'this candidate';
const emailOf = (r) => r?.email || r?.resumeDataId?.emailId || '';
const day = (v) => new Date(v).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/**
 * What to tell the manager after "Not a fit", from the status update's
 * response: { success, error? } for toasts, and the fields to patch locally.
 */
export const rejectionOutcome = (data) => {
  const mail = data?.rejectionEmail;
  if (!mail) return { success: 'Marked as not a fit', fields: { status: 'rejected' } };
  if (mail.sent) {
    return { success: `Marked as not a fit · rejection email sent to ${mail.to}`, fields: { status: 'rejected', rejectionEmailSentAt: mail.sentAt } };
  }
  return { success: 'Marked as not a fit', error: `Rejection email not sent: ${mail.reason}`, fields: { status: 'rejected' } };
};

/**
 * Confirms "Not a fit" and offers to email the candidate that they weren't
 * selected. The email is ticked whenever there is an address to send it to and
 * none has gone out before. `onConfirm(notify)` does the update; the dialog
 * stays open until the caller closes it.
 */
const RejectDialog = ({ t, r, open, busy, onCancel, onConfirm }) => {
  const ref = useRef(null);
  const email = emailOf(r);
  const alreadySent = Boolean(r?.rejectionEmailSentAt);
  const canEmail = Boolean(email) && !alreadySent;
  const [notify, setNotify] = useState(canEmail);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) { setNotify(canEmail); el.showModal(); }
    if (!open && el.open) el.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, r?._id]);

  const name = firstName(r?.name);
  const btn = { height: 40, padding: '0 16px', borderRadius: 10, border: `1px solid ${t.line}`, background: t.panel, color: t.text, fontSize: 14 };

  return (
    <dialog
      ref={ref}
      aria-labelledby="reject-title"
      onCancel={(e) => { e.preventDefault(); if (!busy) onCancel(); }}
      onClick={(e) => { if (e.target === ref.current && !busy) onCancel(); }}
      className="zrj-dialog"
      // margin: auto centres a modal dialog; Tailwind's Preflight resets it to 0.
      style={{ width: 'min(440px, calc(100vw - 32px))', margin: 'auto', padding: 0, border: `1px solid ${t.line}`, borderRadius: 16, background: t.panel, color: t.text, boxShadow: '0 24px 60px rgba(0,0,0,0.25)' }}
    >
      <style>{'.zrj-dialog::backdrop{background:rgba(8,12,24,0.45)}'}</style>
      <div style={{ padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <h2 id="reject-title" style={{ margin: 0, fontSize: 18, fontWeight: 700, color: t.text }}>Mark {name} as not a fit?</h2>
          <p style={{ margin: '6px 0 0', fontSize: 14, lineHeight: 1.5, color: t.muted }}>
            {r?.name || 'They'} will move to Rejected and leave the active pipeline.
          </p>
        </div>

        {alreadySent ? (
          <p style={{ margin: 0, padding: '10px 12px', borderRadius: 10, background: t.panel2, fontSize: 13.5, color: t.muted }}>
            A rejection email was already sent on {day(r.rejectionEmailSentAt)}, so another won&apos;t go out.
          </p>
        ) : !email ? (
          <p style={{ margin: 0, padding: '10px 12px', borderRadius: 10, background: t.panel2, fontSize: 13.5, color: t.muted }}>
            There&apos;s no email address on file, so {name} won&apos;t be told.
          </p>
        ) : (
          <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '10px 12px', borderRadius: 10, background: t.panel2, cursor: 'pointer' }}>
            <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} disabled={busy}
              style={{ width: 16, height: 16, marginTop: 3, accentColor: t.accent, flexShrink: 0 }} />
            <span style={{ fontSize: 14, lineHeight: 1.45 }}>
              Send {name} a rejection email
              <span style={{ display: 'block', fontSize: 12.5, color: t.faint, wordBreak: 'break-word' }}>
                A short, polite note to {email} saying they weren&apos;t selected. No reason is given.
              </span>
            </span>
          </label>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="zcc-btn" onClick={onCancel} disabled={busy} style={btn}>Cancel</button>
          <button type="button" className="zcc-btn" onClick={() => onConfirm(canEmail && notify)} disabled={busy}
            style={{ ...btn, border: 0, background: t.danger, color: t.dark ? '#1A0B0B' : '#FFFFFF', fontWeight: 600, opacity: busy ? 0.6 : 1 }}>
            {busy ? 'Saving…' : canEmail && notify ? 'Mark not a fit & email' : 'Mark not a fit'}
          </button>
        </div>
      </div>
    </dialog>
  );
};

export default RejectDialog;
