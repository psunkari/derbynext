// What each role may do: bit flags, as stored in sessions and DerbyNet's roles.

export const Permission = {
  ViewRaceResults: 1,
  ViewAwards: 2,
  CheckInRacers: 4,
  RevertCheckIn: 8,
  RegisterNewRacer: 32,
  EditRacer: 64,
  AssignRacerImage: 128,
  Judging: 256,
  ControlRace: 512,
  PresentAwards: 1024,
  EditAwards: 2048,
  TimerMessage: 4096,
  PhotoUpload: 8192,
  SetUp: 32768,
  Administration: 65536,
} as const;

export type PermissionFlag = (typeof Permission)[keyof typeof Permission];
