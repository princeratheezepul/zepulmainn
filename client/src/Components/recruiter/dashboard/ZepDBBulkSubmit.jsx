import React, { useEffect, useRef, useState } from 'react';
import { X, Database, Loader2, CheckCircle2, AlertCircle, Users, RotateCw } from 'lucide-react';
import toast from 'react-hot-toast';

// Scoring hits OpenAI once per candidate — cap parallel calls so a large ZepDB
// match doesn't fire 50 requests at once.
const CONCURRENCY = 4;

const runWithConcurrency = async (items, worker, limit) => {
  let cursor = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      await worker(item);
    }
  });
  await Promise.all(lanes);
};

// What the sourcing run is doing, as reported by the server's progress lines.
const STAGE_LABELS = {
  searching: 'Searching for matching profiles',
  searched: 'Ranking profiles against the job',
  checking: 'Checking profiles',
  contacts: 'Finding email addresses and phone numbers',
  scoring: 'Scoring profiles against the job',
};

// "email & phone", "email" or "phone" for a sourced candidate.
const contactLabel = (c) => [c.email && 'email', c.phone && 'phone'].filter(Boolean).join(' & ');

// Reads a sourcing response: newline-delimited JSON (progress lines, then a
// result or error line) when streamed, plain JSON otherwise.
const readSourcing = async (res, onProgress) => {
  const type = res.headers.get('content-type') || '';
  if (!type.includes('ndjson') || !res.body) {
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || 'ZepDB search failed');
    return data;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result = null;
  const handle = (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.type === 'progress') onProgress(msg);
    else if (msg.type === 'result') result = msg;
    else if (msg.type === 'error') throw new Error(msg.message || 'ZepDB search failed');
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      handle(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
    }
  }
  handle(buffer);
  if (!result) throw new Error('The search was interrupted. Profiles already paid for are saved, so trying again reuses them for free.');
  return result;
};

const statusStyles = {
  pending: { label: 'Queued', className: 'bg-gray-100 text-gray-500' },
  submitting: { label: 'Submitting', className: 'bg-blue-50 text-blue-600' },
  submitted: { label: 'Submitted', className: 'bg-green-50 text-green-700' },
  existing: { label: 'Already in list', className: 'bg-amber-50 text-amber-700' },
  error: { label: 'Failed', className: 'bg-red-50 text-red-600' },
};

/**
 * Bulk submit from ZepDB: searches ZepDB for candidates matching this job and
 * submits every match not already in the job straight to its candidate list
 * (scorecard + resume record) — no picking step.
 */
