// Keep normal tests independent of the developer's opted-in queue/provider settings.
// Integration suites explicitly select their own fake providers and queue mode afterwards.
// Legacy suites must not inherit the configured Railway engine from backend/.env.
// SQL suites select isolated connections directly; worker fixtures override this explicitly.
process.env.DB_ENGINE = 'mongo';
process.env.BACKGROUND_JOBS_MODE = 'legacy';
process.env.EMAIL_ENABLED = 'false';
process.env.SEPAY_ENABLED = 'false';
