const stages = new Set(['fetch', 'parse', 'profile', 'save', 'login', 'task']);
const codes = new Set(['network', 'timeout', 'response', 'quota', 'storage', 'http',
    'login', 'parse', 'runtime', 'stopped', 'task', 'mailError', 'mailRepeated',
    'photoIncomplete', 'annotationIncomplete', 'doulistIncomplete',
    'mailEmpty', 'mailFormat', 'mailPagination', 'mailContact', 'mailMessage',
    'mailIncomplete', 'mailDenied', 'mailRate', 'statusIncomplete', 'statusFormat', 'statusRepeated']);
const details = new WeakMap();

// Only counts and ordinals supplied by the task may cross into session logs.
// List and conversation numbers are ordinals in the run, never database IDs.
export function diagnosticCounts(context = {}) {
    const result = {};
    for (const key of ['completion', 'total', 'discovered', 'messages', 'count', 'duplicates', 'stored', 'skipped',
        'reposts', 'illustrated', 'unavailable']) {
        const value = context[key];
        if (Number.isSafeInteger(value) && value >= 0) result[key] = value;
    }
    for (const key of ['page', 'list', 'conversation', 'batch']) {
        const value = context[key];
        if (Number.isSafeInteger(value) && value > 0 && (!['page', 'list'].includes(key) || value <= 100000)) result[key] = value;
    }
    const status = context.status;
    if (Number.isInteger(status) && status >= 100 && status <= 599) result.status = status;
    return result;
}

// Messages are for the person running the backup. Diagnostics must never
// include those messages, response contents, URLs or arbitrary error fields.
export default class TaskError extends Error {
    constructor(message, context) {
        super(message);
        if (context) TaskError.annotate(this, context);
    }

    // A task can add page context to a fetch error without modifying the
    // original exception (including frozen objects and DOMExceptions).
    static annotate(error, context) {
        if (!error || typeof error !== 'object') error = new Error();
        const {stage, code} = context;
        const data = {...details.get(error), ...diagnosticCounts(context)};
        if (stages.has(stage)) data.stage = stage;
        if (codes.has(code)) data.code = code;
        details.set(error, data);
        return error;
    }

    static diagnostic(error) {
        const data = details.get(error) || {};
        if (data.code) return {...data};
        let code;
        if (error?.name === 'TimeoutError') code = 'timeout';
        // An IndexedDB write can be wrapped by Dexie in a ModifyError.
        else if ([error, error?.inner, error?.failures?.[0]].some(cause => cause?.name === 'QuotaExceededError')) code = 'quota';
        else if (data.status >= 400) code = 'http';
        else if (error?.name === 'SyntaxError') code = 'response';
        else if (data.stage === 'fetch' || error?.name === 'NetworkError') code = 'network';
        else if (data.stage === 'parse') code = 'parse';
        else if (data.stage === 'save' || ['DatabaseClosedError', 'ConstraintError', 'TransactionInactiveError',
            'InvalidStateError', 'DataError', 'DataCloneError'].includes(error?.name)) code = 'storage';
        else code = error instanceof TaskError ? 'task' : 'runtime';
        return {...data, code};
    }
}
