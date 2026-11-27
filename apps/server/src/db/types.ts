// Shared database/domain types used across domain modules and pages.

/** When performing timer test heats, the current roundid is set to this value. */
export const TIMER_TEST_ROUNDID = -100;

/** The currently-running round and heat, as get_running_round() returns it. */
export interface RunningRound {
  use_master_sched: number;
  use_points: number;
  now_racing: number;
  class: string;
  roundid: string | number | boolean | null | undefined;
  classid?: string | number | boolean | null | undefined;
  heat?: string | number | boolean | null | undefined;
  round?: string | number | boolean | null | undefined;
}
