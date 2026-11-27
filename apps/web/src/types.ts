// Shared browser-side TypeScript interfaces matching the DerbyNext server JSON API.

export interface LiveLaneEntry {
  lane: number;
  color: string;
  carNumber: string | number | null;
  name: string;
  carName: string;
  finishTime: string | number | null;
  finishPlace: number | null;
}

export interface LiveRoundSummary {
  roundid: number;
  round: number;
  classid: number;
  className: string;
  roundName: string;
  rosterSize: number;
  passedCount: number;
  heatsScheduled: number;
  heatsRun: number;
  isCurrent: boolean;
}

export interface LiveRaceState {
  nowRacing: boolean;
  /** DerbyNext's autopilot, and the group it's waiting on to check in */
  autopilot?: {
    on: boolean;
    waiting: { classid: number; group: string; checkedIn: number; total: number } | null;
    /** A heat the bad-result guard held for the coordinator */
    check: { roundid: number; heat: number; group: string; lanes: { lane: number; carnumber: string; time: number }[];
      usual: { low: number; high: number } } | null;
  };
  usePoints: boolean;
  className: string;
  roundid: number;
  round: number;
  heat: number;
  numberOfHeats: number;
  timer: {
    state: number;
    message: string;
    lanes: number;
    /** The timer can start heats itself (an automatic gate release) */
    remoteStart: boolean;
    /** The server is playing the timer (Settings: simulated timer) */
    simulated: boolean;
    /** No timer: a finish-line phone enters places */
    none?: boolean;
  };
  lanes: LiveLaneEntry[];
  rounds: LiveRoundSummary[];
}

export interface RacerItem {
  racerid: number;
  firstname: string;
  lastname: string;
  carnumber: string | number | null;
  carname: string;
  partition: string;
  className: string;
  rankName: string;
  passed: boolean;
  exclude: boolean;
}

export interface OndeckChartEntry {
  resultid: number;
  roundid: number;
  heat: number;
  lane: number;
  racerid: number;
  name: string;
  carnumber: number;
  masterheat: number | null;
  result: string;
}

export interface OndeckResponse {
  next: { roundid: number; heat: number } | null;
  chart: OndeckChartEntry[];
  laneCount: number;
}

export interface StandingsCatalogEntry {
  name: string;
  key: string;
  presentation: string;
}

export interface StandingsRow {
  racerid: number;
  roundid: number;
  carnumber: number;
  name: string;
  carname: string;
  className: string;
  rankName: string;
  heats: number;
  avg: string;
  best: string;
  worst: string;
  places: Record<string, string | number>;
}

export interface StandingsResponse {
  usePoints: boolean;
  catalog: StandingsCatalogEntry[];
  rows: StandingsRow[];
  /** Each group's and subgroup's standings key, by id */
  classKeys: Record<string, string>;
  rankKeys: Record<string, string>;
}

export interface SettingsResponse {
  laneCount: number;
  usePoints: boolean;
  dropSlowest: boolean;
  useMasterSched: boolean;
  trackLength: number;
  nameStyle: number;
  rounds: LiveRoundSummary[];
  simulatedTimer: SimulatedTimerSettings;
  localTimer: LocalTimerSettings;
}

/** The track timer plugged into the server's computer */
export interface LocalTimerSettings {
  enabled: boolean;
  state: 'off' | 'searching' | 'connected';
  port: string;
  model: string;
  identifier: string;
  problem: string;
  ports: { path: string; label: string }[];
  chosenPort: string;
  chosenModel: string;
  models: { key: string; name: string }[];
}

export interface SimulatedTimerSettings {
  enabled: boolean;
  start: 'auto' | 'remote';
  delay: number;
  minTime: number;
  maxTime: number;
  dnfRate: number;
  tieRate: number;
  realTimerConnected: boolean;
  /** Why it turned itself off, if it did */
  offReason: string;
}

export interface KioskSummaryItem {
  name: string;
  address: string;
  page: string;
  /** The page's display name */
  pageName: string;
  /** The display's settings (which standings, confetti, QR link...) */
  parameters: Record<string, unknown>;
  age: number;
  reload: boolean;
}

export interface SceneItem {
  sceneid: number;
  name: string;
  /** What the scene shows on each kiosk name */
  kiosks: { name: string; page: string; pageName: string; parameters: Record<string, unknown> }[];
}

export interface KioskPageOption {
  brief: string;
  full: string;
}

export interface KiosksResponse {
  currentScene: string;
  kiosks: KioskSummaryItem[];
  scenes: SceneItem[];
  /** Screen names scenes use, "Main" first */
  screenNames: string[];
  pages: KioskPageOption[];
  choices: {
    standings: { name: string; value: Record<string, string | number> }[];
    classes: { classid: number; name: string }[];
  };
}

export interface LaneBiasStats {
  lane: number;
  runs: number;
  dnfs: number;
  mean: number;
  variance: number;
}

export interface HistoryResponse {
  bias: {
    lanes: LaneBiasStats[];
    verdict?: {
      biased: boolean;
      fStatistic: number;
      df1: number;
      df2: number;
      criticalValue: number | null;
    };
    noVariation?: boolean;
  };
  events: Array<{ received: string; heat: string; text: string }>;
}

export interface AwardItem {
  awardkey: string;
  awardname: string;
  awardtype: string;
  class: string | null;
  rank: string | null;
  firstname: string | null;
  lastname: string | null;
  carnumber: number | null;
  carname: string | null;
}

export interface AwardsResponse {
  currentKey: string;
  revealed: boolean;
  awards: AwardItem[];
}

export interface RacerHeatResult {
  round: number;
  className: string;
  heat: number;
  lane: number;
  finishtime: string;
  finishplace: number | null;
}

export interface RacerResultsEntry {
  racerid: number;
  carnumber: number;
  name: string;
  carname: string;
  className: string;
  heats: RacerHeatResult[];
}

export interface RacerResultsResponse {
  usePoints: boolean;
  racers: RacerResultsEntry[];
}

export interface JudgingAwardItem {
  awardid: number;
  awardname: string;
  awardtype: string;
  racerid: number | null;
  winnerName: string | null;
  carnumber: number | null;
}

export interface JudgingRacerOption {
  racerid: number;
  carnumber: number;
  name: string;
  carname: string;
}

export interface JudgingResponse {
  awards: JudgingAwardItem[];
  racers: JudgingRacerOption[];
}

export interface ExportSheet {
  key: string;
  title: string;
  rows: unknown[][];
}

export interface ExportResponse {
  sheets: ExportSheet[];
}

export interface LibraryRacer {
  racerid: number;
  carnumber: number | string | null;
  name: string;
  carname: string;
  className: string;
  /** The photo's file name, if the racer has one */
  photo: string | null;
  /** The racer's photo isn't in the folder any more */
  lost: boolean;
}

/** /api/photos: a photo repository's pictures and the racers they belong to */
export interface PhotoLibrary {
  repo: 'head' | 'car';
  folder: string;
  writable: boolean;
  trouble: string | null;
  cacheBreaker: number;
  groupLabel: string;
  racers: LibraryRacer[];
  photos: { name: string; assignedTo: number[] }[];
}
