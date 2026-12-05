// The `/api/stream` ordering contract in one place.
//
// Every snapshot, delta and REST response carries an `epoch:sequence` cursor.
// The epoch changes when the server restarts; the sequence only grows inside
// an epoch. All accept, reset and staleness decisions for that cursor live
// here as pure functions, so views never compare versions by hand.

export interface StreamVersion {
  readonly epoch: string;
  readonly sequence: number;
}

export function parseStreamVersion(value: string | null): StreamVersion | null {
  const match = /^([a-z0-9]+):(\d+)$/.exec(value ?? "");
  const epoch = match?.[1];
  const sequence = Number(match?.[2]);
  return epoch !== undefined && Number.isSafeInteger(sequence) ? { epoch, sequence } : null;
}

/** True when `version` is from another epoch than `previous`, or later in the same one. */
export function isNewerVersion(version: StreamVersion, previous: StreamVersion | null): boolean {
  return version.epoch !== previous?.epoch || version.sequence > previous.sequence;
}

/**
 * The version to adopt for a stream event, or null to drop the event.
 * Only a snapshot may move the stream to a new epoch; a delta from another
 * epoch belongs to a connection that is already gone.
 */
export function acceptStreamVersion(
  eventId: string,
  previous: StreamVersion | null,
  snapshot: boolean,
): StreamVersion | null {
  const version = parseStreamVersion(eventId);
  if (version === null || previous === null) return version;
  if (version.epoch !== previous.epoch) return snapshot ? version : null;
  return version.sequence > previous.sequence ? version : null;
}

/** What a page has applied so far: the stream cursor and each REST-backed slice. */
export interface StreamCursors {
  readonly stream: StreamVersion | null;
  readonly hosts: StreamVersion | null;
  readonly history: StreamVersion | null;
}

export const INITIAL_CURSORS: StreamCursors = { stream: null, hosts: null, history: null };

/**
 * `snapshot` replaces all state, `sample` is a host delta, and `gitops` is a
 * delta that only announces a newer GitOps feed and never touches host state.
 */
export interface StreamEvent {
  readonly kind: "snapshot" | "sample" | "gitops";
  readonly id: string;
}

export interface StreamDecision {
  /** Null when the event is a duplicate, out of order, or from a dead epoch. */
  readonly version: StreamVersion | null;
  readonly cursors: StreamCursors;
  /** The host slice moved to another epoch: per-epoch sample history must be cleared. */
  readonly resetSamples: boolean;
  /** The event is newer than the host slice: host-derived caches should take it. */
  readonly applyHosts: boolean;
  /** A snapshot arrived on a stream that already had a cursor (a reconnect). */
  readonly recovering: boolean;
  /** History was loaded before this snapshot and must be fetched again. */
  readonly reloadHistory: boolean;
}

function rejected(cursors: StreamCursors): StreamDecision {
  return {
    version: null,
    cursors,
    resetSamples: false,
    applyHosts: false,
    recovering: false,
    reloadHistory: false,
  };
}

function historyIsBehind(history: StreamVersion | null, version: StreamVersion): boolean {
  return (
    history !== null && (history.epoch !== version.epoch || history.sequence < version.sequence)
  );
}

/** Pure accept/reset step for one stream event. */
export function reduceStreamEvent(cursors: StreamCursors, event: StreamEvent): StreamDecision {
  const snapshot = event.kind === "snapshot";
  const version = acceptStreamVersion(event.id, cursors.stream, snapshot);
  if (version === null) return rejected(cursors);
  const applyHosts = event.kind !== "gitops" && isNewerVersion(version, cursors.hosts);
  const recovering = snapshot && cursors.stream !== null;
  return {
    version,
    cursors: { ...cursors, stream: version, hosts: applyHosts ? version : cursors.hosts },
    resetSamples: snapshot && cursors.hosts !== null && cursors.hosts.epoch !== version.epoch,
    applyHosts,
    recovering,
    reloadHistory: snapshot && (recovering || historyIsBehind(cursors.history, version)),
  };
}

/**
 * Whether a history response may be applied: it must be from the stream's
 * epoch and newer than the history already shown. Unversioned responses pass.
 */
export function shouldApplyHistory(cursors: StreamCursors, served: StreamVersion | null): boolean {
  if (served === null) return true;
  if (cursors.stream !== null && served.epoch !== cursors.stream.epoch) return false;
  return isNewerVersion(served, cursors.history);
}

/**
 * Whether a host list response may be applied: it must be from the stream's
 * epoch and not older than the host slice. Unversioned responses pass.
 */
export function shouldApplyHosts(cursors: StreamCursors, served: StreamVersion | null): boolean {
  if (served === null) return true;
  if (cursors.stream !== null && served.epoch !== cursors.stream.epoch) return false;
  const hosts = cursors.hosts;
  return !(hosts !== null && served.epoch === hosts.epoch && served.sequence < hosts.sequence);
}

/**
 * Whether a REST response was captured before state the stream already
 * announced, or before state the view already rendered.
 */
export function isStaleResponse(
  served: StreamVersion | null,
  announced: StreamVersion | null,
  rendered: StreamVersion | null,
): boolean {
  return (
    served !== null &&
    ((announced !== null &&
      (served.epoch !== announced.epoch || served.sequence < announced.sequence)) ||
      (rendered?.epoch === served.epoch && served.sequence < rendered.sequence))
  );
}
