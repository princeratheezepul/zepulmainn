import { useState } from 'react';
import { Plus, Trash2, Check, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { Card, PrimaryButton, GhostButton } from '../../../dashboard/DashboardUI';
import { sendUsage } from './vertexFormat';
import { n0, dateLabel } from './vertexReportFormat';

const inputClass =
  'border border-[#e7ebf2] rounded-lg bg-white text-xs px-3 py-[8px] outline-none focus:border-[#c7d5ff] w-full';

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** A <input type="date"> value as the start of that day, local time. */
const startOfDay = (value) => new Date(`${value}T00:00:00`).toISOString();

const BalanceEditor = ({ purchase, onSaved }) => {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(purchase.balanceBefore ?? '');
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      await sendUsage('PATCH', `purchases/${purchase.id}`, { balanceBefore: value === '' ? null : Number(value) });
      setEditing(false);
      onSaved();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <button
        type="button"
        className="text-[11px] text-[#024bff] hover:underline cursor-pointer"
        onClick={() => setEditing(true)}
        title="Credits left just before this purchase. With it, credits used since the purchase is one number instead of a range."
      >
        {purchase.balanceBefore == null ? 'Add' : n0(purchase.balanceBefore)}
      </button>
    );
  }
  return (
    <span className="inline-flex items-center gap-1">
      <input
        type="number"
        min="0"
        step="1"
        className={`${inputClass} w-[90px] py-[5px]`}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="unknown"
        aria-label="Balance before the purchase"
        autoFocus
      />
      <button type="button" className="p-1 rounded hover:bg-[#eaf8f1] text-[#159b65] cursor-pointer" onClick={save} disabled={saving} aria-label="Save">
        <Check size={14} />
      </button>
      <button type="button" className="p-1 rounded hover:bg-[#f0f2f5] text-[#778092] cursor-pointer" onClick={() => setEditing(false)} aria-label="Cancel">
        <X size={14} />
      </button>
    </span>
  );
};

/**
 * DataVertex credit purchases: what the usage report measures against.
 * DataVertex itself reports only a lifetime total.
 */
export const VertexPurchases = ({ purchases, onChanged, tz }) => {
  const [form, setForm] = useState({ at: today(), credits: '', balanceBefore: '', note: '' });
  const [saving, setSaving] = useState(false);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const add = async (e) => {
    e.preventDefault();
    if (!form.at || !form.credits) {
      toast.error('Give the date and the number of credits.');
      return;
    }
    setSaving(true);
    try {
      const created = await sendUsage('POST', 'purchases', {
        at: startOfDay(form.at),
        credits: Number(form.credits),
        balanceBefore: form.balanceBefore === '' ? null : Number(form.balanceBefore),
        note: form.note,
      });
      setForm({ at: today(), credits: '', balanceBefore: '', note: '' });
      toast.success(`Added the ${n0(created.credits)}-credit purchase.`);
      onChanged(created.id);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  const remove = async (p) => {
    if (!window.confirm(`Delete the ${n0(p.credits)}-credit purchase on ${dateLabel(p.at, tz)}?`)) return;
    try {
      await sendUsage('DELETE', `purchases/${p.id}`);
      onChanged();
    } catch (err) {
      toast.error(err.message);
    }
  };

  return (
    <Card className="p-[17px]">
      <div className="mb-3">
        <b className="text-sm">Credit purchases</b>
        <div className="text-[11px] text-[#778092] mt-0.5">
          DataVertex reports only a lifetime total, so record each purchase here. Pick one as the report period to see how much of it is used.
        </div>
      </div>

      {purchases.length > 0 && (
        <div className="overflow-x-auto mb-4">
          <table className="w-full min-w-[620px] border-collapse text-[11px]">
            <thead>
              <tr className="text-left text-[9px] uppercase font-bold text-[#8991a0]">
                <th className="py-2 pr-3">Date</th>
                <th className="py-2 pr-3 text-right">Credits</th>
                <th className="py-2 pr-3 text-right">Balance before</th>
                <th className="py-2 pr-3">Note</th>
                <th className="py-2 pr-3">Added by</th>
                <th className="py-2" />
              </tr>
            </thead>
            <tbody>
              {purchases.map((p) => (
                <tr key={p.id} className="border-t border-[#f0f2f5]">
                  <td className="py-2 pr-3">{dateLabel(p.at, tz)}</td>
                  <td className="py-2 pr-3 text-right tabular-nums font-bold">{n0(p.credits)}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">
                    <BalanceEditor purchase={p} onSaved={() => onChanged()} />
                  </td>
                  <td className="py-2 pr-3 text-[#5d6676]">{p.note || '—'}</td>
                  <td className="py-2 pr-3 text-[#5d6676]">{p.addedBy || '—'}</td>
                  <td className="py-2 text-right">
                    <button
                      type="button"
                      className="p-1.5 rounded hover:bg-[#fff0f0] text-[#b23a3a] cursor-pointer"
                      onClick={() => remove(p)}
                      aria-label={`Delete the purchase on ${dateLabel(p.at, tz)}`}
                    >
                      <Trash2 size={13} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <form onSubmit={add} className="grid grid-cols-2 md:grid-cols-[150px_120px_140px_1fr_auto] gap-2 items-end">
        <label className="text-[10px] text-[#778092]">
          Date
          <input type="date" className={`${inputClass} mt-1`} value={form.at} max={today()} onChange={set('at')} required />
        </label>
        <label className="text-[10px] text-[#778092]">
          Credits bought
          <input type="number" min="1" step="1" className={`${inputClass} mt-1`} value={form.credits} onChange={set('credits')} placeholder="5000" required />
        </label>
        <label className="text-[10px] text-[#778092]">
          Balance before (optional)
          <input type="number" min="0" step="1" className={`${inputClass} mt-1`} value={form.balanceBefore} onChange={set('balanceBefore')} placeholder="unknown" />
        </label>
        <label className="text-[10px] text-[#778092] col-span-2 md:col-span-1">
          Note
          <input type="text" maxLength={200} className={`${inputClass} mt-1`} value={form.note} onChange={set('note')} placeholder="Invoice or plan name" />
        </label>
        <PrimaryButton type="submit" disabled={saving} className="inline-flex items-center gap-1.5 justify-center">
          <Plus size={13} /> {saving ? 'Adding…' : 'Add purchase'}
        </PrimaryButton>
      </form>
    </Card>
  );
};

export const PurchasesToggle = ({ open, onClick, count }) => (
  <GhostButton onClick={onClick} aria-expanded={open}>
    {open ? 'Hide purchases' : `Purchases${count ? ` (${count})` : ''}`}
  </GhostButton>
);
