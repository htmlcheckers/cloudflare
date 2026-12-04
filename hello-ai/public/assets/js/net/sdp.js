/** Validate SDP candidates before forwarding them to a peer or WebRTC. */
export const MAX_SDP_BYTES = 16384;

const CANDIDATE =
  /^a=candidate:\S+ \d+ \S+ \d+ \S+ \d+ typ (?:host|srflx|prflx|relay)(?: .*)?$/;

function lines(sdp) {
  return sdp.split(/\r?\n/);
}

function candidateProblem(line) {
  return CANDIDATE.test(line) ? null : "malformed candidate";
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

export function assertIceCandidates(sdp) {
  const { ok, problems } = inspectSdp(sdp);
  if (!ok) throw new Error(`SDP rejected: ${problems.join("; ")}`);
  return sdp;
}

/** Drop malformed candidates while preserving direct host and server-reflexive candidates. */
export function stripInvalidCandidates(sdp) {
  if (typeof sdp !== "string" || sdp.length > MAX_SDP_BYTES) throw new Error("SDP rejected: size");
  return lines(sdp)
    .filter((line) => !line.startsWith("a=candidate:") || candidateProblem(line) === null)
    .join("\r\n");
}
