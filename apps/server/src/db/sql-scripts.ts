// DerbyNet's SQLite scripts (from its website/sql/sqlite/*.inc), as run by
// database.execute and when a new database is set up; update-schema, which
// depends on the database it runs on, is in derbynet/sql-script.ts.
//
// DerbyNext's default scenes use one screen, Main (DerbyNet's also set up
// Aux1 and Aux2), and Check-In shows Please Check In instead of a slideshow.

/** The schema version the "schema" script creates. */
export const EXPECTED_SCHEMA_VERSION = 10;

export const SQL_SCRIPTS: Readonly<Record<string, readonly string[]>> = {
  schema: [
    "DROP TABLE IF EXISTS `Awards`",
    "CREATE TABLE `Awards` (  `awardid` INTEGER PRIMARY KEY,   `awardname` VARCHAR(100) NOT NULL,   `awardtypeid` INTEGER NOT NULL DEFAULT 1,   `classid` INTEGER,   `rankid` INTEGER,   `racerid` INTEGER DEFAULT 0,   `sort` INTEGER DEFAULT 0)",
    "CREATE INDEX IF NOT EXISTS Awards_awardtypeid ON Awards(awardtypeid)",
    "CREATE INDEX IF NOT EXISTS Awards_awardname ON Awards(awardname)",
    "CREATE INDEX IF NOT EXISTS Awards_classid ON Awards(classid)",
    "CREATE INDEX IF NOT EXISTS Awards_rankid ON Awards(rankid)",
    "CREATE INDEX IF NOT EXISTS Awards_sort ON Awards(sort)",
    "DROP TABLE IF EXISTS `AwardTypes`",
    "CREATE TABLE `AwardTypes` (  `awardtypeid` INTEGER PRIMARY KEY,   `awardtype` VARCHAR(15) NOT NULL)",
    "DROP TABLE IF EXISTS CheckinAudit",
    "CREATE TABLE CheckinAudit\t(\tseq    INTEGER PRIMARY KEY,\tstmt   VARCHAR (250),\ttstamp DATETIME\t)",
    "DROP TABLE IF EXISTS Events",
    "CREATE TABLE Events (  seq     INTEGER PRIMARY KEY,\ttstamp  DATETIME,\taction  INTEGER,  racerid INTEGER,  classid INTEGER,  rankid  INTEGER,  roundid INTEGER,  heat    INTEGER,  finishid  INTEGER,  other   VARCHAR(250)\t)",
    "DROP TABLE IF EXISTS `Classes`",
    "CREATE TABLE `Classes` (  `classid` INTEGER PRIMARY KEY,   `class` VARCHAR(75) NOT NULL UNIQUE COLLATE NOCASE,  `constituents` VARCHAR(100) DEFAULT '',  `rankids` VARCHAR(100) DEFAULT '', `durable` INTEGER, `ntrophies` INTEGER DEFAULT -1,  `sortorder` INTEGER)",
    "DROP TABLE IF EXISTS ConstituentClasses",
    "CREATE TABLE ConstituentClasses (  antecedent INTEGER,  dependent  INTEGER,  UNIQUE (antecedent, dependent))",
    "DROP TABLE IF EXISTS `RaceChart`",
    "CREATE TABLE `RaceChart` (  `resultid` INTEGER PRIMARY KEY,   `classid` INTEGER,   `roundid` INTEGER NOT NULL,   `heat` INTEGER NOT NULL,   `lane` INTEGER NOT NULL,   `racerid` INTEGER,   `chartnumber` INTEGER,   `finishtime` DOUBLE NULL,   `finishplace` INTEGER,   `points` INTEGER,   `completed` TIMESTAMP,   `ignoretime` TINYINT(1) DEFAULT 0,   `masterheat` INTEGER DEFAULT 0)",
    "CREATE INDEX IF NOT EXISTS RaceChart_chartnumber ON RaceChart(chartnumber)",
    "CREATE INDEX IF NOT EXISTS RaceChart_classid ON RaceChart(classid)",
    "CREATE INDEX IF NOT EXISTS RaceChart_finishtime ON RaceChart(finishtime)",
    "CREATE INDEX IF NOT EXISTS RaceChart_heat ON RaceChart(heat)",
    "CREATE INDEX IF NOT EXISTS RaceChart_lane ON RaceChart(lane)",
    "CREATE INDEX IF NOT EXISTS RaceChart_masterheat ON RaceChart(masterheat)",
    "CREATE INDEX IF NOT EXISTS RaceChart_points ON RaceChart(points)",
    "CREATE INDEX IF NOT EXISTS RaceChart_racerid ON RaceChart(racerid)",
    "CREATE INDEX IF NOT EXISTS RaceChart_roundid ON RaceChart(roundid)",
    "DROP TABLE IF EXISTS `RaceInfo`",
    "CREATE TABLE `RaceInfo` (  `raceinfoid` INTEGER PRIMARY KEY,   `itemkey` VARCHAR(20) NOT NULL,   `itemvalue` VARCHAR(200))",
    "CREATE INDEX IF NOT EXISTS RaceInfo_itemkey ON RaceInfo(itemkey)",
    "DROP TABLE IF EXISTS `Ranks`",
    "CREATE TABLE `Ranks` (  `rankid` INTEGER PRIMARY KEY,   `rank` VARCHAR(75) NOT NULL COLLATE NOCASE,   `classid` INTEGER NOT NULL, `ntrophies` INTEGER DEFAULT -1,  `sortorder` INTEGER )",
    "CREATE INDEX IF NOT EXISTS Ranks_classid ON Ranks(classid)",
    "CREATE INDEX IF NOT EXISTS Ranks_rank ON Ranks(rank)",
    "DROP TABLE IF EXISTS `RegistrationInfo`",
    "CREATE TABLE `RegistrationInfo` (  `racerid` INTEGER PRIMARY KEY,   `carnumber` INTEGER NOT NULL,   `carname` VARCHAR(30),   `lastname` VARCHAR(30) NOT NULL COLLATE NOCASE,   `firstname` VARCHAR(30) NOT NULL COLLATE NOCASE,   `classid` INTEGER NOT NULL,   `rankid` INTEGER NOT NULL,   `partitionid` INTEGER NOT NULL,  `passedinspection` TINYINT(1) DEFAULT 0,   `imagefile` VARCHAR(255),   `carphoto` VARCHAR(255),   `checkin_time` INTEGER,   `note` VARCHAR(255),   `exclude` TINYINT(1) DEFAULT 0)",
    "CREATE INDEX IF NOT EXISTS RegistrationInfo_carnumber ON RegistrationInfo(carnumber)",
    "CREATE INDEX IF NOT EXISTS RegistrationInfo_classid ON RegistrationInfo(classid)",
    "CREATE INDEX IF NOT EXISTS RegistrationInfo_exclude ON RegistrationInfo(exclude)",
    "CREATE INDEX IF NOT EXISTS RegistrationInfo_lastname ON RegistrationInfo(lastname)",
    "CREATE INDEX IF NOT EXISTS RegistrationInfo_passedinspection ON RegistrationInfo(passedinspection)",
    "CREATE INDEX IF NOT EXISTS RegistrationInfo_rankid ON RegistrationInfo(rankid)",
    "DROP TABLE IF EXISTS `Roster`",
    "CREATE TABLE `Roster` (  `rosterid` INTEGER PRIMARY KEY,   `roundid` INTEGER NOT NULL,   `classid` INTEGER NOT NULL DEFAULT 0,   `racerid` INTEGER NOT NULL,   `finalist` TINYINT(1) DEFAULT 0,   `grandfinalist` TINYINT(1) DEFAULT 0)",
    "CREATE INDEX IF NOT EXISTS Roster_classid ON Roster(classid)",
    "CREATE INDEX IF NOT EXISTS Roster_racerid ON Roster(racerid)",
    "CREATE INDEX IF NOT EXISTS Roster_roundid ON Roster(roundid)",
    "DROP TABLE IF EXISTS `Rounds`",
    "CREATE TABLE `Rounds` (  `roundid` INTEGER PRIMARY KEY,   `round` INTEGER NOT NULL,   `classid` INTEGER NOT NULL,   `charttype` INTEGER,   `phase` INTEGER)",
    "CREATE INDEX IF NOT EXISTS Rounds_classid ON Rounds(classid)",
    "CREATE INDEX IF NOT EXISTS Rounds_round ON Rounds(round)",
    "DROP TABLE IF EXISTS Kiosks",
    "CREATE TABLE Kiosks ( address VARCHAR(50), name VARCHAR(200), page VARCHAR(200), last_contact INTEGER NOT NULL)",
    "DROP TABLE IF EXISTS MessageQueue",
    "CREATE TABLE MessageQueue (  msgid      INTEGER PRIMARY KEY,   recipient  VARCHAR(50),  expiration INTEGER,  message    TEXT  )",
    "DROP TABLE IF EXISTS SceneKiosk",
    "DROP TABLE IF EXISTS Scenes",
    "CREATE TABLE Scenes ( sceneid INTEGER PRIMARY KEY, name VARCHAR(200), sortorder INTEGER)",
    "CREATE TABLE SceneKiosk ( scenekioskid INTEGER PRIMARY KEY, sceneid INTEGER, kiosk_name VARCHAR(200), page VARCHAR(200))",
    "CREATE INDEX IF NOT EXISTS SceneKiosk_primary ON SceneKiosk(sceneid, kiosk_name)",
    "INSERT INTO Scenes(sceneid, name, sortorder) VALUES(1, 'Welcome', 1)",
    "INSERT INTO SceneKiosk(sceneid, kiosk_name, page) VALUES(1, 'Main', 'kiosks/welcome.kiosk')",
    "INSERT INTO Scenes(sceneid, name, sortorder) VALUES(2, 'Opening', 2)",
    "INSERT INTO SceneKiosk(sceneid, kiosk_name, page) VALUES(2, 'Main', 'kiosks/flag.kiosk')",
    "INSERT INTO Scenes(sceneid, name, sortorder) VALUES(3, 'Check-In', 3)",
    "INSERT INTO SceneKiosk(sceneid, kiosk_name, page) VALUES(3, 'Main', 'kiosks/please-check-in.kiosk')",
    "INSERT INTO Scenes(sceneid, name, sortorder) VALUES(4, 'Racing', 4)",
    "INSERT INTO SceneKiosk(sceneid, kiosk_name, page) VALUES(4, 'Main', 'kiosks/now-racing.kiosk')",
    "INSERT INTO Scenes(sceneid, name, sortorder) VALUES(5, 'Awards', 5)",
    "INSERT INTO SceneKiosk(sceneid, kiosk_name, page) VALUES(5, 'Main', 'kiosks/award-presentations.kiosk')",
    "INSERT INTO Scenes(sceneid, name, sortorder) VALUES(6, 'Wrap-Up', 6)",
    "INSERT INTO SceneKiosk(sceneid, kiosk_name, page) VALUES(6, 'Main', 'kiosks/standings.kiosk')",
    "DROP TABLE IF EXISTS Playlist",
    "CREATE TABLE Playlist (  queueid              INTEGER PRIMARY KEY,  seq                  INTEGER,  classid              INTEGER,  round                INTEGER,  bucket_limit         INTEGER,  bucketed             INTEGER,  n_times_per_lane     INTEGER,  sceneid_at_finish    INTEGER,  continue_racing      INTEGER  )",
    "INSERT INTO AwardTypes (AwardTypeID, AwardType) VALUES (1, 'Design General')",
    "INSERT INTO AwardTypes (AwardTypeID, AwardType) VALUES (2, 'Speed General')",
    "INSERT INTO AwardTypes (AwardTypeID, AwardType) VALUES (3, 'Other')",
    "INSERT INTO AwardTypes (AwardTypeID, AwardType) VALUES (4, 'Design Trophy')",
    "INSERT INTO AwardTypes (AwardTypeID, AwardType) VALUES (5, 'Speed Trophy')",
    "INSERT INTO AwardTypes (AwardTypeID, AwardType) VALUES (6, 'Ad Hoc')",
    "DROP TABLE IF EXISTS `BallotAwards`",
    "CREATE TABLE `BallotAwards` ( ballotid INTEGER NOT NULL, awardid INTEGER NOT NULL,  depth INTEGER NOT NULL)",
    "CREATE UNIQUE INDEX IF NOT EXISTS BallotAwards_Primary ON BallotAwards(ballotid, awardid)",
    "CREATE INDEX IF NOT EXISTS BallotAwards_ballotid ON BallotAwards(ballotid)",
    "CREATE INDEX IF NOT EXISTS BallotAwards_awardid ON BallotAwards(awardid)",
    "DROP TABLE IF EXISTS `Voters`",
    "CREATE TABLE `Voters` ( voterid INTEGER PRIMARY KEY,  ballotid INTEGER NOT NULL,  identifier VARCHAR(200),  when_cast TIMESTAMP,  ip_addr VARCHAR(200))",
    "CREATE INDEX IF NOT EXISTS Voters_identifier ON Voters(identifier)",
    "DROP TABLE IF EXISTS `Votes`",
    "CREATE TABLE `Votes` ( voteid INTEGER PRIMARY KEY, awardid INTEGER NOT NULL,  racerid INTEGER NOT NULL,  voterid INTEGER NOT NULL)",
    "CREATE INDEX IF NOT EXISTS Votes_awardid ON Votes(awardid)",
    "CREATE INDEX IF NOT EXISTS Votes_racerid ON Votes(racerid)",
    "CREATE INDEX IF NOT EXISTS Votes_voterid ON Votes(voterid)",
    "DROP TABLE IF EXISTS TimerSettings",
    "CREATE TABLE TimerSettings (  settingid            INTEGER PRIMARY KEY,  kind                 VARCHAR(20),  key                  VARCHAR(100),  type                 VARCHAR(10),  value                VARCHAR(100),  description          VARCHAR(500),  pending              VARCHAR(100)  )",
    "DROP TABLE IF EXISTS Partitions",
    "CREATE TABLE Partitions (  partitionid        INTEGER PRIMARY KEY,  name              VARCHAR(200) UNIQUE,  rankid            INTEGER,  sortorder         INTEGER)",
    "DROP TABLE IF EXISTS EventLaneDetails",
    "CREATE TABLE EventLaneDetails (  tresultid           INTEGER PRIMARY KEY,   finishid            INTEGER,   `lane`              INTEGER NOT NULL,   `finishtime`        DOUBLE NULL,   `finishplace`       INTEGER,   `completed`         TIMESTAMP DEFAULT CURRENT_TIMESTAMP )",
    "CREATE INDEX IF NOT EXISTS EventLaneDetails_finishid ON EventLaneDetails(finishid)",
    "DROP TABLE IF EXISTS ActionHistory",
    "CREATE TABLE ActionHistory ( historyid    INTEGER PRIMARY KEY, received     TIMESTAMP, request      TEXT)",
    "INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('schema', 10)",
    "INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('photos-on-now-racing', 'head')",
    "INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('show-cars-on-deck', '1')",
    "INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('show-racer-photos-rr', '1')",
    "INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('show-car-photos-rr', '1')",
    "INSERT INTO RaceInfo (itemkey, itemvalue) VALUES ('upload-videos', '1')"
  ],
  "action-history": [
    "DROP TABLE IF EXISTS ActionHistory",
    "CREATE TABLE ActionHistory ( historyid    INTEGER PRIMARY KEY, received     TIMESTAMP, request      TEXT)"
  ],
  "audit-table": [
    "DROP TABLE IF EXISTS CheckinAudit",
    "CREATE TABLE CheckinAudit\t(\tseq    INTEGER PRIMARY KEY,\tstmt   VARCHAR (250),\ttstamp DATETIME\t)"
  ],
  "award-type-values": [
    "INSERT INTO AwardTypes (AwardTypeID, AwardType) VALUES (1, 'Design General')",
    "INSERT INTO AwardTypes (AwardTypeID, AwardType) VALUES (2, 'Speed General')",
    "INSERT INTO AwardTypes (AwardTypeID, AwardType) VALUES (3, 'Other')",
    "INSERT INTO AwardTypes (AwardTypeID, AwardType) VALUES (4, 'Design Trophy')",
    "INSERT INTO AwardTypes (AwardTypeID, AwardType) VALUES (5, 'Speed Trophy')",
    "INSERT INTO AwardTypes (AwardTypeID, AwardType) VALUES (6, 'Ad Hoc')"
  ],
  balloting: [
    "DROP TABLE IF EXISTS `BallotAwards`",
    "CREATE TABLE `BallotAwards` ( ballotid INTEGER NOT NULL, awardid INTEGER NOT NULL,  depth INTEGER NOT NULL)",
    "CREATE UNIQUE INDEX IF NOT EXISTS BallotAwards_Primary ON BallotAwards(ballotid, awardid)",
    "CREATE INDEX IF NOT EXISTS BallotAwards_ballotid ON BallotAwards(ballotid)",
    "CREATE INDEX IF NOT EXISTS BallotAwards_awardid ON BallotAwards(awardid)",
    "DROP TABLE IF EXISTS `Voters`",
    "CREATE TABLE `Voters` ( voterid INTEGER PRIMARY KEY,  ballotid INTEGER NOT NULL,  identifier VARCHAR(200),  when_cast TIMESTAMP,  ip_addr VARCHAR(200))",
    "CREATE INDEX IF NOT EXISTS Voters_identifier ON Voters(identifier)",
    "DROP TABLE IF EXISTS `Votes`",
    "CREATE TABLE `Votes` ( voteid INTEGER PRIMARY KEY, awardid INTEGER NOT NULL,  racerid INTEGER NOT NULL,  voterid INTEGER NOT NULL)",
    "CREATE INDEX IF NOT EXISTS Votes_awardid ON Votes(awardid)",
    "CREATE INDEX IF NOT EXISTS Votes_racerid ON Votes(racerid)",
    "CREATE INDEX IF NOT EXISTS Votes_voterid ON Votes(voterid)"
  ],
  "drop-message-queue-table": [
    "DROP TABLE IF EXISTS MessageQueue"
  ],
  "event-lane-details": [
    "DROP TABLE IF EXISTS EventLaneDetails",
    "CREATE TABLE EventLaneDetails (  tresultid           INTEGER PRIMARY KEY,   finishid            INTEGER,   `lane`              INTEGER NOT NULL,   `finishtime`        DOUBLE NULL,   `finishplace`       INTEGER,   `completed`         TIMESTAMP DEFAULT CURRENT_TIMESTAMP )",
    "CREATE INDEX IF NOT EXISTS EventLaneDetails_finishid ON EventLaneDetails(finishid)"
  ],
  "events-table": [
    "DROP TABLE IF EXISTS Events",
    "CREATE TABLE Events (  seq     INTEGER PRIMARY KEY,\ttstamp  DATETIME,\taction  INTEGER,  racerid INTEGER,  classid INTEGER,  rankid  INTEGER,  roundid INTEGER,  heat    INTEGER,  finishid  INTEGER,  other   VARCHAR(250)\t)"
  ],
  "kiosk-table": [
    "DROP TABLE IF EXISTS Kiosks",
    "CREATE TABLE Kiosks ( address VARCHAR(50), name VARCHAR(200), page VARCHAR(200), last_contact INTEGER NOT NULL)"
  ],
  "message-queue-table": [
    "DROP TABLE IF EXISTS MessageQueue",
    "CREATE TABLE MessageQueue (  msgid      INTEGER PRIMARY KEY,   recipient  VARCHAR(50),  expiration INTEGER,  message    TEXT  )"
  ],
  partitions: [
    "DROP TABLE IF EXISTS Partitions",
    "CREATE TABLE Partitions (  partitionid        INTEGER PRIMARY KEY,  name              VARCHAR(200) UNIQUE,  rankid            INTEGER,  sortorder         INTEGER)"
  ],
  "playlist-table": [
    "DROP TABLE IF EXISTS Playlist",
    "CREATE TABLE Playlist (  queueid              INTEGER PRIMARY KEY,  seq                  INTEGER,  classid              INTEGER,  round                INTEGER,  bucket_limit         INTEGER,  bucketed             INTEGER,  n_times_per_lane     INTEGER,  sceneid_at_finish    INTEGER,  continue_racing      INTEGER  )"
  ],
  "scene-tables": [
    "DROP TABLE IF EXISTS SceneKiosk",
    "DROP TABLE IF EXISTS Scenes",
    "CREATE TABLE Scenes ( sceneid INTEGER PRIMARY KEY, name VARCHAR(200), sortorder INTEGER)",
    "CREATE TABLE SceneKiosk ( scenekioskid INTEGER PRIMARY KEY, sceneid INTEGER, kiosk_name VARCHAR(200), page VARCHAR(200))",
    "CREATE INDEX IF NOT EXISTS SceneKiosk_primary ON SceneKiosk(sceneid, kiosk_name)",
    "INSERT INTO Scenes(sceneid, name, sortorder) VALUES(1, 'Welcome', 1)",
    "INSERT INTO SceneKiosk(sceneid, kiosk_name, page) VALUES(1, 'Main', 'kiosks/welcome.kiosk')",
    "INSERT INTO Scenes(sceneid, name, sortorder) VALUES(2, 'Opening', 2)",
    "INSERT INTO SceneKiosk(sceneid, kiosk_name, page) VALUES(2, 'Main', 'kiosks/flag.kiosk')",
    "INSERT INTO Scenes(sceneid, name, sortorder) VALUES(3, 'Check-In', 3)",
    "INSERT INTO SceneKiosk(sceneid, kiosk_name, page) VALUES(3, 'Main', 'kiosks/please-check-in.kiosk')",
    "INSERT INTO Scenes(sceneid, name, sortorder) VALUES(4, 'Racing', 4)",
    "INSERT INTO SceneKiosk(sceneid, kiosk_name, page) VALUES(4, 'Main', 'kiosks/now-racing.kiosk')",
    "INSERT INTO Scenes(sceneid, name, sortorder) VALUES(5, 'Awards', 5)",
    "INSERT INTO SceneKiosk(sceneid, kiosk_name, page) VALUES(5, 'Main', 'kiosks/award-presentations.kiosk')",
    "INSERT INTO Scenes(sceneid, name, sortorder) VALUES(6, 'Wrap-Up', 6)",
    "INSERT INTO SceneKiosk(sceneid, kiosk_name, page) VALUES(6, 'Main', 'kiosks/standings.kiosk')"
  ],
  "timer-settings": [
    "DROP TABLE IF EXISTS TimerSettings",
    "CREATE TABLE TimerSettings (  settingid            INTEGER PRIMARY KEY,  kind                 VARCHAR(20),  key                  VARCHAR(100),  type                 VARCHAR(10),  value                VARCHAR(100),  description          VARCHAR(500),  pending              VARCHAR(100)  )"
  ]
};
