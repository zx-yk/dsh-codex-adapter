/** Stop an unattended worker and hand its unresolved request back to its caller. */
export function installWorkerQuestionHandoff(agentCtx, job, publish, currentJob) {
  return agentCtx.on('user-questions/request', (request) => {
    const target = typeof currentJob === 'function' ? (currentJob() ?? job) : job;
    const questions = Array.isArray(request?.questions) ? request.questions.slice(0, 16).map(q => ({
      id: String(q.id ?? '').slice(0, 200),
      question: String(q.question ?? '').slice(0, 4000),
      ...(typeof q.detail === 'string' ? { detail: q.detail.slice(0, 12000) } : {}),
      ...(Array.isArray(q.options) ? { options: q.options.slice(0, 32).map(o => ({ label: String(o.label ?? '').slice(0, 500) })) } : {}),
    })) : [];
    target.status = 'needs_input';
    target.disposing = true;
    target.questions = questions;
    target.result = JSON.stringify({ needs_input: true, questions, instruction: 'Obtain the required answer or approval from the user, then dispatch a new task with that answer. An unanswered question grants no permission.' });
    target.error = 'Worker stopped for an unresolved question; no option was selected automatically.';
    publish(target);
    // Dispose the runtime, not merely tell the model to stop: it must not run
    // another step after an unanswered overwrite/permission question. While
    // this is in flight, status must keep the cwd lock: flipping to
    // needs_input is not proof that the old runtime has stopped writing.
    const clearDisposing = () => {
      target.disposing = false;
      target.workspaceHeld = false;
      publish(target);
    };
    try { Promise.resolve(target.handle?.dispose()).catch(() => {}).finally(() => { target.handle = null; clearDisposing(); }); }
    catch { clearDisposing(); }
    const error = new Error(target.error + ' Return the unresolved question to the orchestrator.');
    error.name = 'UserQuestionError'; error.code = 'UNATTENDED_WORKER';
    return Promise.reject(error);
  }, true);
}
