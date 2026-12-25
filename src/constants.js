/**
 * Shared process-tree specification constants (kept equal to fnetai/cli src/builder/common/process-spec.json
 * and the Rust port's constants.rs.njk).
 */
export const SPEC = Object.freeze({
  GRACE: 5000,
  LOOK: 100,
  KILL_POLL: 5,
  KILL_TRIES: 50,
  TWICE: 500,
  SETTLE_WAIT: 50,
  HEARD_WINDOW: 200,
  HEARD_POLL: 10,
  HEARD_TRIES: 8,
  SIGNALS: Object.freeze({
    SIGINT: 130,
    SIGTERM: 143,
    SIGHUP: 129,
    SIGQUIT: 131,
  }),
  FNET_RUNS_ENV: 'FNET_RUNS',
  FNET_RUNS_SEP: ':',
  FNET_RUN_FDS_ENV: 'FNET_RUN_FDS',
  FNET_RUN_FDS_SEP: ',',
  FNET_RUN_FD_KV: '=',
  MEETING_PREFIX: 'fnet-ending-',
});
