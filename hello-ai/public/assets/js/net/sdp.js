/**
 * Relay-only guard for SDP. Every connection is created with
 * iceTransportPolicy "relay", so any other candidate type means a bug or a
 * hostile peer and must never reach the wire (outgoing) or the browser (incoming).
 */
export const MAX_SDP_BYTES = 16384;

const CANDIDATE =
  /^a=candidate:\S+ \d+ \S+ \d+ \S+ \d+ typ (\w+)(?: raddr (\S+) rport (\d+))?(?: .*)?$/;
const EMPTY_RADDR = new Set(["0.0.0.0", "::"]);

function lines(sdp) {
  return sdp.split(/\r?\n/);
}

function candidateProblem(line) {
  const match = CANDIDATE.exec(line);
  if (!match) return "malformed candidate";
  if (match[1] !== "relay") return `non-relay candidate (${match[1]})`;
  if (match[2] !== undefined && !(EMPTY_RADDR.has(match[2]) && match[3] === "0")) {
    return "candidate reveals a related address";
  }
  return null;
}

/** { ok, problems[] } for an SDP that is about to be sent or served. */
export function inspectSdp(sdp) {
  const problems = [];
  if (typeof sdp !== "string" || sdp.length === 0) return { ok: false, problems: ["empty sdp"] };
  if (sdp.length > MAX_SDP_BYTES) return { ok: false, problems: ["sdp too large"] };
  for (const line of lines(sdp)) {
    if (line.startsWith("a=candidate:")) {
      const problem = candidateProblem(line);
      if (problem) problems.push(problem);
    }
  }
  return { ok: problems.length === 0, problems };
}

export function assertRelayOnly(sdp) {
  const { ok, problems } = inspectSdp(sdp);
  if (!ok) throw new Error(`SDP rejected: ${problems.join("; ")}`);
  return sdp;
}

/** Hygiene for foreign SDP: drop every candidate that is not a clean relay candidate. */
export function stripNonRelay(sdp) {
  if (typeof sdp !== "string" || sdp.length > MAX_SDP_BYTES) throw new Error("SDP rejected: size");
  return lines(sdp)
    .filter((line) => !line.startsWith("a=candidate:") || candidateProblem(line) === null)
    .join("\r\n");
}