export default function ZepDBBulkSubmit({ jobId, jobTitle, onClose, onComplete, onViewCandidates, viewLabel = 'View Candidate List', sourcing = false, apiBase = '/api/zepdb', autoStart = false }) {
  // `autoStart` skips the credit confirmation: the caller has already shown the
  // cost and the manager let the countdown run (or pressed Start now).
  // `sourcing` recruiters pull fresh candidates, which costs credits, so they
  // confirm the cost before anything is searched.
  const [phase, setPhase] = useState(sourcing && !autoStart ? 'confirm' : 'searching'); // confirm | searching | submitting | done | empty | error
  const [estimate, setEstimate] = useState(null);
  const [candidates, setCandidates] = useState([]);
  const [statuses, setStatuses] = useState({});    // { candidateId: pending|submitting|submitted|existing|error }
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [errorMessage, setErrorMessage] = useState('');
  const [live, setLive] = useState(null);          // latest sourcing progress line
  const [summary, setSummary] = useState(null);    // sourcing result summary
  const [creditsUsed, setCreditsUsed] = useState(null);
  const searchedRef = useRef(false);
  const doneCountRef = useRef(0);

  const authHeaders = () => {
    const userInfo = JSON.parse(localStorage.getItem('userInfo'));
    return {
      Authorization: `Bearer ${userInfo?.data?.accessToken}`,
      'Content-Type': 'application/json',
    };
  };

  // Step 1 — find every ZepDB candidate matching this job (fast, DB only),
  // then submit all of them that aren't already in the job.
  const search = async () => {
    setPhase('searching');
    setCandidates([]);
    setStatuses({});
    setErrorMessage('');
    setProgress({ done: 0, total: 0 });
    setLive(null);
    setSummary(null);
    setCreditsUsed(null);
    doneCountRef.current = 0;

    try {
      // Sourcing streams its progress so the modal can show how many
      // candidates have been found so far.
      const query = sourcing ? `?stream=1${autoStart ? '&auto=1' : ''}` : '';
      const res = await fetch(
        `${import.meta.env.VITE_BACKEND_URL}${apiBase}/${sourcing ? 'sourcing/search' : 'match-job'}/${jobId}${query}`,
        { method: 'POST', headers: authHeaders() }
      );
      const data = await readSourcing(res, setLive);
      if (data.data.summary) setSummary(data.data.summary);
      if (typeof data.data.creditsUsed === 'number') setCreditsUsed(data.data.creditsUsed);

      const found = data.data.candidates || [];
      if (!found.length) {
        setPhase('empty');
        return;
      }

      setCandidates(found);

      // Candidates already submitted to this job are left as they are.
      const initialStatuses = {};
      found.forEach(c => { initialStatuses[c.id] = c.existing ? 'existing' : 'pending'; });
      setStatuses(initialStatuses);
      await submitCandidates(found.filter(c => !c.existing));
    } catch (err) {
      console.error('ZepDB search error:', err);
      setErrorMessage(err.message || 'Something went wrong');
      setPhase('error');
      toast.error(err.message || 'Failed to search ZepDB');
    }
  };

  // Step 2 — submit the given candidates to this job.
  const submitCandidates = async (toSubmit) => {
    if (!toSubmit.length) {
      setPhase('done');
      return;
    }

    setPhase('submitting');
    doneCountRef.current = 0;
    setProgress({ done: 0, total: toSubmit.length });
    setStatuses(prev => {
      const next = { ...prev };
      toSubmit.forEach(c => { next[c.id] = 'pending'; });
      return next;
    });

    await runWithConcurrency(toSubmit, async (candidate) => {
      setStatuses(prev => ({ ...prev, [candidate.id]: 'submitting' }));
      try {
        const r = await fetch(
          `${import.meta.env.VITE_BACKEND_URL}${apiBase}/score-candidate/${jobId}`,
          {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify({ candidateId: candidate.id }),
          }
        );
        const result = await r.json();
        if (!r.ok || !result.success) throw new Error(result.message || 'Submission failed');
        setStatuses(prev => ({ ...prev, [candidate.id]: result.existing ? 'existing' : 'submitted' }));
      } catch (err) {
        console.error('ZepDB bulk submit failed for candidate:', candidate.id, err);
        setStatuses(prev => ({ ...prev, [candidate.id]: 'error' }));
      } finally {
        doneCountRef.current += 1;
        setProgress({ done: doneCountRef.current, total: toSubmit.length });
      }
    }, CONCURRENCY);

    setPhase('done');
    onComplete?.();
  };

  // Credit estimate shown before a sourcing search runs.
  const loadEstimate = async () => {
    setPhase('confirm');
    setEstimate(null);
    try {
      const res = await fetch(`${import.meta.env.VITE_BACKEND_URL}${apiBase}/sourcing/estimate`, { headers: authHeaders() });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || 'Could not check credits');
      setEstimate(data.data);
    } catch (err) {
      setErrorMessage(err.message || 'Something went wrong');
      setPhase('error');
    }
  };

  // Search on open (sourcing waits for the recruiter to confirm the credits).
  // The ref guard keeps StrictMode's double-mount from firing it twice.
  useEffect(() => {
    if (searchedRef.current) return;
    searchedRef.current = true;
    if (sourcing && !autoStart) loadEstimate();
    else search();
  }, []);

  const alreadyInList = candidates.filter(c => c.existing).length;

  const retryFailed = () => {
    submitCandidates(candidates.filter(c => statuses[c.id] === 'error'));
  };

  const counts = Object.values(statuses).reduce((acc, s) => {
    acc[s] = (acc[s] || 0) + 1;
    return acc;
  }, {});
  const percent = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;
  const busy = phase === 'searching' || phase === 'submitting';
  const retry = sourcing ? loadEstimate : search;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="bg-white w-full max-w-2xl max-h-[85vh] rounded-2xl shadow-xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center gap-3 px-6 py-4 border-b border-gray-100 flex-shrink-0">
          <div className="w-9 h-9 rounded-full bg-blue-50 flex items-center justify-center flex-shrink-0">
            <Database size={18} className="text-blue-600" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="font-bold text-gray-900 text-sm">Upload Resumes from ZepDB</div>
            <div className="text-xs text-gray-400 truncate">
              {phase === 'submitting' ? `Submitting matched candidates to ${jobTitle}`
                : phase === 'done' ? `Submitted to ${jobTitle}`
                : `Matching candidates for ${jobTitle}`}
            </div>
          </div>
          <button
            onClick={onClose}
            disabled={busy}
            className={`text-gray-400 hover:text-gray-700 ${busy ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer'}`}
            title={busy ? 'Please wait until submission finishes' : 'Close'}
          >
            <X size={20} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5">
          {phase === 'confirm' && (
            <div className="flex flex-col items-center justify-center gap-4 py-10 text-center">
              {!estimate ? (
                <Loader2 className="w-10 h-10 text-blue-600 animate-spin" />
              ) : (
                <>
                  <div className="w-12 h-12 rounded-full bg-blue-50 flex items-center justify-center">
                    <Database size={22} className="text-blue-600" />
                  </div>
                  <div className="text-sm text-gray-700 max-w-sm">
                    {estimate.typicalCredits ? (
                      <>
                        This search usually uses about{' '}
                        <span className="font-bold text-gray-900">{estimate.typicalCredits} credits</span>
                        {' '}(never more than {estimate.maxCredits}) to find the {estimate.candidateLimit} best-matching candidates with contact details for this job.
                      </>
                    ) : (
                      <>
                        This search will use up to{' '}
                        <span className="font-bold text-gray-900">{estimate.maxCredits} credits</span>
                        {' '}to find the {estimate.candidateLimit} best-matching candidates with contact details for this job.
                      </>
                    )}
                  </div>
                  <div className="text-xs text-gray-500">
                    {estimate.creditsRemaining !== null ? `${estimate.creditsRemaining} credits available` : 'Credit balance unavailable'}
                    {' · '}you are only charged for what is used
                  </div>
                  {!estimate.enoughCredits && (
                    <div className="text-xs text-red-600 bg-red-50 border border-red-100 rounded-lg px-4 py-2">
                      Not enough credits for this search.
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {phase === 'searching' && !(sourcing && live) && (
            <div className="flex flex-col items-center justify-center gap-3 py-12">
              <Loader2 className="w-10 h-10 text-blue-600 animate-spin" />
              <div className="text-sm font-medium text-gray-700">Searching ZepDB...</div>
              <div className="text-xs text-gray-400">Finding every candidate that matches this job</div>
            </div>
          )}

          {phase === 'searching' && sourcing && live && (
            <div className="flex flex-col items-center justify-center gap-4 py-10">
              <Loader2 className="w-10 h-10 text-blue-600 animate-spin" />
              <div className="text-center">
                <div className="text-2xl font-bold text-gray-900">
                  {live.found} <span className="text-base font-medium text-gray-400">of {live.target}</span>
                </div>
                <div className="text-sm text-gray-600">candidates found</div>
              </div>
              <div className="w-full max-w-sm bg-gray-200 rounded-full h-2">
                <div
                  className="bg-blue-600 h-2 rounded-full transition-all duration-500"
                  style={{ width: `${Math.round((live.found / Math.max(1, live.target)) * 100)}%` }}
                />
              </div>
              <div className="text-xs text-gray-500 text-center">
                {STAGE_LABELS[live.stage] || 'Working'}…
                <div className="mt-1 text-gray-400">
                  {live.checked} profile{live.checked === 1 ? '' : 's'} checked · {live.withContact ?? 0} with contact details · {live.qualified} cleared the bar · {live.creditsUsed} credits used
                </div>
              </div>
            </div>
          )}

          {phase === 'empty' && (
            <div className="flex flex-col items-center justify-center gap-3 py-12">
              <div className="text-4xl text-gray-300">🔍</div>
              <div className="text-sm text-gray-600">
                {sourcing ? 'No matching profiles were found for this job. Try broadening its title, skills or location.' : 'No matching candidates found in ZepDB.'}
              </div>
              <button onClick={retry} className="text-blue-600 text-sm underline cursor-pointer">Try again</button>
            </div>
          )}

          {phase === 'error' && (
            <div className="flex flex-col items-center justify-center gap-3 py-12">
              <AlertCircle className="w-10 h-10 text-red-400" />
              <div className="text-sm text-gray-700">{errorMessage}</div>
              <button
                onClick={retry}
                className="flex items-center gap-2 text-blue-600 text-sm cursor-pointer hover:underline"
              >
                <RotateCw size={14} /> Retry
              </button>
            </div>
          )}

          {(phase === 'submitting' || phase === 'done') && (
            <div className="space-y-4">
              {phase === 'submitting' && (
                <div className="bg-gray-50 rounded-lg px-4 py-3 border border-gray-100">
                  <div className="flex items-center justify-between mb-1.5">
                    <div className="text-xs font-medium text-gray-700">Submitting resumes to this job...</div>
                    <div className="text-xs font-bold text-blue-600">{percent}%</div>
                  </div>
                  <div className="w-full bg-gray-200 rounded-full h-2">
                    <div
                      className="bg-blue-600 h-2 rounded-full transition-all duration-300"
                      style={{ width: `${percent}%` }}
                    />
                  </div>
                  <div className="text-xs text-gray-400 mt-1">{progress.done} of {progress.total} submitted</div>
                </div>
              )}

              {phase === 'done' && (
                <div className="bg-green-50 border border-green-100 rounded-lg px-4 py-3 flex items-start gap-3">
                  <CheckCircle2 size={18} className="text-green-600 flex-shrink-0 mt-0.5" />
                  <div className="text-sm text-green-800">
                    <div className="font-semibold">Done — {counts.submitted || 0} resume{(counts.submitted || 0) === 1 ? '' : 's'} submitted</div>
                    <div className="text-xs text-green-700 mt-0.5">
                      {counts.existing ? `${counts.existing} already in the candidate list. ` : ''}
                      {counts.error ? `${counts.error} failed — retry to try them again.` : ''}
                      {!counts.existing && !counts.error ? 'Every matched candidate was added to this job.' : ''}
                    </div>
                  </div>
                </div>
              )}

              {sourcing && summary && (summary.below > 0 || summary.stoppedEarly || summary.outOfCredits || summary.budgetReached || summary.noContact > 0 || summary.scoringFailed > 0) && (
                <div className="bg-amber-50 border border-amber-100 rounded-lg px-4 py-3 text-xs text-amber-800 space-y-1">
                  {summary.below > 0 && (
                    <div>
                      <span className="font-semibold">{summary.strong} cleared the quality bar</span> (CV score above 70 with a strong skill match).
                      {' '}The other {summary.below} are the best of the rest, shown with their real score.
                    </div>
                  )}
                  {summary.noContact > 0 && (
                    <div>
                      Every candidate has an email or phone number. {summary.noContact} profile{summary.noContact === 1 ? '' : 's'} with neither {summary.noContact === 1 ? 'was' : 'were'} skipped without being charged.
                    </div>
                  )}
                  {summary.stoppedEarly && (
                    <div>Stopped early: very few profiles matched this job, so no more credits were spent. Broadening the job's skills or experience may find more.</div>
                  )}
                  {summary.budgetReached && !summary.outOfCredits && (
                    <div>Stopped at the {summary.budget}-credit limit for one search.</div>
                  )}
                  {summary.outOfCredits && <div>Sourcing credits ran out during the search.</div>}
                  {summary.scoringFailed > 0 && (
                    <div>{summary.scoringFailed} profile{summary.scoringFailed === 1 ? '' : 's'} couldn't be scored and {summary.scoringFailed === 1 ? 'is' : 'are'} ranked by profile match instead.</div>
                  )}
                </div>
              )}

              <div className="flex items-center justify-between gap-3">
                <div className="text-xs text-gray-500 font-medium">
                  {candidates.length} candidate{candidates.length === 1 ? '' : 's'} matched in ZepDB
                  {alreadyInList > 0 ? ` · ${alreadyInList} already in this job` : ''}
                  {sourcing && creditsUsed !== null ? ` · ${creditsUsed} credits used` : ''}
                </div>
              </div>

              <div className="space-y-2">
                {candidates.map((c) => {
                  const status = statuses[c.id] || 'pending';
                  const style = statusStyles[status];
                  return (
                    <div key={c.id} className="flex items-center gap-3 border border-gray-200 rounded-lg px-4 py-2.5">
                      <div className="w-8 h-8 rounded-full bg-blue-100 text-blue-600 flex items-center justify-center text-xs font-bold flex-shrink-0">
                        {c.name?.charAt(0)?.toUpperCase() || '?'}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="font-semibold text-gray-900 text-sm truncate">{c.name}</div>
                        <div className="text-xs text-gray-400 truncate">
                          {c.role} · {c.experienceYears}y exp{contactLabel(c) ? ` · ${contactLabel(c)}` : ''}
                        </div>
                      </div>
                      {typeof c.relevance === 'number' && (
                        <span
                          title="How closely this profile matches the job's skills, title and experience"
                          className={`text-xs font-semibold px-2 py-1 rounded-full flex-shrink-0 ${
                            c.relevance >= 60 ? 'bg-green-50 text-green-700' : c.relevance >= 40 ? 'bg-blue-50 text-blue-700' : 'bg-gray-100 text-gray-600'
                          }`}
                        >
                          {c.relevance}% match
                        </span>
                      )}
                      {c.fit === 'below' && (
                        <span
                          title="Didn't clear the quality bar (CV score above 70 with a strong skill match), but is among the best profiles found"
                          className="text-xs font-semibold px-2 py-1 rounded-full flex-shrink-0 bg-amber-50 text-amber-700"
                        >
                          Below bar
                        </span>
                      )}
                      {status === 'submitting' ? (
                        <div className="w-4 h-4 border-2 border-blue-300 border-t-blue-600 rounded-full animate-spin flex-shrink-0" />
                      ) : null}
                      <span className={`text-xs font-semibold px-2 py-1 rounded-full flex-shrink-0 ${style.className}`}>
                        {style.label}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex-shrink-0 px-6 py-3 border-t border-gray-100 flex justify-end gap-3">
          {phase === 'done' && counts.error > 0 && (
            <button
              onClick={retryFailed}
              className="flex items-center gap-2 border border-gray-300 text-gray-700 text-sm font-semibold px-4 py-2 rounded-lg hover:bg-gray-50 transition-colors cursor-pointer"
            >
              <RotateCw size={14} /> Retry failed
            </button>
          )}
          {phase === 'done' && onViewCandidates && (
            <button
              onClick={onViewCandidates}
              className="flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold px-5 py-2 rounded-lg transition-colors cursor-pointer"
            >
              <Users size={16} /> {viewLabel}
            </button>
          )}
          <button
            onClick={onClose}
            disabled={busy}
            className={`text-sm font-semibold px-5 py-2 rounded-lg transition-colors ${
              busy
                ? 'bg-gray-100 text-gray-400 cursor-not-allowed'
                : 'border border-gray-300 text-gray-700 hover:bg-gray-50 cursor-pointer'
            }`}
          >
            {phase === 'confirm' ? 'Cancel' : 'Close'}
          </button>
          {phase === 'confirm' && (
            <button
              onClick={search}
              disabled={!estimate || !estimate.enoughCredits}
              className={`flex items-center gap-2 text-sm font-semibold px-5 py-2 rounded-lg transition-colors ${
                !estimate || !estimate.enoughCredits
                  ? 'bg-gray-100 text-gray-400 cursor-not-allowed'
                  : 'bg-blue-600 hover:bg-blue-700 text-white cursor-pointer'
              }`}
            >
              <Database size={16} />
              Search ZepDB
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
